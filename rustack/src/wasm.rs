//! wasm32 导出接口：一个 wasm 实例对应覆盖网络中的一个节点。
//!
//! 宿主负责推进时钟（`rs_clock`）和搬运 IPv4 包（`rs_input` / `rs_next_packet`）。
//! 内存约定：宿主用 `rs_buffer(len)` 取得输入区地址并写入字节；输出（待发的包、
//! 读出的数据）写入输出区并返回长度，宿主从 `rs_out_ptr()` 读取。
//! 返回值约定：非负为结果，负数为错误码。

use std::cell::RefCell;
use std::net::Ipv4Addr;

use crate::network::forward::{forward, ForwardError};
use crate::network::icmp::host_unreachable;
use crate::node::{Node, NodeError};
use crate::time;
use crate::transport::{CoreError, TcpState, TcpTuning};

const ERR_NOT_INITIALIZED: i32 = -1;
const ERR_UNKNOWN_HANDLE: i32 = -2;
const ERR_INVALID_STATE: i32 = -3;
const ERR_BUFFER_FULL: i32 = -4;
const ERR_NO_PORT: i32 = -5;
const ERR_OTHER: i32 = -6;
const ERR_MALFORMED: i32 = -10;
const ERR_CHECKSUM: i32 = -11;
const ERR_SPOOFED: i32 = -12;
const ERR_TTL: i32 = -13;

thread_local! {
    static NODE: RefCell<Option<Node>> = const { RefCell::new(None) };
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static LAST_DST: RefCell<u32> = const { RefCell::new(0) };
}

fn code(error: NodeError) -> i32 {
    match error {
        NodeError::UnknownHandle => ERR_UNKNOWN_HANDLE,
        NodeError::NoPort => ERR_NO_PORT,
        NodeError::Core(CoreError::InvalidState { .. } | CoreError::UnknownConnection(_)) => ERR_INVALID_STATE,
        NodeError::Core(CoreError::SendBufferFull { .. }) => ERR_BUFFER_FULL,
        NodeError::Core(_) => ERR_OTHER,
    }
}

fn with_node(f: impl FnOnce(&mut Node) -> i32) -> i32 {
    NODE.with_borrow_mut(|node| node.as_mut().map_or(ERR_NOT_INITIALIZED, f))
}

fn input(len: u32) -> Vec<u8> {
    INPUT.with_borrow(|input| input[..(len as usize).min(input.len())].to_vec())
}

fn emit(bytes: Vec<u8>) -> i32 {
    let len = bytes.len() as i32;
    OUTPUT.set(bytes);
    len
}

fn state_code(state: TcpState) -> i32 {
    match state {
        TcpState::Closed => 0,
        TcpState::Listen => 1,
        TcpState::SynSent => 2,
        TcpState::SynReceived => 3,
        TcpState::Established => 4,
        TcpState::FinWait1 => 5,
        TcpState::FinWait2 => 6,
        TcpState::CloseWait => 7,
        TcpState::LastAck => 8,
        TcpState::Closing => 9,
    }
}

/// 以地址 `ip`（主机字节序）创建本实例的节点；`seed` 由宿主提供的随机数；
/// `mtu` 为链路 MTU；`gateway` 为可信 ICMP 来源（0 表示不接受 ICMP）；
/// `flags` 第 0 位关闭延迟确认，第 1 位关闭自适应 RTO（消融实验用，正常为 0）。
#[no_mangle]
pub extern "C" fn rs_init(ip: u32, seed: u32, mtu: u32, gateway: u32, flags: u32) {
    time::seed(seed);
    let tuning = TcpTuning { delayed_ack: flags & 1 == 0, adaptive_rto: flags & 2 == 0 };
    let mut node = Node::new(Ipv4Addr::from(ip), seed.rotate_left(16))
        .with_mtu(mtu as usize)
        .with_tuning(tuning);
    if gateway != 0 {
        node = node.with_gateway(Ipv4Addr::from(gateway));
    }
    NODE.set(Some(node));
}

#[no_mangle]
pub extern "C" fn rs_clock(millis: f64) {
    time::advance_to(millis);
}

#[no_mangle]
pub extern "C" fn rs_buffer(len: u32) -> *mut u8 {
    INPUT.with_borrow_mut(|input| {
        input.resize(len as usize, 0);
        input.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn rs_out_ptr() -> *const u8 {
    OUTPUT.with_borrow(|output| output.as_ptr())
}

#[no_mangle]
pub extern "C" fn rs_input(len: u32) -> i32 {
    let bytes = input(len);
    with_node(|node| {
        node.input(&bytes);
        0
    })
}

#[no_mangle]
pub extern "C" fn rs_tick() -> i32 {
    with_node(|node| {
        node.tick();
        0
    })
}

/// 取出一个待发送的 IPv4 包，返回长度；没有待发包时返回 0。
#[no_mangle]
pub extern "C" fn rs_next_packet() -> i32 {
    with_node(|node| node.next_packet().map_or(0, emit))
}

#[no_mangle]
pub extern "C" fn rs_listen(port: u32) -> i32 {
    with_node(|node| {
        node.listen(port as u16);
        0
    })
}

/// 返回新连接的句柄；没有待接受的连接时返回 0。
#[no_mangle]
pub extern "C" fn rs_accept(port: u32) -> i32 {
    with_node(|node| node.accept(port as u16).map_or(0, |handle| handle as i32))
}

#[no_mangle]
pub extern "C" fn rs_connect(ip: u32, port: u32) -> i32 {
    with_node(|node| match node.connect(Ipv4Addr::from(ip), port as u16) {
        Ok(handle) => handle as i32,
        Err(error) => code(error),
    })
}

/// 发送输入区中的 `len` 字节。
#[no_mangle]
pub extern "C" fn rs_send(handle: u32, len: u32) -> i32 {
    let bytes = input(len);
    with_node(|node| node.send(handle, &bytes).map_or_else(code, |()| 0))
}

/// 读出最多 `max` 字节到输出区，返回长度；暂无数据时返回 0。
#[no_mangle]
pub extern "C" fn rs_recv(handle: u32, max: u32) -> i32 {
    with_node(|node| match node.recv(handle, max as usize) {
        Ok(Some(bytes)) => emit(bytes),
        Ok(None) => 0,
        Err(error) => code(error),
    })
}

#[no_mangle]
pub extern "C" fn rs_state(handle: u32) -> i32 {
    with_node(|node| node.state(handle).map_or_else(code, state_code))
}

/// 对端地址（主机字节序）；句柄无效时返回 0。
#[no_mangle]
pub extern "C" fn rs_peer_ip(handle: u32) -> u32 {
    NODE.with_borrow(|node| {
        node.as_ref().and_then(|node| node.peer(handle).ok()).map_or(0, |(ip, _)| u32::from(ip))
    })
}

#[no_mangle]
pub extern "C" fn rs_peer_port(handle: u32) -> i32 {
    with_node(|node| node.peer(handle).map_or_else(code, |(_, port)| port as i32))
}

#[no_mangle]
pub extern "C" fn rs_close(handle: u32) -> i32 {
    with_node(|node| node.close(handle).map_or_else(code, |()| 0))
}

#[no_mangle]
pub extern "C" fn rs_release(handle: u32) -> i32 {
    with_node(|node| {
        node.release(handle);
        0
    })
}

/// 中继转发检查：就地改写输入区中的包（TTL 与校验和）。成功返回 0，
/// 目的地址由 `rs_forward_dst` 读取；不需要先调用 `rs_init`。
#[no_mangle]
pub extern "C" fn rs_forward(len: u32, lease: u32) -> i32 {
    INPUT.with_borrow_mut(|input| {
        let end = (len as usize).min(input.len());
        match forward(&mut input[..end], Ipv4Addr::from(lease)) {
            Ok(dst) => {
                LAST_DST.set(u32::from(dst));
                0
            }
            Err(ForwardError::Malformed) => ERR_MALFORMED,
            Err(ForwardError::BadChecksum) => ERR_CHECKSUM,
            Err(ForwardError::Spoofed { .. }) => ERR_SPOOFED,
            Err(ForwardError::TtlExpired) => ERR_TTL,
        }
    })
}

#[no_mangle]
pub extern "C" fn rs_forward_dst() -> u32 {
    LAST_DST.with_borrow(|dst| *dst)
}

/// 中继生成 ICMP 主机不可达：输入区为被引用的原始包（至少 IPv4 首部 + 8 字节），
/// 报文写入输出区并返回长度；输入不完整时返回 `ERR_MALFORMED`。不需要先调用 `rs_init`。
#[no_mangle]
pub extern "C" fn rs_icmp_unreachable(len: u32, gateway: u32) -> i32 {
    let bytes = input(len);
    host_unreachable(Ipv4Addr::from(gateway), &bytes).map_or(ERR_MALFORMED, emit)
}
