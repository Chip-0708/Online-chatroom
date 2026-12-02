//! IPv4 数据报的解析与构造。
//!
//! 解析出的 payload 借用原始字节，避免复制；只做 20 字节头的构造，
//! 不做分片重组。

use std::net::Ipv4Addr;

use thiserror::Error;

use crate::network::checksum::{internet_checksum, verify_internet_checksum};

pub const IPV4_MIN_HEADER_LEN: usize = 20;
pub const IPV4_MAX_HEADER_LEN: usize = 60;
pub const IPV4_MAX_PACKET_LEN: usize = u16::MAX as usize;

/// Flags 字段中的 Don't Fragment 位。
pub const IPV4_FLAG_DF: u16 = 0x4000;
/// Flags 字段中的 More Fragments 位。
pub const IPV4_FLAG_MF: u16 = 0x2000;
/// 13 位分片偏移的掩码（单位是 8 字节）。
pub const IPV4_FRAGMENT_OFFSET_MASK: u16 = 0x1FFF;

/// IPv4 protocol 字段的常用值。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IpProtocol {
    Icmp,
    Tcp,
    Udp,
    /// 其它协议号。
    Other(u8),
}

impl IpProtocol {
    pub fn from_u8(value: u8) -> Self {
        match value {
            1 => Self::Icmp,
            6 => Self::Tcp,
            17 => Self::Udp,
            other => Self::Other(other),
        }
    }

    pub fn as_u8(self) -> u8 {
        match self {
            Self::Icmp => 1,
            Self::Tcp => 6,
            Self::Udp => 17,
            Self::Other(value) => value,
        }
    }
}

/// IPv4 解析/构造错误。
#[derive(Debug, Error, PartialEq, Eq)]
pub enum Ipv4Error {
    #[error("packet too short: {len} bytes (minimum {min})")]
    PacketTooShort { len: usize, min: usize },

    #[error("not an IPv4 packet: version {version}")]
    NotIpv4 { version: u8 },

    #[error("invalid header length: IHL={ihl}, header={header_length} bytes, buffer={buffer_length} bytes")]
    InvalidHeaderLength {
        ihl: u8,
        header_length: usize,
        buffer_length: usize,
    },

    #[error("invalid total length: total={total_length}, header={header_length}, buffer={buffer_length}")]
    InvalidTotalLength {
        total_length: u16,
        header_length: usize,
        buffer_length: usize,
    },

    #[error("invalid IPv4 header checksum")]
    InvalidChecksum,

    #[error("packet too large: {len} bytes (maximum {max})")]
    PacketTooLarge { len: usize, max: usize },

    #[error("invalid header options length: {len} bytes (must be a multiple of 4)")]
    InvalidOptionsLength { len: usize },

    #[error("header too long: {header_length} bytes (maximum {max})")]
    HeaderTooLong { header_length: usize, max: usize },
}

/// 解析后的 IPv4 头。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ipv4Header {
    pub dscp_ecn: u8,
    pub total_length: u16,
    pub identification: u16,
    /// Flags（高 3 位）+ 13 位分片偏移，按原始 16 位保存。
    pub flags_fragment_offset: u16,
    pub ttl: u8,
    pub protocol: IpProtocol,
    pub checksum: u16,
    pub src: Ipv4Addr,
    pub dst: Ipv4Addr,
    /// 选项字节；标准 20 字节头时为空。解析支持选项，构造默认不带选项。
    pub options: Vec<u8>,
}

impl Ipv4Header {
    /// 头长度（字节），包含选项。
    pub fn header_length(&self) -> usize {
        IPV4_MIN_HEADER_LEN + self.options.len()
    }

    /// IHL（32 位字数）。
    pub fn ihl(&self) -> u8 {
        (self.header_length() / 4) as u8
    }

    pub fn dont_fragment(&self) -> bool {
        self.flags_fragment_offset & IPV4_FLAG_DF != 0
    }

    pub fn more_fragments(&self) -> bool {
        self.flags_fragment_offset & IPV4_FLAG_MF != 0
    }

    /// 分片偏移（单位：8 字节）。
    pub fn fragment_offset(&self) -> u16 {
        self.flags_fragment_offset & IPV4_FRAGMENT_OFFSET_MASK
    }

    /// 是否是分片（MF 置位或偏移非 0）。
    pub fn is_fragment(&self) -> bool {
        self.more_fragments() || self.fragment_offset() != 0
    }

    /// 把头部序列化成字节，并重新计算校验和。
    pub fn to_bytes(&self) -> Result<Vec<u8>, Ipv4Error> {
        if self.options.len() % 4 != 0 {
            return Err(Ipv4Error::InvalidOptionsLength {
                len: self.options.len(),
            });
        }
        let header_length = self.header_length();
        if header_length > IPV4_MAX_HEADER_LEN {
            return Err(Ipv4Error::HeaderTooLong {
                header_length,
                max: IPV4_MAX_HEADER_LEN,
            });
        }

        let mut bytes = vec![0u8; header_length];
        bytes[0] = 0x40 | self.ihl(); // version=4, IHL
        bytes[1] = self.dscp_ecn;
        bytes[2..4].copy_from_slice(&self.total_length.to_be_bytes());
        bytes[4..6].copy_from_slice(&self.identification.to_be_bytes());
        bytes[6..8].copy_from_slice(&self.flags_fragment_offset.to_be_bytes());
        bytes[8] = self.ttl;
        bytes[9] = self.protocol.as_u8();
        // bytes[10..12] 校验和先保持 0
        bytes[12..16].copy_from_slice(&self.src.octets());
        bytes[16..20].copy_from_slice(&self.dst.octets());
        bytes[20..].copy_from_slice(&self.options);

        let checksum = internet_checksum(&bytes);
        bytes[10..12].copy_from_slice(&checksum.to_be_bytes());
        Ok(bytes)
    }
}

/// 解析后的 IPv4 包：头部字段 + 借用原始字节中的 payload。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ipv4Packet<'a> {
    pub header: Ipv4Header,
    pub payload: &'a [u8],
}

impl<'a> Ipv4Packet<'a> {
    /// 解析一个 IPv4 包。
    ///
    /// 允许输入缓冲区比 `total_length` 长（多出的字节会被忽略）；
    /// 但头部和 payload 必须完整落在 `total_length` 以内。
    pub fn parse(bytes: &'a [u8]) -> Result<Self, Ipv4Error> {
        if bytes.len() < IPV4_MIN_HEADER_LEN {
            return Err(Ipv4Error::PacketTooShort {
                len: bytes.len(),
                min: IPV4_MIN_HEADER_LEN,
            });
        }

        let version = bytes[0] >> 4;
        if version != 4 {
            return Err(Ipv4Error::NotIpv4 { version });
        }

        let ihl = bytes[0] & 0x0f;
        let header_length = ihl as usize * 4;
        if ihl < 5 || header_length > bytes.len() {
            return Err(Ipv4Error::InvalidHeaderLength {
                ihl,
                header_length,
                buffer_length: bytes.len(),
            });
        }

        let total_length = u16::from_be_bytes([bytes[2], bytes[3]]);
        if (total_length as usize) < header_length || (total_length as usize) > bytes.len() {
            return Err(Ipv4Error::InvalidTotalLength {
                total_length,
                header_length,
                buffer_length: bytes.len(),
            });
        }

        if !verify_internet_checksum(&bytes[..header_length]) {
            return Err(Ipv4Error::InvalidChecksum);
        }

        let header = Ipv4Header {
            dscp_ecn: bytes[1],
            total_length,
            identification: u16::from_be_bytes([bytes[4], bytes[5]]),
            flags_fragment_offset: u16::from_be_bytes([bytes[6], bytes[7]]),
            ttl: bytes[8],
            protocol: IpProtocol::from_u8(bytes[9]),
            checksum: u16::from_be_bytes([bytes[10], bytes[11]]),
            src: Ipv4Addr::from([bytes[12], bytes[13], bytes[14], bytes[15]]),
            dst: Ipv4Addr::from([bytes[16], bytes[17], bytes[18], bytes[19]]),
            options: bytes[20..header_length].to_vec(),
        };
        let payload = &bytes[header_length..total_length as usize];

        Ok(Self { header, payload })
    }

    /// 按 protocol 字段分发 payload。
    pub fn transport_payload(&self) -> TransportPayload<'a> {
        match self.header.protocol {
            IpProtocol::Icmp => TransportPayload::Icmp(self.payload),
            IpProtocol::Tcp => TransportPayload::Tcp(self.payload),
            IpProtocol::Udp => TransportPayload::Udp(self.payload),
            IpProtocol::Other(protocol) => TransportPayload::Other {
                protocol,
                payload: self.payload,
            },
        }
    }
}

/// 按 protocol 分发后的 payload；TCP 解析器从这里接收数据。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportPayload<'a> {
    Icmp(&'a [u8]),
    Tcp(&'a [u8]),
    Udp(&'a [u8]),
    Other { protocol: u8, payload: &'a [u8] },
}

/// 构造不带选项的标准 IPv4 包。
#[derive(Debug, Clone)]
pub struct Ipv4PacketBuilder {
    pub src: Ipv4Addr,
    pub dst: Ipv4Addr,
    pub protocol: IpProtocol,
    pub ttl: u8,
    pub identification: u16,
    pub dont_fragment: bool,
}

impl Ipv4PacketBuilder {
    pub fn new(src: Ipv4Addr, dst: Ipv4Addr, protocol: IpProtocol) -> Self {
        Self {
            src,
            dst,
            protocol,
            ttl: 64,
            identification: 0,
            dont_fragment: true,
        }
    }

    pub fn with_ttl(mut self, ttl: u8) -> Self {
        self.ttl = ttl;
        self
    }

    pub fn with_identification(mut self, identification: u16) -> Self {
        self.identification = identification;
        self
    }

    pub fn with_dont_fragment(mut self, dont_fragment: bool) -> Self {
        self.dont_fragment = dont_fragment;
        self
    }

    /// 构造完整 IPv4 包（20 字节头 + payload）。
    pub fn build(&self, payload: &[u8]) -> Result<Vec<u8>, Ipv4Error> {
        let total_length = IPV4_MIN_HEADER_LEN + payload.len();
        if total_length > IPV4_MAX_PACKET_LEN {
            return Err(Ipv4Error::PacketTooLarge {
                len: total_length,
                max: IPV4_MAX_PACKET_LEN,
            });
        }

        let header = Ipv4Header {
            dscp_ecn: 0,
            total_length: total_length as u16,
            identification: self.identification,
            flags_fragment_offset: if self.dont_fragment { IPV4_FLAG_DF } else { 0 },
            ttl: self.ttl,
            protocol: self.protocol,
            checksum: 0,
            src: self.src,
            dst: self.dst,
            options: Vec::new(),
        };

        let mut bytes = header.to_bytes()?;
        bytes.extend_from_slice(payload);
        Ok(bytes)
    }
}
