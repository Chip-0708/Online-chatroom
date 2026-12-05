//! ICMP 目的不可达（RFC 792，type 3）：中继通知发送方“目的节点已离开覆盖网络”。
//!
//! ```text
//! ICMP = type 3 | code 1 | checksum | unused(4) | 原始 IPv4 首部 + 原始数据前 8 字节
//! ```
//!
//! 原始数据前 8 字节包含 TCP 源端口、目的端口和序号，接收方据此定位连接。
//! 覆盖网络里租约由中继统一分配，“目的不可达”意味着对端租约已经撤销、地址不会
//! 回到这条连接，因此节点把它作为硬错误立即关闭连接（RFC 1122 §4.2.3.9 默认按
//! 软错误处理，这里依据租约语义收紧）。节点只接受网关地址发出的 ICMP；入站源地址
//! 校验保证其他节点无法冒用网关地址。

use std::net::Ipv4Addr;

use crate::network::checksum::{internet_checksum, verify_internet_checksum};
use crate::network::ipv4::{IpProtocol, Ipv4Packet, Ipv4PacketBuilder, IPV4_MIN_HEADER_LEN};

pub const ICMP_DEST_UNREACHABLE: u8 = 3;
pub const ICMP_HOST_UNREACHABLE: u8 = 1;
/// 引用的原始数据长度：IPv4 首部之后的 8 字节。
const QUOTED_DATA: usize = 8;

/// 被引用的原始包所属的 TCP 流（从原发送方的视角）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotedFlow {
    pub src: Ipv4Addr,
    pub dst: Ipv4Addr,
    pub src_port: u16,
    pub dst_port: u16,
}

/// 原始包中需要引用的长度：IPv4 首部 + 8 字节；包不完整时返回 None。
pub fn quote_len(packet: &[u8]) -> Option<usize> {
    let ihl = (*packet.first()? & 0x0f) as usize * 4;
    (ihl >= IPV4_MIN_HEADER_LEN && packet.len() >= ihl + QUOTED_DATA).then_some(ihl + QUOTED_DATA)
}

/// 由网关 `gateway` 生成主机不可达报文，发给原始包的源地址。
pub fn host_unreachable(gateway: Ipv4Addr, original: &[u8]) -> Option<Vec<u8>> {
    let len = quote_len(original)?;
    let src = Ipv4Addr::new(original[12], original[13], original[14], original[15]);
    let mut icmp = Vec::with_capacity(8 + len);
    icmp.extend_from_slice(&[ICMP_DEST_UNREACHABLE, ICMP_HOST_UNREACHABLE, 0, 0, 0, 0, 0, 0]);
    icmp.extend_from_slice(&original[..len]);
    let checksum = internet_checksum(&icmp).to_be_bytes();
    icmp[2..4].copy_from_slice(&checksum);
    Ipv4PacketBuilder::new(gateway, src, IpProtocol::Icmp).build(&icmp).ok()
}

/// 解析发给本节点的主机不可达报文：校验来源是网关、ICMP 校验和正确、被引用的是 TCP 包。
pub fn parse_unreachable(packet: &Ipv4Packet<'_>, gateway: Ipv4Addr) -> Option<QuotedFlow> {
    if packet.header.protocol != IpProtocol::Icmp || packet.header.src != gateway {
        return None;
    }
    let icmp = packet.payload;
    if icmp.len() < 8 + IPV4_MIN_HEADER_LEN + QUOTED_DATA
        || icmp[0] != ICMP_DEST_UNREACHABLE
        || !verify_internet_checksum(icmp)
    {
        return None;
    }
    let inner = &icmp[8..];
    let ihl = (inner[0] & 0x0f) as usize * 4;
    if inner[0] >> 4 != 4 || ihl < IPV4_MIN_HEADER_LEN || inner.len() < ihl + QUOTED_DATA || inner[9] != 6 {
        return None;
    }
    let transport = &inner[ihl..];
    Some(QuotedFlow {
        src: Ipv4Addr::new(inner[12], inner[13], inner[14], inner[15]),
        dst: Ipv4Addr::new(inner[16], inner[17], inner[18], inner[19]),
        src_port: u16::from_be_bytes([transport[0], transport[1]]),
        dst_port: u16::from_be_bytes([transport[2], transport[3]]),
    })
}
