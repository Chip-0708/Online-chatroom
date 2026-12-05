//! 覆盖网络节点：一个 `TcpCore` 加一个待发队列，不依赖线程和设备。
//!
//! 宿主（`wasm` 模块，或测试）只做两件事：把收到的 IPv4 包交给 [`Node::input`]，
//! 把 [`Node::next_packet`] 取出的包发到链路上；另外周期性调用 [`Node::tick`]
//! 驱动重传、延迟 ACK、keepalive 和 CLOSED 表项回收。应用侧通过整数句柄使用连接。
//!
//! 节点按链路设置 MTU（决定 MSS），并只信任网关发出的 ICMP 目的不可达：收到后立即
//! 关闭被引用的连接（见 `network::icmp`）。

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::Ipv4Addr;

use thiserror::Error;

use crate::network::icmp::parse_unreachable;
use crate::network::ipv4::{IpProtocol, Ipv4Packet};
use crate::time::Instant;
use crate::transport::{CoreError, TcpCore, TcpFourTuple, TcpState, TcpTuning, CLOSED_TIMEOUT};

const EPHEMERAL_FIRST: u16 = 49152;
const EPHEMERAL_COUNT: u32 = 16384;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum NodeError {
    #[error("unknown connection handle")]
    UnknownHandle,
    #[error("no free local port")]
    NoPort,
    #[error(transparent)]
    Core(#[from] CoreError),
}

pub struct Node {
    core: TcpCore,
    outbox: VecDeque<Vec<u8>>,
    handles: HashMap<u32, TcpFourTuple>,
    closing: HashSet<u32>,
    next_handle: u32,
    next_port: u32,
    gateway: Option<Ipv4Addr>,
}

impl Node {
    pub fn new(local_ip: Ipv4Addr, port_seed: u32) -> Self {
        Self {
            core: TcpCore::new(local_ip),
            outbox: VecDeque::new(),
            handles: HashMap::new(),
            closing: HashSet::new(),
            next_handle: 1,
            next_port: port_seed % EPHEMERAL_COUNT,
            gateway: None,
        }
    }

    /// 链路 MTU：MSS = MTU − 40，在 SYN 中通告。
    pub fn with_mtu(mut self, mtu: usize) -> Self {
        self.core = self.core.with_mtu(mtu);
        self
    }

    /// 关闭部分优化，用于消融实验。
    pub fn with_tuning(mut self, tuning: TcpTuning) -> Self {
        self.core = self.core.with_tuning(tuning);
        self
    }

    /// 网关地址：只接受它发出的 ICMP 目的不可达。
    pub fn with_gateway(mut self, gateway: Ipv4Addr) -> Self {
        self.gateway = Some(gateway);
        self
    }

    pub fn local_ip(&self) -> Ipv4Addr {
        self.core.local_ip()
    }

    /// 处理链路上收到的一个 IPv4 包；非 TCP 或目的地址不是本节点的包被忽略。
    pub fn input(&mut self, bytes: &[u8]) {
        if let Ok(packet) = Ipv4Packet::parse(bytes) {
            let now = Instant::now();
            if packet.header.dst != self.local_ip() {
                // 不是发给本节点的包。
            } else if packet.header.protocol == IpProtocol::Tcp {
                let out = self.core.handle_segment_at(now, packet.header.src, packet.header.dst, packet.payload);
                self.outbox.extend(out);
            } else if let Some(flow) = self.gateway.and_then(|gateway| parse_unreachable(&packet, gateway)) {
                if flow.src == self.local_ip() {
                    let tuple = TcpFourTuple::new(flow.src, flow.src_port, flow.dst, flow.dst_port);
                    self.core.abort(&tuple, now);
                }
            }
        }
        self.drive_closes();
    }

    /// 重传、keepalive 与 CLOSED 表项回收；建议每 100 ms 调用一次。
    pub fn tick(&mut self) {
        let now = Instant::now();
        let out = self.core.handle_timeouts_at(now);
        self.outbox.extend(out);
        self.core.reap_closed(now, CLOSED_TIMEOUT);
        self.drive_closes();
    }

    /// 取出一个待发送的 IPv4 包。
    pub fn next_packet(&mut self) -> Option<Vec<u8>> {
        self.outbox.pop_front()
    }

    pub fn listen(&mut self, port: u16) {
        self.core.listen(port);
    }

    /// 取出一个已完成三次握手的连接。
    pub fn accept(&mut self, port: u16) -> Option<u32> {
        let tuple = self.core.take_accepted(port)?;
        Some(self.register(tuple))
    }

    /// 主动连接：分配临时端口并发出 SYN，返回句柄。
    pub fn connect(&mut self, remote_ip: Ipv4Addr, remote_port: u16) -> Result<u32, NodeError> {
        let local_port = (0..EPHEMERAL_COUNT)
            .map(|offset| EPHEMERAL_FIRST + ((self.next_port + offset) % EPHEMERAL_COUNT) as u16)
            .find(|port| !self.core.local_port_in_use(*port))
            .ok_or(NodeError::NoPort)?;
        self.next_port = (local_port - EPHEMERAL_FIRST) as u32 + 1;
        let tuple = TcpFourTuple::new(self.local_ip(), local_port, remote_ip, remote_port);
        let out = self.core.start_connect_at(Instant::now(), &tuple)?;
        self.outbox.extend(out);
        Ok(self.register(tuple))
    }

    pub fn send(&mut self, handle: u32, data: &[u8]) -> Result<(), NodeError> {
        let tuple = self.tuple(handle)?;
        let out = self.core.send_data_at(Instant::now(), &tuple, data)?;
        self.outbox.extend(out);
        Ok(())
    }

    pub fn recv(&mut self, handle: u32, max: usize) -> Result<Option<Vec<u8>>, NodeError> {
        let tuple = self.tuple(handle)?;
        Ok(self.core.take_recv(&tuple, max))
    }

    /// 连接状态；表项已被回收时视为 CLOSED。
    pub fn state(&self, handle: u32) -> Result<TcpState, NodeError> {
        let tuple = self.tuple(handle)?;
        Ok(self.core.state_of(&tuple).unwrap_or(TcpState::Closed))
    }

    /// 对端地址与端口。
    pub fn peer(&self, handle: u32) -> Result<(Ipv4Addr, u16), NodeError> {
        let tuple = self.tuple(handle)?;
        Ok((tuple.remote_ip, tuple.remote_port))
    }

    /// 请求关闭：发送缓冲排空后发出 FIN，调用立即返回。
    pub fn close(&mut self, handle: u32) -> Result<(), NodeError> {
        self.tuple(handle)?;
        self.closing.insert(handle);
        self.drive_closes();
        Ok(())
    }

    /// 释放句柄；连接表项由核心按 CLOSED 超时回收。
    pub fn release(&mut self, handle: u32) {
        self.handles.remove(&handle);
        self.closing.remove(&handle);
    }

    fn register(&mut self, tuple: TcpFourTuple) -> u32 {
        let handle = self.next_handle;
        self.next_handle = self.next_handle.wrapping_add(1).max(1);
        self.handles.insert(handle, tuple);
        handle
    }

    fn tuple(&self, handle: u32) -> Result<TcpFourTuple, NodeError> {
        self.handles.get(&handle).copied().ok_or(NodeError::UnknownHandle)
    }

    fn drive_closes(&mut self) {
        if self.closing.is_empty() {
            return;
        }
        let now = Instant::now();
        let mut finished = Vec::new();
        for &handle in &self.closing {
            let Some(tuple) = self.handles.get(&handle).copied() else {
                finished.push(handle);
                continue;
            };
            match self.core.state_of(&tuple) {
                Some(TcpState::Established) if self.core.send_buffer_empty(&tuple) => {
                    if let Ok(out) = self.core.start_close_at(now, &tuple) {
                        self.outbox.extend(out);
                    }
                    finished.push(handle);
                }
                // 握手中或仍有未确认数据：等下一次输入或 tick。
                Some(TcpState::SynSent | TcpState::SynReceived | TcpState::Established) => {}
                // 被动关闭由核心自动完成；其余状态无需再发 FIN。
                _ => finished.push(handle),
            }
        }
        for handle in finished {
            self.closing.remove(&handle);
        }
    }
}
