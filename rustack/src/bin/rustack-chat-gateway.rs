//! rustack-chat-gateway：把 Rustack 的 TCP 接到聊天程序。
//!
//! - `client-stdio`：一条 Rustack 连接 ↔ stdin/stdout 的原始字节；
//! - `server-mux`：在虚拟网络上监听，用 `[type u8][conn_id u32][len u32]`
//!   帧把多条连接复用到同一对 stdin/stdout。
//!
//! stdout 只承载聊天数据或复用帧；日志和 `READY` / `ERROR ...` 走 stderr。

use std::collections::HashMap;
use std::env;
use std::io::{self, Read, Write};
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use rustack::device::{self, DeviceConfig};
use rustack::socket::{TcpListener, TcpStream};
use rustack::transport::{StackError, TcpStack};

#[path = "rustack-chat-gateway/gateway.rs"]
mod gateway;

use gateway::{ensure_elevated, GatewayError, NetConfig};

/// 单次读写的上限；聊天帧远小于它。
const IO_CHUNK: usize = 8 * 1024;
/// 设备 ring buffer 容量（必须是 2 的幂）。
const RING_CAPACITY: u32 = 4 * 1024 * 1024;

#[cfg(windows)]
const DEVICE_KIND: &str = "适配器";
#[cfg(unix)]
const DEVICE_KIND: &str = "TUN 接口";

/// server-mux 的帧类型：在 stdio 上复用多条 TCP 连接。
const MUX_OPEN: u8 = 1;
const MUX_DATA: u8 = 2;
const MUX_CLOSE: u8 = 3;
/// `[type u8][conn_id u32][len u32]`。
const MUX_HEADER: usize = 9;
/// 单个 DATA 帧的最大负载（与聊天封帧上限一致）。
const MUX_MAX_PAYLOAD: usize = 64 * 1024;

/// conn_id -> 连接；server-mux 用一个表管理所有连接。
type ConnMap = Arc<Mutex<HashMap<u32, Arc<TcpStream>>>>;

fn main() {
    if let Err(error) = run() {
        eprintln!("ERROR {error}");
        std::process::exit(2);
    }
}

fn run() -> Result<(), GatewayError> {
    let args: Vec<String> = env::args().collect();
    let role = arg(&args, "--role").unwrap_or_else(|| "client-stdio".to_string());
    let dll = arg(&args, "--dll");
    // Windows 需要 --dll；Linux 忽略该参数。
    #[cfg(windows)]
    if dll.is_none() {
        return Err(GatewayError::new("USAGE", "缺少 --dll 参数"));
    }

    match role.as_str() {
        "client-stdio" => client_stdio(&args, dll.as_deref()),
        "server-mux" => server_mux(&args, dll.as_deref()),
        other => Err(GatewayError::new(
            "USAGE",
            format!("未知角色 --role {other}"),
        )),
    }
}

/// 客户端网关：一条 Rustack TCP 连接 ↔ 一对 stdin/stdout。
fn client_stdio(args: &[String], dll: Option<&str>) -> Result<(), GatewayError> {
    let adapter = arg(args, "--adapter").unwrap_or_else(|| "RustackA".to_string());
    let ip = parse_ip(args, "--ip", "10.0.0.1")?;
    let placeholder = parse_ip(args, "--placeholder", "192.0.2.1")?;
    let target = arg(args, "--target").unwrap_or_else(|| "10.0.0.2:7000".to_string());

    ensure_elevated()?;

    let config = DeviceConfig::new(&adapter).with_ring_capacity(RING_CAPACITY);
    let device = device::open(dll.map(Path::new), &config).map_err(|error| {
        GatewayError::new("DEVICE", format!("创建{DEVICE_KIND} {adapter} 失败：{error}"))
    })?;
    let actual_adapter = device.name().to_string();
    let net = NetConfig::configure(&actual_adapter, placeholder, ip)
        .map_err(|error| GatewayError::new("NET_CONFIG", error))?;

    let stack = TcpStack::new(device, ip);

    // 转发和路由刚生效时可能丢掉第一个包；协议栈会重传 SYN，这里再等片刻。
    thread::sleep(Duration::from_millis(400));
    let stream = Arc::new(connect_to_server(&stack, &target)?);

    // 三次握手完成、可以收发数据之后才通知 Node。
    announce_ready();

    // stdin -> Rustack：Node 写出的聊天字节原样送进协议栈。
    let send_stream = Arc::clone(&stream);
    let input_done = Arc::new(AtomicBool::new(false));
    let input_done_writer = Arc::clone(&input_done);
    thread::Builder::new()
        .name("stdin-to-rustack".to_string())
        .spawn(move || {
            let mut stdin = io::stdin().lock();
            let mut buffer = vec![0u8; IO_CHUNK];
            loop {
                match stdin.read(&mut buffer) {
                    Ok(0) => break, // Node 调用了 stdin.end()
                    Ok(bytes) => {
                        if let Err(error) = send_stream.send(&buffer[..bytes]) {
                            eprintln!("WARN 发送到 Rustack 失败：{error}");
                            break;
                        }
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(error) => {
                        eprintln!("WARN 读取 stdin 失败：{error}");
                        break;
                    }
                }
            }
            // 输入结束代表断开：排空发送缓冲并发 FIN；最多等 5 秒。
            if let Err(error) = send_stream.close_timeout(Duration::from_secs(5)) {
                eprintln!("WARN 关闭 Rustack 连接失败：{error}");
            }
            input_done_writer.store(true, Ordering::SeqCst);
        })
        .map_err(|error| GatewayError::new("IO", format!("启动 stdin 线程失败：{error}")))?;

    // Rustack -> stdout：收到多少字节就写出多少，不做任何包装。
    let mut stdout = io::stdout().lock();
    loop {
        match stream.recv_timeout(Duration::from_secs(1)) {
            Ok(chunk) if !chunk.is_empty() => {
                if let Err(error) = stdout.write_all(&chunk).and_then(|()| stdout.flush()) {
                    // 父进程已经关闭管道，没有接收方了，按正常退出处理。
                    eprintln!("WARN 写入 stdout 失败：{error}");
                    break;
                }
            }
            Ok(_) => break, // 对端 FIN：recv 返回空块
            Err(error) if is_timeout(&error) => {
                // stdin 已结束且主动关闭已超时：不会再有数据往来。
                if input_done.load(Ordering::SeqCst) {
                    break;
                }
            }
            Err(error) => {
                return Err(GatewayError::new(
                    "IO",
                    format!("接收 Rustack 数据失败：{error}"),
                ));
            }
        }
    }

    stack.shutdown();
    drop(net); // 显式删除路由，发生在进程退出之前
    Ok(())
}

/// 服务端网关：在 Rustack 上监听，把每条连接用
/// `[type][conn_id][len][payload]` 帧复用给一个 Node 进程。
fn server_mux(args: &[String], dll: Option<&str>) -> Result<(), GatewayError> {
    let adapter = arg(args, "--adapter").unwrap_or_else(|| "RustackB".to_string());
    let ip = parse_ip(args, "--ip", "10.0.0.2")?;
    let placeholder = parse_ip(args, "--placeholder", "198.51.100.1")?;
    let listen_port: u16 = arg(args, "--listen-port")
        .unwrap_or_else(|| "7000".to_string())
        .parse()
        .map_err(|error| GatewayError::new("USAGE", format!("--listen-port 非法：{error}")))?;

    ensure_elevated()?;

    let config = DeviceConfig::new(&adapter).with_ring_capacity(RING_CAPACITY);
    let device = device::open(dll.map(Path::new), &config).map_err(|error| {
        GatewayError::new("DEVICE", format!("创建{DEVICE_KIND} {adapter} 失败：{error}"))
    })?;
    let actual_adapter = device.name().to_string();
    let net = NetConfig::configure(&actual_adapter, placeholder, ip)
        .map_err(|error| GatewayError::new("NET_CONFIG", error))?;

    let stack = TcpStack::new(device, ip);
    let listen_addr = format!("{ip}:{listen_port}");
    let listener = TcpListener::bind(&stack, &listen_addr).map_err(|error| {
        GatewayError::new("BIND", format!("监听 {listen_addr} 失败：{error}"))
    })?;

    announce_ready();

    let writer = Arc::new(MuxWriter::new());
    let connections: ConnMap = Arc::new(Mutex::new(HashMap::new()));
    let stop = Arc::new(AtomicBool::new(false));

    // stdin：Node 发来的 DATA / CLOSE；EOF 表示 Node 服务端退出。
    let stdin_connections = Arc::clone(&connections);
    let stdin_stop = Arc::clone(&stop);
    thread::Builder::new()
        .name("mux-stdin".to_string())
        .spawn(move || mux_stdin_loop(stdin_connections, stdin_stop))
        .map_err(|error| GatewayError::new("IO", format!("启动 stdin 线程失败：{error}")))?;

    let next_conn_id = AtomicU32::new(1);

    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }

        match listener.accept_timeout(Duration::from_secs(1)) {
            Ok(stream) => {
                let conn_id = next_conn_id.fetch_add(1, Ordering::Relaxed);
                let stream = Arc::new(stream);
                connections
                    .lock()
                    .unwrap()
                    .insert(conn_id, Arc::clone(&stream));

                if writer.send(MUX_OPEN, conn_id, &[]).is_err() {
                    // Node 端已经关闭 stdout，整个服务端不再可用。
                    connections.lock().unwrap().remove(&conn_id);
                    stop.store(true, Ordering::SeqCst);
                    break;
                }

                let reader_stream = Arc::clone(&stream);
                let reader_writer = Arc::clone(&writer);
                let reader_connections = Arc::clone(&connections);
                let reader_stop = Arc::clone(&stop);
                thread::spawn(move || {
                    mux_reader_loop(
                        conn_id,
                        reader_stream,
                        reader_writer,
                        reader_connections,
                        reader_stop,
                    );
                });
            }
            Err(error) if is_timeout(&error) => {}
            Err(error) => {
                eprintln!("WARN accept 失败：{error}");
                thread::sleep(Duration::from_millis(200));
            }
        }
    }

    // 退出前关闭所有连接，让对端收到 FIN。
    let open_connections: Vec<(u32, Arc<TcpStream>)> = {
        let mut map = connections.lock().unwrap();
        map.drain().collect()
    };
    for (_, stream) in open_connections {
        let _ = stream.close_timeout(Duration::from_secs(2));
    }

    stack.shutdown();
    drop(net);
    Ok(())
}

/// server-mux 在 stdout 上写帧；Mutex 保证多线程写出的帧不会交错。
struct MuxWriter {
    stdout: Mutex<io::Stdout>,
}

impl MuxWriter {
    fn new() -> Self {
        Self {
            stdout: Mutex::new(io::stdout()),
        }
    }

    fn send(&self, kind: u8, conn_id: u32, payload: &[u8]) -> io::Result<()> {
        let mut stdout = self.stdout.lock().unwrap();
        let mut header = [0u8; MUX_HEADER];
        header[0] = kind;
        header[1..5].copy_from_slice(&conn_id.to_be_bytes());
        header[5..9].copy_from_slice(&(payload.len() as u32).to_be_bytes());
        stdout.write_all(&header)?;
        stdout.write_all(payload)?;
        stdout.flush()
    }
}

/// 读取 Node 通过 stdin 发来的 DATA / CLOSE 帧。
fn mux_stdin_loop(connections: ConnMap, stop: Arc<AtomicBool>) {
    let mut stdin = io::stdin().lock();
    let mut buffer: Vec<u8> = Vec::new();
    let mut chunk = [0u8; IO_CHUNK];

    loop {
        let read = match stdin.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        buffer.extend_from_slice(&chunk[..read]);

        while buffer.len() >= MUX_HEADER {
            let kind = buffer[0];
            let conn_id = u32::from_be_bytes([buffer[1], buffer[2], buffer[3], buffer[4]]);
            let len = u32::from_be_bytes([buffer[5], buffer[6], buffer[7], buffer[8]]) as usize;
            if len > MUX_MAX_PAYLOAD {
                eprintln!("WARN 帧负载过长：{len}");
                stop.store(true, Ordering::SeqCst);
                return;
            }
            if buffer.len() < MUX_HEADER + len {
                break;
            }

            let payload = buffer[MUX_HEADER..MUX_HEADER + len].to_vec();
            buffer.drain(..MUX_HEADER + len);

            match kind {
                MUX_DATA => {
                    let stream = connections.lock().unwrap().get(&conn_id).cloned();
                    if let Some(stream) = stream {
                        if let Err(error) = stream.send(&payload) {
                            eprintln!("WARN conn={conn_id} 发送失败：{error}");
                        }
                    }
                }
                MUX_CLOSE => {
                    let stream = connections.lock().unwrap().remove(&conn_id);
                    if let Some(stream) = stream {
                        thread::spawn(move || {
                            let _ = stream.close_timeout(Duration::from_secs(2));
                        });
                    }
                }
                _ => {
                    eprintln!("WARN 未知帧类型：{kind}");
                }
            }
        }
    }

    stop.store(true, Ordering::SeqCst);
}

/// 把一条 Rustack 连接收到的数据以 DATA 帧写给 Node，结束时补一条 CLOSE。
fn mux_reader_loop(
    conn_id: u32,
    stream: Arc<TcpStream>,
    writer: Arc<MuxWriter>,
    connections: ConnMap,
    stop: Arc<AtomicBool>,
) {
    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        match stream.recv_timeout(Duration::from_secs(1)) {
            Ok(chunk) if !chunk.is_empty() => {
                if writer.send(MUX_DATA, conn_id, &chunk).is_err() {
                    stop.store(true, Ordering::SeqCst);
                    break;
                }
            }
            Ok(_) => break, // 对端 FIN
            Err(error) if is_timeout(&error) => {}
            Err(_) => break,
        }
    }

    connections.lock().unwrap().remove(&conn_id);
    let _ = writer.send(MUX_CLOSE, conn_id, &[]);
    let _ = stream.close_timeout(Duration::from_secs(2));
}

/// `TcpStream::recv_timeout` 会把 `StackError` 包进 `io::Error`。
/// 这里把"空闲超时"和真正的错误区分开：超时不能当成断线。
fn is_timeout(error: &io::Error) -> bool {
    matches!(
        error
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<StackError>()),
        Some(StackError::Timeout(_))
    )
}

/// 主动连接服务端：6 秒预算，在聊天客户端的 8 秒请求超时之前给出明确错误。
fn connect_to_server(stack: &TcpStack, target: &str) -> Result<TcpStream, GatewayError> {
    TcpStream::connect_timeout(stack, target, Duration::from_secs(6))
        .map_err(|error| GatewayError::new("CONNECT_FAILED", format!("连接 {target} 失败：{error}")))
}

/// 通过 stderr 的 READY 行通知 Node 网关已就绪（stdout 只承载数据或复用帧）。
fn announce_ready() {
    eprintln!("READY");
}

fn parse_ip(args: &[String], key: &str, default: &str) -> Result<Ipv4Addr, GatewayError> {
    let value = arg(args, key).unwrap_or_else(|| default.to_string());
    value
        .parse()
        .map_err(|error| GatewayError::new("USAGE", format!("{key} 非法：{error}")))
}

fn arg(args: &[String], key: &str) -> Option<String> {
    args.iter()
        .position(|value| value == key)
        .and_then(|index| args.get(index + 1))
        .cloned()
}
