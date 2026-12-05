//! TCP 连接管理与可靠传输（纯状态机）。
//!
//! 输入收到的 TCP 段，输出要发送的完整 IPv4 包；设备、线程和阻塞等待由
//! `transport::stack` 负责。所有时间点都由调用方传入，状态机本身不读取时钟。
//!
//! ```text
//! MSS    send_mss = min(MTU_local − 40, MSS_peer)，MSS_peer 取自 SYN 选项，缺省 536   RFC 9293 §3.7.1
//! ACK    按序数据累计 2 段立即确认，否则延迟 ACK_DELAY；有数据发出时捎带确认        RFC 1122 §4.2.3.2
//! RTO    R′ 为不含重传的样本（Karn）；α = 1/8，β = 1/4，G 为时钟粒度               RFC 6298
//!        RTTVAR ← (1−β)·RTTVAR + β·|SRTT − R′|，SRTT ← (1−α)·SRTT + α·R′
//!        RTO = clamp(SRTT + max(G, 4·RTTVAR), 1 s, 60 s)，超时后 RTO ← 2·RTO
//! 放弃   未确认数据 R2 = 20 s 无进展即关闭连接                                       RFC 9293 §3.8.3
//! ```
//!
//! 数据重传是 go-back-N；SYN / SYN-ACK / FIN 超时按 1s、2s、4s、8s 退避，最多 4 次。

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::net::Ipv4Addr;
use std::time::Duration;

use thiserror::Error;

use crate::network::ipv4::{IpProtocol, Ipv4Error, Ipv4PacketBuilder};
use crate::time::Instant;
use crate::transport::tcp::{TcpError, TcpFlags, TcpSegment, TcpSegmentBuilder};

/// 单个 TCP 段承载的最大应用数据量（远小于 MTU，便于演示分段）。
pub const TCP_MSS: usize = 1024;
/// IPv4 与 TCP 基本首部长度之和；MSS = MTU − 40。
pub const TCP_IP_HEADERS: usize = 40;
/// 对端 SYN 未携带 MSS 选项时使用的默认值（RFC 9293 §3.7.1）。
pub const DEFAULT_PEER_MSS: usize = 536;
/// 本端 MSS 上限：IPv4 总长度最大 65535。
pub const MAX_MSS: usize = 65535 - TCP_IP_HEADERS;
/// 初始重传超时，也是控制报文退避的基数（RFC 6298 §2.1）。
pub const RETRANSMIT_TIMEOUT: Duration = Duration::from_secs(1);
/// RTO 下限与上限（RFC 6298 §2.4、§2.5）。
pub const RTO_MIN: Duration = Duration::from_secs(1);
pub const RTO_MAX: Duration = Duration::from_secs(60);
/// 时钟粒度 G：宿主每 100 ms 驱动一次超时检查。
pub const CLOCK_GRANULARITY: Duration = Duration::from_millis(100);
/// 未确认数据持续 R2 没有确认进展即判定对端不可达（RFC 9293 §3.8.3）。
pub const DATA_GIVE_UP: Duration = Duration::from_secs(20);
/// 延迟确认时长（RFC 1122 §4.2.3.2 要求小于 0.5 s）。
pub const ACK_DELAY: Duration = Duration::from_millis(40);
/// 控制报文（SYN / SYN-ACK / FIN）的最大重传次数。
///
/// 退避序列为 1s、2s、4s、8s：约 15 秒后仍未收到确认就放弃。
pub const MAX_CONTROL_RETRANSMISSIONS: u32 = 4;
/// CLOSED 表项在连接表里保留的时间（替代 TIME_WAIT），到期后回收并释放端口。
pub const CLOSED_TIMEOUT: Duration = Duration::from_secs(10);
/// 发送缓冲上限（安全阀，不做窗口通告）。
pub const MAX_SEND_BUFFER: usize = 1024 * 1024;
/// 接收缓冲上限；超出后丢弃新数据并照常回 ACK。
pub const MAX_RECV_BUFFER: usize = 1024 * 1024;
/// 空闲多久后开始发送 TCP keepalive 探测。
pub const KEEPALIVE_IDLE: Duration = Duration::from_secs(10);
/// keepalive 探测之间的间隔。
pub const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(3);
/// 连续多少次 keepalive 探测没有响应就关闭连接。
pub const KEEPALIVE_PROBES: u32 = 3;

/// TCP 四元组：本地地址/端口 + 远端地址/端口。
///
/// 连接表以它为键。收到一个段时，用"目的地址/端口"当本地一侧、
/// "源地址/端口"当远端一侧来查找连接。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TcpFourTuple {
    pub local_ip: Ipv4Addr,
    pub local_port: u16,
    pub remote_ip: Ipv4Addr,
    pub remote_port: u16,
}

impl TcpFourTuple {
    pub fn new(local_ip: Ipv4Addr, local_port: u16, remote_ip: Ipv4Addr, remote_port: u16) -> Self {
        Self {
            local_ip,
            local_port,
            remote_ip,
            remote_port,
        }
    }
}

impl fmt::Display for TcpFourTuple {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}:{} -> {}:{}",
            self.local_ip, self.local_port, self.remote_ip, self.remote_port
        )
    }
}

/// TCP 连接状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TcpState {
    Closed,
    Listen,
    SynSent,
    SynReceived,
    Established,
    FinWait1,
    FinWait2,
    CloseWait,
    LastAck,
    Closing,
}

impl fmt::Display for TcpState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let name = match self {
            Self::Closed => "CLOSED",
            Self::Listen => "LISTEN",
            Self::SynSent => "SYN_SENT",
            Self::SynReceived => "SYN_RECEIVED",
            Self::Established => "ESTABLISHED",
            Self::FinWait1 => "FIN_WAIT_1",
            Self::FinWait2 => "FIN_WAIT_2",
            Self::CloseWait => "CLOSE_WAIT",
            Self::LastAck => "LAST_ACK",
            Self::Closing => "CLOSING",
        };
        f.write_str(name)
    }
}

/// 连接表里的一个连接。
#[derive(Debug, Clone)]
pub struct ConnectionState {
    pub tuple: TcpFourTuple,
    pub state: TcpState,
    /// 最老的未确认序号。
    pub send_una: u32,
    /// 本端下一次发送使用的序号。
    pub send_next: u32,
    /// 未确认的发送数据（从 send_una 开始）。
    pub send_buffer: Vec<u8>,
    /// 期望从对端收到的下一个序号。
    pub recv_next: u32,
    /// 已收到、等待应用读取的数据（按序）。
    pub recv_buffer: Vec<u8>,
    /// 最近一次确认进展（或发送缓冲由空变为非空）的时间，用于 R2 判定。
    pub last_ack_at: Instant,
    /// 最近一次发出（或重传）数据的时间；重传定时器从这里起算。
    pub retransmit_at: Instant,
    /// 本连接的发送 MSS：min(本端 MSS, 对端 SYN 中的 MSS 选项)。
    pub send_mss: usize,
    /// RFC 6298 的平滑 RTT 与 RTT 偏差；尚无样本时 `srtt` 为 None。
    pub srtt: Option<Duration>,
    pub rttvar: Duration,
    /// 当前重传超时。
    pub rto: Duration,
    /// 正在计时的段：(段末序号, 发出时间)。重传后丢弃（Karn 算法）。
    pub rtt_probe: Option<(u32, Instant)>,
    /// 已收到、尚未确认的按序数据段数，以及其中第一段到达的时间。
    pub ack_pending: u32,
    pub ack_since: Instant,
    /// 最近一次发送控制报文（SYN / SYN-ACK / FIN）的时间。
    pub control_sent_at: Instant,
    /// 当前控制报文已经重传的次数，用于计算指数退避。
    pub control_retransmissions: u32,
    /// 未确认数据已经连续重传的次数；收到推进 `send_una` 的 ACK 时清零。
    pub data_retransmissions: u32,
    /// 最近一次收到对端报文的时间，用于 keepalive 空闲判断。
    pub last_activity_at: Instant,
    /// 已经发送的 keepalive 探测次数。
    pub keepalive_probes: u32,
    /// 最近一次发送 keepalive 探测的时间。
    pub keepalive_sent_at: Instant,
    /// 进入 CLOSED 的时间；用于 `reap_closed` 判断是否回收。
    pub closed_at: Option<Instant>,
    /// 是否已经放进 accept 队列。
    pub queued_for_accept: bool,
}

/// 连接管理错误。
#[derive(Debug, Error, PartialEq, Eq)]
pub enum CoreError {
    #[error("connection already exists: {0}")]
    DuplicateConnection(TcpFourTuple),

    #[error("unknown connection: {0}")]
    UnknownConnection(TcpFourTuple),

    #[error("invalid transition in state {state} for {tuple}")]
    InvalidState {
        tuple: TcpFourTuple,
        state: TcpState,
    },

    #[error("local address mismatch: core has {core_ip}, tuple has {tuple_ip}")]
    LocalAddressMismatch {
        core_ip: Ipv4Addr,
        tuple_ip: Ipv4Addr,
    },

    #[error("cannot close: unacknowledged data remains for {0}")]
    PendingData(TcpFourTuple),

    #[error("send buffer limit exceeded: {buffered} buffered + {additional} new > {limit} bytes")]
    SendBufferFull {
        buffered: usize,
        additional: usize,
        limit: usize,
    },

    #[error("cannot build TCP packet: {0}")]
    Build(#[from] TcpError),

    #[error("cannot build IPv4 packet: {0}")]
    Ipv4(#[from] Ipv4Error),
}

/// 纯状态机的 TCP 核心：连接表、监听端口、accept 队列、可靠发送/接收。
pub struct TcpCore {
    local_ip: Ipv4Addr,
    connections: HashMap<TcpFourTuple, ConnectionState>,
    listeners: HashMap<u16, ()>,
    accept_queues: HashMap<u16, VecDeque<TcpFourTuple>>,
    next_isn: u32,
    /// 本端 MSS，在 SYN / SYN-ACK 中通告。
    local_mss: usize,
    tuning: TcpTuning,
}

/// 可单独关闭的优化，用于消融实验；默认全部开启。关闭后的行为与优化前一致：
/// 每个按序数据段立即确认；RTO 固定为 1 s，不随 RTT 调整，也不退避。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TcpTuning {
    pub delayed_ack: bool,
    pub adaptive_rto: bool,
}

impl Default for TcpTuning {
    fn default() -> Self {
        Self { delayed_ack: true, adaptive_rto: true }
    }
}

impl TcpCore {
    pub fn new(local_ip: Ipv4Addr) -> Self {
        let seed = crate::time::isn_seed();
        Self {
            local_ip,
            connections: HashMap::new(),
            listeners: HashMap::new(),
            accept_queues: HashMap::new(),
            next_isn: seed,
            local_mss: TCP_MSS,
            tuning: TcpTuning::default(),
        }
    }

    pub fn with_tuning(mut self, tuning: TcpTuning) -> Self {
        self.tuning = tuning;
        self
    }

    /// 按链路 MTU 设置本端 MSS：MSS = MTU − 40。原生 TUN 链路沿用 `TCP_MSS`；
    /// 覆盖网络的一条链路消息承载一个完整 IPv4 包，MTU 可取 65535。
    pub fn with_mtu(mut self, mtu: usize) -> Self {
        self.local_mss = mtu.saturating_sub(TCP_IP_HEADERS).clamp(DEFAULT_PEER_MSS, MAX_MSS);
        self
    }

    pub fn local_mss(&self) -> usize {
        self.local_mss
    }

    /// 立即关闭连接（收到网关的 ICMP 目的不可达时使用）。返回连接此前是否处于活动状态。
    pub fn abort(&mut self, tuple: &TcpFourTuple, now: Instant) -> bool {
        match self.connections.get_mut(tuple) {
            Some(conn) if conn.state != TcpState::Closed => {
                enter_closed(conn, now);
                true
            }
            _ => false,
        }
    }

    pub fn local_ip(&self) -> Ipv4Addr {
        self.local_ip
    }

    pub fn listen(&mut self, port: u16) {
        self.listeners.insert(port, ());
    }

    pub fn is_listening(&self, port: u16) -> bool {
        self.listeners.contains_key(&port)
    }

    /// 本端端口是否已被连接表（含关闭中的表项）或监听占用。
    pub fn local_port_in_use(&self, port: u16) -> bool {
        self.listeners.contains_key(&port)
            || self
                .connections
                .keys()
                .any(|tuple| tuple.local_port == port)
    }

    pub fn state_of(&self, tuple: &TcpFourTuple) -> Option<TcpState> {
        self.connections.get(tuple).map(|c| c.state)
    }

    pub fn connection(&self, tuple: &TcpFourTuple) -> Option<&ConnectionState> {
        self.connections.get(tuple)
    }

    pub fn take_accepted(&mut self, port: u16) -> Option<TcpFourTuple> {
        self.accept_queues.get_mut(&port)?.pop_front()
    }

    /// 回收超过 `timeout` 的 CLOSED 表项，返回被删除的四元组。
    ///
    /// CLOSED 表项在表里保留一段时间用于隔离旧包；到期后删除，并从
    /// accept 队列中同步清理，端口随之释放。
    pub fn reap_closed(&mut self, now: Instant, timeout: Duration) -> Vec<TcpFourTuple> {
        let expired: Vec<TcpFourTuple> = self
            .connections
            .iter()
            .filter(|(_, conn)| {
                conn.state == TcpState::Closed
                    && conn
                        .closed_at
                        .is_some_and(|closed_at| now.saturating_duration_since(closed_at) >= timeout)
            })
            .map(|(tuple, _)| *tuple)
            .collect();

        for tuple in &expired {
            self.connections.remove(tuple);
            for queue in self.accept_queues.values_mut() {
                queue.retain(|queued| queued != tuple);
            }
        }
        expired
    }

    /// 未确认发送数据是否已经清空（用于关闭前排空发送缓冲）。
    pub fn send_buffer_empty(&self, tuple: &TcpFourTuple) -> bool {
        match self.connections.get(tuple) {
            Some(connection) => connection.send_una == connection.send_next,
            None => false,
        }
    }

    /// 主动连接：建立连接表项并发 SYN。
    pub fn start_connect(&mut self, tuple: &TcpFourTuple) -> Result<Vec<Vec<u8>>, CoreError> {
        self.start_connect_at(Instant::now(), tuple)
    }

    /// 带显式时间点的主动连接。
    pub fn start_connect_at(
        &mut self,
        now: Instant,
        tuple: &TcpFourTuple,
    ) -> Result<Vec<Vec<u8>>, CoreError> {
        if tuple.local_ip != self.local_ip {
            return Err(CoreError::LocalAddressMismatch {
                core_ip: self.local_ip,
                tuple_ip: tuple.local_ip,
            });
        }
        if self.connections.contains_key(tuple) {
            return Err(CoreError::DuplicateConnection(*tuple));
        }

        let isn = self.next_isn();
        self.connections.insert(
            *tuple,
            ConnectionState::new(*tuple, TcpState::SynSent, isn, 0, now),
        );

        let mut out = Vec::new();
        push_syn_packet(&mut out, self.local_ip, tuple, false, isn, 0, self.local_mss);
        Ok(out)
    }

    /// 应用层发送数据：追加到发送缓冲，按 MSS 分段后立即发送。
    ///
    /// 返回需要发送的 IPv4 包。调用方负责把它们写进设备。
    pub fn send_data(
        &mut self,
        tuple: &TcpFourTuple,
        data: &[u8],
    ) -> Result<Vec<Vec<u8>>, CoreError> {
        self.send_data_at(Instant::now(), tuple, data)
    }

    /// 带显式时间点的应用层发送。
    pub fn send_data_at(
        &mut self,
        now: Instant,
        tuple: &TcpFourTuple,
        data: &[u8],
    ) -> Result<Vec<Vec<u8>>, CoreError> {
        let local_ip = self.local_ip;
        let conn = self
            .connections
            .get_mut(tuple)
            .ok_or(CoreError::UnknownConnection(*tuple))?;

        if conn.state != TcpState::Established {
            return Err(CoreError::InvalidState {
                tuple: *tuple,
                state: conn.state,
            });
        }
        if data.is_empty() {
            return Ok(Vec::new());
        }
        if conn.send_buffer.len().saturating_add(data.len()) > MAX_SEND_BUFFER {
            return Err(CoreError::SendBufferFull {
                buffered: conn.send_buffer.len(),
                additional: data.len(),
                limit: MAX_SEND_BUFFER,
            });
        }

        let was_empty = conn.send_buffer.is_empty();
        conn.send_buffer.extend_from_slice(data);

        let mut out = Vec::new();
        let mut offset = conn.send_next.wrapping_sub(conn.send_una) as usize;
        while offset < conn.send_buffer.len() {
            let end = (offset + conn.send_mss).min(conn.send_buffer.len());
            let chunk = conn.send_buffer[offset..end].to_vec();
            let seq = conn.send_next;
            // 数据段携带最新确认号，待发的延迟 ACK 随之取消。
            let ack = conn.take_ack();
            push_data_packet(&mut out, local_ip, tuple, seq, ack, &chunk);
            conn.send_next = conn.send_next.wrapping_add(chunk.len() as u32);
            offset = end;
        }

        if was_empty {
            conn.last_ack_at = now;
            conn.retransmit_at = now;
        }
        if conn.rtt_probe.is_none() {
            conn.rtt_probe = Some((conn.send_next, now));
        }
        Ok(out)
    }

    /// 应用层接收数据：从 recv_buffer 取出最多 `max` 字节。
    pub fn take_recv(&mut self, tuple: &TcpFourTuple, max: usize) -> Option<Vec<u8>> {
        let conn = self.connections.get_mut(tuple)?;
        if conn.recv_buffer.is_empty() || max == 0 {
            return None;
        }
        let count = max.min(conn.recv_buffer.len());
        Some(conn.recv_buffer.drain(..count).collect())
    }

    /// 检查各个连接的重传超时，返回需要重发的包（go-back-N）。
    pub fn handle_timeouts(&mut self) -> Vec<Vec<u8>> {
        self.handle_timeouts_at(Instant::now())
    }

    /// 带显式时间点的超时检查。
    ///
    /// 两类超时：
    /// - ESTABLISHED 下发出到期的延迟 ACK；重发未确认数据（go-back-N，RFC 6298 RTO，
    ///   R2 内无确认进展则放弃）；
    /// - 握手中和关闭中重发控制报文 SYN / SYN-ACK / FIN（指数退避，最多
    ///   `MAX_CONTROL_RETRANSMISSIONS` 次；超过后放弃，连接置为 CLOSED）。
    pub fn handle_timeouts_at(&mut self, now: Instant) -> Vec<Vec<u8>> {
        let local_ip = self.local_ip;
        let local_mss = self.local_mss;
        let tuning = self.tuning;
        let mut out = Vec::new();

        for conn in self.connections.values_mut() {
            let state = conn.state;
            let tuple = conn.tuple;

            match state {
                TcpState::Established => {
                    if conn.ack_pending > 0
                        && now.saturating_duration_since(conn.ack_since) >= ACK_DELAY
                    {
                        let ack = conn.take_ack();
                        push_packet(&mut out, local_ip, &tuple, TcpFlags::empty().with(TcpFlags::ACK), conn.send_next, ack);
                    }
                    if conn.send_una != conn.send_next {
                        if now.saturating_duration_since(conn.last_ack_at) >= DATA_GIVE_UP {
                            // R2 内没有任何确认进展：对端不可达，放弃连接并等待回收。
                            enter_closed(conn, now);
                            continue;
                        }
                        if now.saturating_duration_since(conn.retransmit_at) < conn.rto {
                            continue;
                        }

                        let mut offset = 0;
                        while offset < conn.send_buffer.len() {
                            let end = (offset + conn.send_mss).min(conn.send_buffer.len());
                            let chunk = conn.send_buffer[offset..end].to_vec();
                            let seq = conn.send_una.wrapping_add(offset as u32);
                            let ack = conn.take_ack();
                            push_data_packet(&mut out, local_ip, &tuple, seq, ack, &chunk);
                            offset = end;
                        }
                        conn.data_retransmissions += 1;
                        conn.retransmit_at = now;
                        if tuning.adaptive_rto {
                            conn.rto = (conn.rto * 2).min(RTO_MAX);
                        }
                        conn.rtt_probe = None;
                        continue;
                    }

                    // 没有未确认数据时，用 keepalive 探测对端是否还活着。
                    if conn.keepalive_probes == 0 {
                        if now.saturating_duration_since(conn.last_activity_at) < KEEPALIVE_IDLE {
                            continue;
                        }
                        push_keepalive_packet(&mut out, local_ip, &tuple, conn);
                        conn.keepalive_probes = 1;
                        conn.keepalive_sent_at = now;
                        continue;
                    }
                    if now.saturating_duration_since(conn.keepalive_sent_at) < KEEPALIVE_INTERVAL {
                        continue;
                    }
                    if conn.keepalive_probes >= KEEPALIVE_PROBES {
                        // 连续探测都没有响应：对端已经不可达。
                        enter_closed(conn, now);
                        continue;
                    }
                    push_keepalive_packet(&mut out, local_ip, &tuple, conn);
                    conn.keepalive_probes += 1;
                    conn.keepalive_sent_at = now;
                }
                TcpState::SynSent | TcpState::SynReceived => {
                    if !control_timeout_due(conn, now) {
                        continue;
                    }
                    if conn.control_retransmissions >= MAX_CONTROL_RETRANSMISSIONS {
                        // 对端一直没有任何响应：放弃这次握手。
                        enter_closed(conn, now);
                        continue;
                    }

                    // SYN 和 SYN-ACK 的序号都是已被占用、但尚未确认的那一个。
                    let seq = conn.send_una.wrapping_sub(1);
                    let syn_ack = state == TcpState::SynReceived;
                    let ack = if syn_ack { conn.recv_next } else { 0 };
                    push_syn_packet(&mut out, local_ip, &tuple, syn_ack, seq, ack, local_mss);
                    conn.control_retransmissions += 1;
                    conn.control_sent_at = now;
                }
                TcpState::FinWait1 | TcpState::Closing | TcpState::LastAck => {
                    if !control_timeout_due(conn, now) {
                        continue;
                    }
                    if conn.control_retransmissions >= MAX_CONTROL_RETRANSMISSIONS {
                        enter_closed(conn, now);
                        continue;
                    }

                    // FIN 消耗一个序号，最近发出的 FIN 序号是 send_next - 1。
                    let seq = conn.send_next.wrapping_sub(1);
                    let flags = TcpFlags::empty().with(TcpFlags::FIN).with(TcpFlags::ACK);
                    push_packet(&mut out, local_ip, &tuple, flags, seq, conn.recv_next);
                    conn.control_retransmissions += 1;
                    conn.control_sent_at = now;
                }
                _ => {}
            }
        }

        out
    }

    /// 主动关闭：发送缓冲必须已清空，发送 FIN。
    pub fn start_close(&mut self, tuple: &TcpFourTuple) -> Result<Vec<Vec<u8>>, CoreError> {
        self.start_close_at(Instant::now(), tuple)
    }

    /// 带显式时间点的主动关闭。
    pub fn start_close_at(
        &mut self,
        now: Instant,
        tuple: &TcpFourTuple,
    ) -> Result<Vec<Vec<u8>>, CoreError> {
        let (seq, ack) = {
            let conn = self
                .connections
                .get_mut(tuple)
                .ok_or(CoreError::UnknownConnection(*tuple))?;

            if conn.send_una != conn.send_next {
                return Err(CoreError::PendingData(*tuple));
            }

            match conn.state {
                TcpState::Established => {
                    let seq = conn.send_next;
                    let ack = conn.take_ack();
                    conn.send_next = conn.send_next.wrapping_add(1);
                    conn.state = TcpState::FinWait1;
                    conn.control_sent_at = now;
                    conn.control_retransmissions = 0;
                    (seq, ack)
                }
                state => {
                    return Err(CoreError::InvalidState {
                        tuple: *tuple,
                        state,
                    });
                }
            }
        };

        let mut out = Vec::new();
        push_packet(
            &mut out,
            self.local_ip,
            tuple,
            TcpFlags::empty().with(TcpFlags::FIN).with(TcpFlags::ACK),
            seq,
            ack,
        );
        Ok(out)
    }

    /// 处理一个收到的 TCP 段，返回需要发送的完整 IPv4 包。
    pub fn handle_segment(
        &mut self,
        src_ip: Ipv4Addr,
        dst_ip: Ipv4Addr,
        bytes: &[u8],
    ) -> Vec<Vec<u8>> {
        self.handle_segment_at(Instant::now(), src_ip, dst_ip, bytes)
    }

    /// 带显式时间点的段处理。
    pub fn handle_segment_at(
        &mut self,
        now: Instant,
        src_ip: Ipv4Addr,
        dst_ip: Ipv4Addr,
        bytes: &[u8],
    ) -> Vec<Vec<u8>> {
        let segment = match TcpSegment::parse(bytes, src_ip, dst_ip) {
            Ok(segment) => segment,
            Err(_) => return Vec::new(),
        };

        if dst_ip != self.local_ip {
            return Vec::new();
        }

        let key = TcpFourTuple {
            local_ip: dst_ip,
            local_port: segment.header.dst_port,
            remote_ip: src_ip,
            remote_port: segment.header.src_port,
        };

        if !self.connections.contains_key(&key) {
            return self.try_open(now, &key, &segment);
        }

        let state = self.connections[&key].state;

        // 同一四元组的旧连接已关闭：新的 SYN 直接回收旧表项（无 TIME_WAIT）。
        if state == TcpState::Closed
            && segment.header.flags.syn()
            && !segment.header.flags.ack()
        {
            self.connections.remove(&key);
            for queue in self.accept_queues.values_mut() {
                queue.retain(|tuple| tuple != &key);
            }
            return self.try_open(now, &key, &segment);
        }

        let mut out = Vec::new();
        self.process_segment(now, &key, state, &segment, &mut out);
        out
    }

    fn try_open(
        &mut self,
        now: Instant,
        key: &TcpFourTuple,
        segment: &TcpSegment<'_>,
    ) -> Vec<Vec<u8>> {
        if !segment.header.flags.syn() || segment.header.flags.ack() {
            return Vec::new();
        }
        if !self.listeners.contains_key(&key.local_port) {
            return Vec::new();
        }

        let isn = self.next_isn();
        let recv_next = segment.header.sequence_number.wrapping_add(1);
        self.connections.insert(
            *key,
            ConnectionState::new(*key, TcpState::SynReceived, isn, recv_next, now),
        );
        let conn = self.connections.get_mut(key).expect("just inserted");
        conn.send_mss = negotiated_mss(self.local_mss, &segment.header.options);

        let mut out = Vec::new();
        push_syn_packet(&mut out, self.local_ip, key, true, isn, recv_next, self.local_mss);
        out
    }

    fn process_segment(
        &mut self,
        now: Instant,
        key: &TcpFourTuple,
        state: TcpState,
        segment: &TcpSegment<'_>,
        out: &mut Vec<Vec<u8>>,
    ) {
        let local_ip = self.local_ip;
        let local_mss = self.local_mss;
        let tuning = self.tuning;
        let payload_len = segment.payload.len() as u32;
        let seg_seq = segment.header.sequence_number;
        let seg_ack = segment.header.acknowledgment_number;
        let flags = segment.header.flags;
        let is_fin = flags.fin();
        let is_ack = flags.ack();
        let is_rst = flags.rst();

        let conn = self.connections.get_mut(key).expect("connection exists");

        // 收到任何报文都说明对端还活着，重置 keepalive 空闲计时。
        conn.last_activity_at = now;
        conn.keepalive_probes = 0;

        // 只有 ACK Flag 置位时，确认号才可能推进发送缓冲。
        if is_ack {
            handle_ack(conn, seg_ack, now, tuning.adaptive_rto);
        }

        match state {
            TcpState::SynSent => {
                if is_rst {
                    enter_closed(conn, now);
                } else if flags.syn() && is_ack && seg_ack == conn.send_next {
                    conn.send_mss = negotiated_mss(local_mss, &segment.header.options);
                    conn.recv_next = seg_seq.wrapping_add(1);
                    let seq = conn.send_next;
                    let ack = conn.recv_next;
                    conn.state = TcpState::Established;
                    push_packet(
                        out,
                        local_ip,
                        key,
                        TcpFlags::empty().with(TcpFlags::ACK),
                        seq,
                        ack,
                    );
                }
            }
            TcpState::SynReceived => {
                if is_rst {
                    enter_closed(conn, now);
                } else if is_ack && seg_ack == conn.send_next {
                    conn.state = TcpState::Established;
                    if !conn.queued_for_accept {
                        conn.queued_for_accept = true;
                        self.accept_queues
                            .entry(key.local_port)
                            .or_default()
                            .push_back(*key);
                    }
                } else if flags.syn() {
                    // 对端重传了 SYN（多半是 SYN-ACK 丢了）：立即重发 SYN-ACK。
                    let seq = conn.send_una.wrapping_sub(1);
                    let ack = conn.recv_next;
                    conn.control_sent_at = now;
                    conn.control_retransmissions = 0;
                    push_packet(
                        out,
                        local_ip,
                        key,
                        TcpFlags::empty().with(TcpFlags::SYN).with(TcpFlags::ACK),
                        seq,
                        ack,
                    );
                }
            }
            TcpState::Established => {
                if is_rst {
                    enter_closed(conn, now);
                } else if is_fin {
                    if seg_seq == conn.recv_next {
                        if conn.recv_buffer.len() + payload_len as usize <= MAX_RECV_BUFFER {
                            conn.recv_buffer.extend_from_slice(segment.payload);
                            conn.recv_next = conn
                                .recv_next
                                .wrapping_add(payload_len)
                                .wrapping_add(1);
                            let seq = conn.send_next;
                            let ack = conn.recv_next;
                            conn.send_next = conn.send_next.wrapping_add(1);
                            conn.state = TcpState::LastAck;
                            conn.control_sent_at = now;
                            conn.control_retransmissions = 0;
                            push_packet(
                                out,
                                local_ip,
                                key,
                                TcpFlags::empty().with(TcpFlags::FIN).with(TcpFlags::ACK),
                                seq,
                                ack,
                            );
                        } else {
                            // 接收缓冲已满：不消费 FIN，只回当前 ACK，对端会重传。
                            let seq = conn.send_next;
                            let ack = conn.recv_next;
                            push_packet(
                                out,
                                local_ip,
                                key,
                                TcpFlags::empty().with(TcpFlags::ACK),
                                seq,
                                ack,
                            );
                        }
                    } else {
                        // 重复/乱序 FIN：只回当前 ACK。
                        let seq = conn.send_next;
                        let ack = conn.recv_next;
                        push_packet(
                            out,
                            local_ip,
                            key,
                            TcpFlags::empty().with(TcpFlags::ACK),
                            seq,
                            ack,
                        );
                    }
                } else if payload_len > 0 {
                    // 只接受正好等于 recv_next 的数据；重复/乱序数据丢弃。
                    // 接收缓冲满时同样丢弃，ACK 保持当前 recv_next，等待读端腾出空间。
                    let in_order = seg_seq == conn.recv_next
                        && conn.recv_buffer.len() + payload_len as usize <= MAX_RECV_BUFFER;
                    if in_order {
                        conn.recv_buffer.extend_from_slice(segment.payload);
                        conn.recv_next = conn.recv_next.wrapping_add(payload_len);
                        if conn.ack_pending == 0 {
                            conn.ack_since = now;
                        }
                        conn.ack_pending += 1;
                        // 第 1 段延迟确认，等待捎带；累计 2 段立即确认。
                        if tuning.delayed_ack && conn.ack_pending < 2 {
                            return;
                        }
                    }
                    // 第 2 段，或乱序 / 重复 / 缓冲已满：立即确认（重复 ACK）。
                    let seq = conn.send_next;
                    let ack = conn.take_ack();
                    push_packet(
                        out,
                        local_ip,
                        key,
                        TcpFlags::empty().with(TcpFlags::ACK),
                        seq,
                        ack,
                    );
                } else if !flags.syn() && seg_seq.wrapping_add(1) == conn.recv_next {
                    // 对端的 keepalive 探测（最后一个字节的序号）：回 ACK 证明本端仍在线。
                    let seq = conn.send_next;
                    let ack = conn.recv_next;
                    push_packet(
                        out,
                        local_ip,
                        key,
                        TcpFlags::empty().with(TcpFlags::ACK),
                        seq,
                        ack,
                    );
                }
            }
            TcpState::FinWait1 => {
                if is_ack && seg_ack == conn.send_next {
                    if is_fin {
                        conn.recv_next = seg_seq.wrapping_add(payload_len).wrapping_add(1);
                        let seq = conn.send_next;
                        let ack = conn.recv_next;
                        enter_closed(conn, now);
                        push_packet(
                            out,
                            local_ip,
                            key,
                            TcpFlags::empty().with(TcpFlags::ACK),
                            seq,
                            ack,
                        );
                    } else {
                        conn.state = TcpState::FinWait2;
                    }
                } else if is_fin {
                    conn.recv_next = seg_seq.wrapping_add(payload_len).wrapping_add(1);
                    let seq = conn.send_next;
                    let ack = conn.recv_next;
                    conn.state = TcpState::Closing;
                    push_packet(
                        out,
                        local_ip,
                        key,
                        TcpFlags::empty().with(TcpFlags::ACK),
                        seq,
                        ack,
                    );
                }
            }
            TcpState::FinWait2 => {
                if is_fin {
                    conn.recv_next = seg_seq.wrapping_add(payload_len).wrapping_add(1);
                    let seq = conn.send_next;
                    let ack = conn.recv_next;
                    enter_closed(conn, now);
                    push_packet(
                        out,
                        local_ip,
                        key,
                        TcpFlags::empty().with(TcpFlags::ACK),
                        seq,
                        ack,
                    );
                }
            }
            TcpState::LastAck => {
                if is_ack && seg_ack == conn.send_next {
                    enter_closed(conn, now);
                } else if is_fin {
                    conn.recv_next = seg_seq.wrapping_add(payload_len).wrapping_add(1);
                    let seq = conn.send_next;
                    let ack = conn.recv_next;
                    conn.state = TcpState::Closing;
                    push_packet(
                        out,
                        local_ip,
                        key,
                        TcpFlags::empty().with(TcpFlags::ACK),
                        seq,
                        ack,
                    );
                }
            }
            TcpState::Closing => {
                if is_ack && seg_ack == conn.send_next {
                    enter_closed(conn, now);
                } else if is_fin {
                    conn.recv_next = seg_seq.wrapping_add(payload_len).wrapping_add(1);
                    let seq = conn.send_next;
                    let ack = conn.recv_next;
                    push_packet(
                        out,
                        local_ip,
                        key,
                        TcpFlags::empty().with(TcpFlags::ACK),
                        seq,
                        ack,
                    );
                }
            }
            TcpState::Closed | TcpState::Listen | TcpState::CloseWait => {}
        }
    }

    fn next_isn(&mut self) -> u32 {
        self.next_isn = self.next_isn.wrapping_add(0x0101_0101);
        self.next_isn
    }
}

/// 控制报文是否到了重传时间；间隔从 1 秒开始，按已重传次数翻倍。
fn control_timeout_due(conn: &ConnectionState, now: Instant) -> bool {
    let interval = RETRANSMIT_TIMEOUT * (1u32 << conn.control_retransmissions.min(6));
    now.saturating_duration_since(conn.control_sent_at) >= interval
}

/// 把连接置为 CLOSED，并记录进入时间供 `reap_closed` 使用。
fn enter_closed(conn: &mut ConnectionState, now: Instant) {
    conn.state = TcpState::Closed;
    conn.closed_at = Some(now);
}

/// 处理一个 ACK：如果它在 (send_una, send_next] 范围内，释放已确认数据。
fn handle_ack(conn: &mut ConnectionState, seg_ack: u32, now: Instant, adaptive_rto: bool) {
    let outstanding = conn.send_next.wrapping_sub(conn.send_una);
    let advanced = seg_ack.wrapping_sub(conn.send_una);

    if advanced > 0 && advanced <= outstanding {
        let advance = advanced as usize;
        if advance <= conn.send_buffer.len() {
            if let Some((end, sent_at)) = conn.rtt_probe {
                if seg_ack.wrapping_sub(end) as i32 >= 0 {
                    // Karn：计时段发出后发生过重传，样本有歧义，丢弃。
                    if adaptive_rto && conn.data_retransmissions == 0 {
                        conn.sample_rtt(now.saturating_duration_since(sent_at));
                    }
                    conn.rtt_probe = None;
                }
            }
            conn.send_buffer.drain(..advance);
            conn.send_una = seg_ack;
            conn.last_ack_at = now;
            conn.retransmit_at = now;
            conn.data_retransmissions = 0;
        }
    }
}

impl ConnectionState {
    fn new(tuple: TcpFourTuple, state: TcpState, isn: u32, recv_next: u32, now: Instant) -> Self {
        Self {
            tuple,
            state,
            send_una: isn.wrapping_add(1),
            send_next: isn.wrapping_add(1),
            send_buffer: Vec::new(),
            recv_next,
            recv_buffer: Vec::new(),
            last_ack_at: now,
            retransmit_at: now,
            send_mss: DEFAULT_PEER_MSS,
            srtt: None,
            rttvar: Duration::ZERO,
            rto: RETRANSMIT_TIMEOUT,
            rtt_probe: None,
            ack_pending: 0,
            ack_since: now,
            control_sent_at: now,
            control_retransmissions: 0,
            data_retransmissions: 0,
            last_activity_at: now,
            keepalive_probes: 0,
            keepalive_sent_at: now,
            closed_at: None,
            queued_for_accept: false,
        }
    }

    /// 取当前确认号并清除待发的延迟 ACK：调用方发出的段会携带这个确认号。
    fn take_ack(&mut self) -> u32 {
        self.ack_pending = 0;
        self.recv_next
    }

    /// RFC 6298 §2：用一个 RTT 样本更新 SRTT、RTTVAR 与 RTO。
    fn sample_rtt(&mut self, sample: Duration) {
        match self.srtt {
            None => {
                self.srtt = Some(sample);
                self.rttvar = sample / 2;
            }
            Some(srtt) => {
                let delta = if srtt > sample { srtt - sample } else { sample - srtt };
                self.rttvar = (self.rttvar * 3 + delta) / 4;
                self.srtt = Some((srtt * 7 + sample) / 8);
            }
        }
        let srtt = self.srtt.unwrap_or(sample);
        self.rto = (srtt + (self.rttvar * 4).max(CLOCK_GRANULARITY)).clamp(RTO_MIN, RTO_MAX);
    }
}

/// 从 SYN 的选项中读取 MSS（kind 2，长度 4），与本端 MSS 取小。
fn negotiated_mss(local_mss: usize, options: &[u8]) -> usize {
    let mut i = 0;
    let mut peer = DEFAULT_PEER_MSS;
    while i < options.len() {
        match options[i] {
            0 => break,
            1 => i += 1,
            kind => {
                let Some(&len) = options.get(i + 1) else { break };
                let len = len as usize;
                if len < 2 || i + len > options.len() {
                    break;
                }
                if kind == 2 && len == 4 {
                    peer = u16::from_be_bytes([options[i + 2], options[i + 3]]) as usize;
                }
                i += len;
            }
        }
    }
    local_mss.min(peer.max(1))
}

/// SYN 或 SYN-ACK，携带 MSS 选项（kind 2，长度 4）。
fn push_syn_packet(
    out: &mut Vec<Vec<u8>>,
    local_ip: Ipv4Addr,
    tuple: &TcpFourTuple,
    syn_ack: bool,
    seq: u32,
    ack: u32,
    mss: usize,
) {
    let mut flags = TcpFlags::empty().with(TcpFlags::SYN);
    if syn_ack {
        flags = flags.with(TcpFlags::ACK);
    }
    let mss = (mss.min(u16::MAX as usize) as u16).to_be_bytes();
    let tcp = TcpSegmentBuilder::new(local_ip, tuple.remote_ip, tuple.local_port, tuple.remote_port)
        .with_sequence_number(seq)
        .with_acknowledgment_number(ack)
        .with_flags(flags)
        .with_options(vec![2, 4, mss[0], mss[1]])
        .build(&[]);
    if let Ok(tcp) = tcp {
        if let Ok(packet) = Ipv4PacketBuilder::new(local_ip, tuple.remote_ip, IpProtocol::Tcp).build(&tcp) {
            out.push(packet);
        }
    }
}

fn push_packet(
    out: &mut Vec<Vec<u8>>,
    local_ip: Ipv4Addr,
    tuple: &TcpFourTuple,
    flags: TcpFlags,
    seq: u32,
    ack: u32,
) {
    if let Ok(packet) = build_packet(local_ip, tuple, flags, seq, ack, &[]) {
        out.push(packet);
    }
}

fn push_data_packet(
    out: &mut Vec<Vec<u8>>,
    local_ip: Ipv4Addr,
    tuple: &TcpFourTuple,
    seq: u32,
    ack: u32,
    payload: &[u8],
) {
    let flags = TcpFlags::empty().with(TcpFlags::ACK);
    if let Ok(packet) = build_packet(local_ip, tuple, flags, seq, ack, payload) {
        out.push(packet);
    }
}

/// keepalive 探测：ACK 段，序号取最后一个已发送字节，不携带数据。
fn push_keepalive_packet(
    out: &mut Vec<Vec<u8>>,
    local_ip: Ipv4Addr,
    tuple: &TcpFourTuple,
    conn: &ConnectionState,
) {
    push_packet(
        out,
        local_ip,
        tuple,
        TcpFlags::empty().with(TcpFlags::ACK),
        conn.send_next.wrapping_sub(1),
        conn.recv_next,
    );
}

fn build_packet(
    local_ip: Ipv4Addr,
    tuple: &TcpFourTuple,
    flags: TcpFlags,
    seq: u32,
    ack: u32,
    payload: &[u8],
) -> Result<Vec<u8>, CoreError> {
    let tcp = TcpSegmentBuilder::new(
        local_ip,
        tuple.remote_ip,
        tuple.local_port,
        tuple.remote_port,
    )
    .with_sequence_number(seq)
    .with_acknowledgment_number(ack)
    .with_flags(flags)
    .build(payload)?;
    let packet = Ipv4PacketBuilder::new(local_ip, tuple.remote_ip, IpProtocol::Tcp).build(&tcp)?;
    Ok(packet)
}
