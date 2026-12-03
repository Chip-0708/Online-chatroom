//! TCP 报文解析与构造：头部、flags、数据偏移和校验和（含 IPv4 伪首部）。
//!
//! 连接状态机、序号管理和重传由 `connection` / `stack` 负责。

use std::net::Ipv4Addr;

use thiserror::Error;

use crate::network::checksum::internet_checksum;
use crate::network::ipv4::{IpProtocol, Ipv4Packet};

pub const TCP_MIN_HEADER_LEN: usize = 20;
pub const TCP_MAX_HEADER_LEN: usize = 60;
pub const TCP_MAX_SEGMENT_LEN: usize = u16::MAX as usize;
/// IPv4 的 protocol 字段中 TCP 的值。
pub const TCP_PROTOCOL_NUMBER: u8 = 6;

/// TCP flags 的 8 位集合。
///
/// 用 u8 包装而不是 8 个 bool，便于和报文里的一个字节直接对应，
/// 也方便用位运算组合（例如 `TcpFlags::empty().with(TcpFlags::SYN).with(TcpFlags::ACK)`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TcpFlags(u8);

impl TcpFlags {
    pub const FIN: u8 = 0x01;
    pub const SYN: u8 = 0x02;
    pub const RST: u8 = 0x04;
    pub const PSH: u8 = 0x08;
    pub const ACK: u8 = 0x10;
    pub const URG: u8 = 0x20;
    pub const ECE: u8 = 0x40;
    pub const CWR: u8 = 0x80;

    pub fn empty() -> Self {
        Self(0)
    }

    pub fn from_bits(bits: u8) -> Self {
        Self(bits)
    }

    pub fn bits(self) -> u8 {
        self.0
    }

    pub fn contains(self, flag: u8) -> bool {
        self.0 & flag != 0
    }

    pub fn with(self, flag: u8) -> Self {
        Self(self.0 | flag)
    }

    pub fn fin(self) -> bool {
        self.contains(Self::FIN)
    }

    pub fn syn(self) -> bool {
        self.contains(Self::SYN)
    }

    pub fn rst(self) -> bool {
        self.contains(Self::RST)
    }

    pub fn psh(self) -> bool {
        self.contains(Self::PSH)
    }

    pub fn ack(self) -> bool {
        self.contains(Self::ACK)
    }

    pub fn urg(self) -> bool {
        self.contains(Self::URG)
    }

    pub fn ece(self) -> bool {
        self.contains(Self::ECE)
    }

    pub fn cwr(self) -> bool {
        self.contains(Self::CWR)
    }
}

/// TCP 解析/构造错误。
#[derive(Debug, Error, PartialEq, Eq)]
pub enum TcpError {
    #[error("TCP segment too short: {len} bytes (minimum {min})")]
    SegmentTooShort { len: usize, min: usize },

    #[error("invalid data offset: {data_offset} words (header={header_length} bytes, segment={segment_length} bytes)")]
    InvalidDataOffset {
        data_offset: u8,
        header_length: usize,
        segment_length: usize,
    },

    #[error("invalid TCP options length: {len} bytes (must be a multiple of 4)")]
    InvalidOptionsLength { len: usize },

    #[error("TCP header too long: {header_length} bytes (maximum {max})")]
    HeaderTooLong { header_length: usize, max: usize },

    #[error("TCP segment too large: {len} bytes (maximum {max})")]
    SegmentTooLarge { len: usize, max: usize },

    #[error("invalid TCP checksum")]
    InvalidChecksum,

    #[error("IPv4 payload is not TCP: protocol {protocol:?}")]
    NotTcp { protocol: IpProtocol },
}

/// 解析后的 TCP 头。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TcpHeader {
    pub src_port: u16,
    pub dst_port: u16,
    pub sequence_number: u32,
    pub acknowledgment_number: u32,
    pub flags: TcpFlags,
    pub window: u16,
    pub checksum: u16,
    pub urgent_pointer: u16,
    /// TCP 选项字节；标准 20 字节头时为空。
    pub options: Vec<u8>,
}

impl TcpHeader {
    /// 头长度（字节），包含选项。
    pub fn header_length(&self) -> usize {
        TCP_MIN_HEADER_LEN + self.options.len()
    }

    /// 数据偏移（32 位字数，即报文里的 Data Offset 字段）。
    pub fn data_offset(&self) -> u8 {
        (self.header_length() / 4) as u8
    }

    /// 把 TCP 头序列化成字节。
    ///
    /// 注意：这里不计算校验和（校验和需要 IPv4 伪首部，必须知道源/目的 IP）。
    /// 用 `TcpSegmentBuilder` 构造完整段时会自动计算并填入校验和。
    pub fn to_bytes(&self) -> Result<Vec<u8>, TcpError> {
        if self.options.len() % 4 != 0 {
            return Err(TcpError::InvalidOptionsLength {
                len: self.options.len(),
            });
        }
        let header_length = self.header_length();
        if header_length > TCP_MAX_HEADER_LEN {
            return Err(TcpError::HeaderTooLong {
                header_length,
                max: TCP_MAX_HEADER_LEN,
            });
        }

        let mut bytes = vec![0u8; header_length];
        bytes[0..2].copy_from_slice(&self.src_port.to_be_bytes());
        bytes[2..4].copy_from_slice(&self.dst_port.to_be_bytes());
        bytes[4..8].copy_from_slice(&self.sequence_number.to_be_bytes());
        bytes[8..12].copy_from_slice(&self.acknowledgment_number.to_be_bytes());

        // 高 4 位是 Data Offset，低 4 位保留（置 0）。
        bytes[12] = (self.data_offset() << 4) & 0xf0;
        bytes[13] = self.flags.bits();
        bytes[14..16].copy_from_slice(&self.window.to_be_bytes());
        bytes[16..18].copy_from_slice(&self.checksum.to_be_bytes());
        bytes[18..20].copy_from_slice(&self.urgent_pointer.to_be_bytes());
        bytes[20..].copy_from_slice(&self.options);

        Ok(bytes)
    }
}

/// 解析后的 TCP 段：头部字段 + 借用原始字节中的 payload。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TcpSegment<'a> {
    pub header: TcpHeader,
    pub payload: &'a [u8],
}

impl<'a> TcpSegment<'a> {
    /// 解析一个 TCP 段。
    ///
    /// `segment` 应该是 IPv4 payload 的完整字节；`src_ip`/`dst_ip` 用于
    /// 构造 TCP 校验和的 IPv4 伪首部。
    pub fn parse(segment: &'a [u8], src_ip: Ipv4Addr, dst_ip: Ipv4Addr) -> Result<Self, TcpError> {
        if segment.len() < TCP_MIN_HEADER_LEN {
            return Err(TcpError::SegmentTooShort {
                len: segment.len(),
                min: TCP_MIN_HEADER_LEN,
            });
        }
        if segment.len() > TCP_MAX_SEGMENT_LEN {
            return Err(TcpError::SegmentTooLarge {
                len: segment.len(),
                max: TCP_MAX_SEGMENT_LEN,
            });
        }

        let data_offset = segment[12] >> 4;
        let header_length = data_offset as usize * 4;
        if data_offset < 5 || header_length > segment.len() {
            return Err(TcpError::InvalidDataOffset {
                data_offset,
                header_length,
                segment_length: segment.len(),
            });
        }

        if !verify_tcp_checksum_ipv4(src_ip, dst_ip, segment) {
            return Err(TcpError::InvalidChecksum);
        }

        let header = TcpHeader {
            src_port: u16::from_be_bytes([segment[0], segment[1]]),
            dst_port: u16::from_be_bytes([segment[2], segment[3]]),
            sequence_number: u32::from_be_bytes([segment[4], segment[5], segment[6], segment[7]]),
            acknowledgment_number: u32::from_be_bytes([
                segment[8],
                segment[9],
                segment[10],
                segment[11],
            ]),
            flags: TcpFlags::from_bits(segment[13]),
            window: u16::from_be_bytes([segment[14], segment[15]]),
            checksum: u16::from_be_bytes([segment[16], segment[17]]),
            urgent_pointer: u16::from_be_bytes([segment[18], segment[19]]),
            options: segment[20..header_length].to_vec(),
        };
        let payload = &segment[header_length..];

        Ok(Self { header, payload })
    }

    /// 从 IPv4 包中解析 TCP 段（要求 protocol=TCP）。
    pub fn parse_ipv4(packet: &Ipv4Packet<'a>) -> Result<Self, TcpError> {
        match packet.header.protocol {
            IpProtocol::Tcp => Self::parse(packet.payload, packet.header.src, packet.header.dst),
            protocol => Err(TcpError::NotTcp { protocol }),
        }
    }
}

/// 计算 TCP 校验和（包含 IPv4 伪首部）。
///
/// `segment` 应该是完整的 TCP 段（头 + payload）。构造新段时先把校验和
/// 字段置 0 再调用；验证已有段时用 `verify_tcp_checksum_ipv4`。
///
/// 调用方必须保证 `segment.len() <= 65535`（伪首部的 TCP 长度是 u16）。
pub fn tcp_checksum_ipv4(src_ip: Ipv4Addr, dst_ip: Ipv4Addr, segment: &[u8]) -> u16 {
    debug_assert!(segment.len() <= TCP_MAX_SEGMENT_LEN);

    // 伪首部：源 IP(4) + 目的 IP(4) + 0(1) + protocol(1) + TCP 长度(2)
    let mut data = Vec::with_capacity(12 + segment.len());
    data.extend_from_slice(&src_ip.octets());
    data.extend_from_slice(&dst_ip.octets());
    data.push(0);
    data.push(TCP_PROTOCOL_NUMBER);
    data.extend_from_slice(&(segment.len() as u16).to_be_bytes());
    data.extend_from_slice(segment);

    internet_checksum(&data)
}

/// 验证 TCP 校验和（包含 IPv4 伪首部）。
pub fn verify_tcp_checksum_ipv4(src_ip: Ipv4Addr, dst_ip: Ipv4Addr, segment: &[u8]) -> bool {
    if segment.len() > TCP_MAX_SEGMENT_LEN {
        return false;
    }
    tcp_checksum_ipv4(src_ip, dst_ip, segment) == 0
}

/// 构造 TCP 段（头部 + payload）并计算校验和。
#[derive(Debug, Clone)]
pub struct TcpSegmentBuilder {
    pub src_ip: Ipv4Addr,
    pub dst_ip: Ipv4Addr,
    pub src_port: u16,
    pub dst_port: u16,
    pub sequence_number: u32,
    pub acknowledgment_number: u32,
    pub flags: TcpFlags,
    pub window: u16,
    pub urgent_pointer: u16,
    pub options: Vec<u8>,
}

impl TcpSegmentBuilder {
    pub fn new(src_ip: Ipv4Addr, dst_ip: Ipv4Addr, src_port: u16, dst_port: u16) -> Self {
        Self {
            src_ip,
            dst_ip,
            src_port,
            dst_port,
            sequence_number: 0,
            acknowledgment_number: 0,
            flags: TcpFlags::empty(),
            window: 65535,
            urgent_pointer: 0,
            options: Vec::new(),
        }
    }

    pub fn with_sequence_number(mut self, value: u32) -> Self {
        self.sequence_number = value;
        self
    }

    pub fn with_acknowledgment_number(mut self, value: u32) -> Self {
        self.acknowledgment_number = value;
        self
    }

    pub fn with_flags(mut self, value: TcpFlags) -> Self {
        self.flags = value;
        self
    }

    pub fn with_window(mut self, value: u16) -> Self {
        self.window = value;
        self
    }

    pub fn with_urgent_pointer(mut self, value: u16) -> Self {
        self.urgent_pointer = value;
        self
    }

    pub fn with_options(mut self, value: Vec<u8>) -> Self {
        self.options = value;
        self
    }

    /// 构造完整的 TCP 段并填入校验和。
    pub fn build(&self, payload: &[u8]) -> Result<Vec<u8>, TcpError> {
        let header = TcpHeader {
            src_port: self.src_port,
            dst_port: self.dst_port,
            sequence_number: self.sequence_number,
            acknowledgment_number: self.acknowledgment_number,
            flags: self.flags,
            window: self.window,
            checksum: 0,
            urgent_pointer: self.urgent_pointer,
            options: self.options.clone(),
        };

        let mut segment = header.to_bytes()?;
        let total_length = segment.len() + payload.len();
        if total_length > TCP_MAX_SEGMENT_LEN {
            return Err(TcpError::SegmentTooLarge {
                len: total_length,
                max: TCP_MAX_SEGMENT_LEN,
            });
        }
        segment.extend_from_slice(payload);

        let checksum = tcp_checksum_ipv4(self.src_ip, self.dst_ip, &segment);
        segment[16..18].copy_from_slice(&checksum.to_be_bytes());
        Ok(segment)
    }
}
