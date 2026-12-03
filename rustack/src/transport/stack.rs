//! 设备绑定的 TCP 栈：后台接收线程、重传定时器和阻塞 API。
//!
//! 接收线程把设备收到的 IP 包交给纯状态机 `TcpCore`，再把回包写回设备；
//! 定时器线程每 100ms 处理一次重传并回收过期的 CLOSED 表项；阻塞操作使用
//! `Mutex + Condvar`。设备错误会被记录并唤醒所有阻塞中的操作。

use std::io;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use thiserror::Error;

use crate::device::Device;
use crate::error::DeviceError;
use crate::network::ipv4::{IpProtocol, Ipv4Packet};
use crate::transport::connection::{
    CoreError, TcpCore, TcpFourTuple, TcpState, CLOSED_TIMEOUT,
};

/// TCP 栈 API 错误。
#[derive(Debug, Error)]
pub enum StackError {
    #[error(transparent)]
    Device(#[from] DeviceError),

    #[error(transparent)]
    Core(#[from] CoreError),

    #[error("timed out waiting for {0}")]
    Timeout(&'static str),

    #[error("connection refused")]
    ConnectionRefused,

    #[error("connection closed")]
    ConnectionClosed,
}

/// 自动分配本地端口的范围（只在虚拟网络内部使用）。
const PORT_RANGE_START: u32 = 40000;
const PORT_RANGE_END: u32 = 65535;
const PORT_RANGE_LEN: u32 = PORT_RANGE_END - PORT_RANGE_START + 1;

#[derive(Clone)]
pub struct TcpStack {
    shared: Arc<Shared>,
}

struct Shared {
    device: Arc<dyn Device>,
    core: Arc<CoreShared>,
    receiver: Mutex<Option<JoinHandle<()>>>,
    ticker: Mutex<Option<JoinHandle<()>>>,
    stop: Arc<AtomicBool>,
    shutdown: AtomicBool,
    next_port: AtomicU32,
}

struct CoreShared {
    core: Mutex<TcpCore>,
    cv: Condvar,
    /// 设备读写失败后记录的第一个错误；此后所有阻塞操作直接返回它。
    failure: Mutex<Option<FailureInfo>>,
}

#[derive(Clone)]
struct FailureInfo {
    kind: io::ErrorKind,
    message: String,
}

impl CoreShared {
    /// 记录设备错误并唤醒所有等待者；重复调用只保留第一个错误。
    fn record_failure(&self, error: &DeviceError) {
        let (kind, message) = match error {
            DeviceError::Io(io_error) => (io_error.kind(), io_error.to_string()),
            other => (io::ErrorKind::Other, other.to_string()),
        };
        let mut slot = self.failure.lock().unwrap();
        if slot.is_none() {
            *slot = Some(FailureInfo { kind, message });
        }
        drop(slot);
        self.cv.notify_all();
    }

    fn failure(&self) -> Option<FailureInfo> {
        self.failure.lock().unwrap().clone()
    }
}

impl TcpStack {
    /// 创建一个 TCP 栈，启动接收线程和重传定时器。
    pub fn new(device: Arc<dyn Device>, local_ip: Ipv4Addr) -> Self {
        let core = Arc::new(CoreShared {
            core: Mutex::new(TcpCore::new(local_ip)),
            cv: Condvar::new(),
            failure: Mutex::new(None),
        });
        let stop = Arc::new(AtomicBool::new(false));
        // 起点按启动时间打散，避免不同网关进程都从 40000 开始而撞四元组。
        let seed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.subsec_nanos() ^ elapsed.as_secs() as u32)
            .unwrap_or(0);

        let shared = Arc::new(Shared {
            device,
            core: Arc::clone(&core),
            receiver: Mutex::new(None),
            ticker: Mutex::new(None),
            stop: Arc::clone(&stop),
            shutdown: AtomicBool::new(false),
            next_port: AtomicU32::new(PORT_RANGE_START + seed % PORT_RANGE_LEN),
        });

        let receiver_device = Arc::clone(&shared.device);
        let receiver_core = Arc::clone(&core);
        let receiver = thread::spawn(move || receiver_loop(receiver_device, receiver_core));
        *shared.receiver.lock().unwrap() = Some(receiver);

        let ticker_device = Arc::clone(&shared.device);
        let ticker_core = Arc::clone(&core);
        let ticker_stop = Arc::clone(&stop);
        let ticker = thread::spawn(move || {
            while !ticker_stop.load(Ordering::Relaxed) {
                thread::sleep(Duration::from_millis(100));
                if ticker_stop.load(Ordering::Relaxed) {
                    break;
                }
                let outputs = {
                    let mut core = ticker_core.core.lock().unwrap();
                    core.reap_closed(Instant::now(), CLOSED_TIMEOUT);
                    core.handle_timeouts()
                };
                // 超时/回收可能只改变连接状态（例如重传次数用尽后放弃连接），
                // 即使没有包要发，也要唤醒在 connect/close/recv 上等待的线程。
                ticker_core.cv.notify_all();
                let mut send_failed = false;
                for packet in outputs {
                    if let Err(error) = ticker_device.send(&packet) {
                        if !matches!(error, DeviceError::ShuttingDown) {
                            ticker_core.record_failure(&error);
                        }
                        send_failed = true;
                        break;
                    }
                }
                if send_failed {
                    break;
                }
            }
        });
        *shared.ticker.lock().unwrap() = Some(ticker);

        Self { shared }
    }

    pub fn local_ip(&self) -> Ipv4Addr {
        self.shared.core.core.lock().unwrap().local_ip()
    }

    /// 分配一个当前连接表未使用的本地端口；范围用尽时返回 `None`。
    ///
    /// 分配起点由进程启动时间打散，多次连接和多个网关进程不会总用同一个端口。
    pub fn allocate_local_port(&self) -> Option<u16> {
        let core = self.shared.core.core.lock().unwrap();
        for _ in 0..PORT_RANGE_LEN {
            let offset = self.shared.next_port.fetch_add(1, Ordering::Relaxed) % PORT_RANGE_LEN;
            let port = (PORT_RANGE_START + offset) as u16;
            if !core.local_port_in_use(port) {
                return Some(port);
            }
        }
        None
    }

    /// 监听本地端口，返回一个 `Listener`。
    pub fn listen(&self, port: u16) -> Listener {
        self.shared.core.core.lock().unwrap().listen(port);
        Listener {
            stack: self.clone(),
            port,
        }
    }

    /// 主动连接。阻塞直到三次握手完成、被拒绝或超时。
    pub fn connect(
        &self,
        local_port: u16,
        remote_ip: Ipv4Addr,
        remote_port: u16,
        timeout: Duration,
    ) -> Result<Connection, StackError> {
        let tuple = TcpFourTuple::new(self.local_ip(), local_port, remote_ip, remote_port);
        let packets = {
            let mut core = self.shared.core.core.lock().unwrap();
            core.start_connect(&tuple)?
        };
        self.send_packets(packets)?;

        let resolved = self.wait_for(timeout, "connect", |core| match core.state_of(&tuple) {
            Some(TcpState::Established) => Some(Ok(())),
            Some(TcpState::Closed) => Some(Err(StackError::ConnectionRefused)),
            None => Some(Err(StackError::ConnectionRefused)),
            _ => None,
        })?;
        resolved?;

        Ok(Connection {
            stack: self.clone(),
            tuple,
        })
    }

    /// 关闭接收线程、定时器和 session。应在程序结束前调用。
    pub fn shutdown(&self) {
        if self.shared.shutdown.swap(true, Ordering::SeqCst) {
            return;
        }
        self.shared.stop.store(true, Ordering::SeqCst);
        let _ = self.shared.device.shutdown();
        self.shared.core.cv.notify_all();

        if let Some(handle) = self.shared.ticker.lock().unwrap().take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.shared.receiver.lock().unwrap().take() {
            let _ = handle.join();
        }
    }

    fn send_packets(&self, packets: Vec<Vec<u8>>) -> Result<(), StackError> {
        for packet in packets {
            if let Err(error) = self.shared.device.send(&packet) {
                if !matches!(error, DeviceError::ShuttingDown) {
                    self.shared.core.record_failure(&error);
                }
                return Err(StackError::Device(error));
            }
        }
        Ok(())
    }

    fn wait_for<T, F>(
        &self,
        timeout: Duration,
        label: &'static str,
        mut predicate: F,
    ) -> Result<T, StackError>
    where
        F: FnMut(&mut TcpCore) -> Option<T>,
    {
        let deadline = Instant::now() + timeout;
        let mut core = self.shared.core.core.lock().unwrap();

        loop {
            // 设备已经失效：不再等待，直接返回错误。
            if let Some(failure) = self.shared.core.failure() {
                return Err(StackError::Device(DeviceError::Io(io::Error::new(
                    failure.kind,
                    failure.message,
                ))));
            }
            if let Some(value) = predicate(&mut core) {
                return Ok(value);
            }

            let now = Instant::now();
            if now >= deadline {
                return Err(StackError::Timeout(label));
            }

            let (guard, result) = self
                .shared
                .core
                .cv
                .wait_timeout(core, deadline - now)
                .unwrap();
            core = guard;

            if result.timed_out() {
                if let Some(value) = predicate(&mut core) {
                    return Ok(value);
                }
                return Err(StackError::Timeout(label));
            }
        }
    }
}

/// 监听端口。`accept` 阻塞直到有一个连接完成三次握手。
pub struct Listener {
    stack: TcpStack,
    port: u16,
}

impl Listener {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn accept(&self, timeout: Duration) -> Result<Connection, StackError> {
        let tuple = self
            .stack
            .wait_for(timeout, "accept", |core| core.take_accepted(self.port))?;
        Ok(Connection {
            stack: self.stack.clone(),
            tuple,
        })
    }
}

/// 一个已建立（或正在关闭）的 TCP 连接。
pub struct Connection {
    stack: TcpStack,
    tuple: TcpFourTuple,
}

impl Connection {
    pub fn tuple(&self) -> TcpFourTuple {
        self.tuple
    }

    pub fn state(&self) -> Option<TcpState> {
        self.stack
            .shared
            .core
            .core
            .lock()
            .unwrap()
            .state_of(&self.tuple)
    }

    /// 发送应用数据。数据先进入发送缓冲，再按 MSS 分段立即发出。
    pub fn send(&self, data: &[u8]) -> Result<(), StackError> {
        if data.is_empty() {
            return Ok(());
        }
        let packets = {
            let mut core = self.stack.shared.core.core.lock().unwrap();
            core.send_data(&self.tuple, data)?
        };
        self.stack.send_packets(packets)?;
        Ok(())
    }

    /// 阻塞接收最多 `max` 字节数据；连接关闭且没有缓存数据时返回错误。
    pub fn recv(&self, max: usize, timeout: Duration) -> Result<Vec<u8>, StackError> {
        let max = max.max(1);
        let tuple = self.tuple;
        let result = self.stack.wait_for(timeout, "recv", |core| {
            if let Some(bytes) = core.take_recv(&tuple, max) {
                return Some(Ok(bytes));
            }
            match core.state_of(&tuple) {
                // 连接已关闭或已被回收：没有更多数据。
                Some(TcpState::Closed) | None => Some(Err(StackError::ConnectionClosed)),
                _ => None,
            }
        })?;
        result
    }

    /// 主动关闭：先等待未确认数据清空，再发送 FIN。
    pub fn close(&self, timeout: Duration) -> Result<(), StackError> {
        let tuple = self.tuple;
        let drained = self.stack.wait_for(timeout, "send-drain", |core| {
            match core.state_of(&tuple) {
                Some(TcpState::Closed) | None => Some(Err(StackError::ConnectionClosed)),
                Some(_) if core.send_buffer_empty(&tuple) => Some(Ok(())),
                Some(_) => None,
            }
        })?;
        drained?;

        let packets = {
            let mut core = self.stack.shared.core.core.lock().unwrap();
            core.start_close(&tuple)?
        };
        self.stack.send_packets(packets)?;

        self.stack
            .wait_for(timeout, "close", |core| match core.state_of(&tuple) {
                Some(TcpState::Closed) | None => Some(()),
                _ => None,
            })
    }

    /// 等待对端关闭（本端会自动回 ACK+FIN 并完成关闭）。
    pub fn wait_closed(&self, timeout: Duration) -> Result<(), StackError> {
        let tuple = self.tuple;
        self.stack
            .wait_for(timeout, "close", |core| match core.state_of(&tuple) {
                Some(TcpState::Closed) | None => Some(()),
                _ => None,
            })
    }
}

fn receiver_loop(device: Arc<dyn Device>, core: Arc<CoreShared>) {
    loop {
        match device.receive() {
            Ok(bytes) => {
                let outputs = match Ipv4Packet::parse(&bytes) {
                    Ok(packet) if packet.header.protocol == IpProtocol::Tcp => {
                        let mut guard = core.core.lock().unwrap();
                        guard.handle_segment(packet.header.src, packet.header.dst, packet.payload)
                    }
                    _ => Vec::new(),
                };

                core.cv.notify_all();

                let mut send_failed = false;
                for packet in outputs {
                    if let Err(error) = device.send(&packet) {
                        if !matches!(error, DeviceError::ShuttingDown) {
                            core.record_failure(&error);
                        }
                        send_failed = true;
                        break;
                    }
                }
                if send_failed {
                    break;
                }
            }
            Err(DeviceError::ShuttingDown) => break,
            Err(error) => {
                // 非主动关闭的设备错误：记录后退出，让阻塞中的调用尽快返回。
                core.record_failure(&error);
                break;
            }
        }
    }
    core.cv.notify_all();
}
