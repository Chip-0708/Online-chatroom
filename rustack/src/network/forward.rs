//! IPv4 转发：覆盖网络中继对每个包执行的检查与改写。
//!
//! 中继是三层设备，只读写 IPv4 首部，不解析 TCP。对从链路 ℓ 收到的包 p：
//!
//! ```text
//! accept(p, ℓ) ⇔ valid(p) ∧ p.src = lease(ℓ) ∧ p.ttl > 1
//! forward(p)   = route[p.dst]，转发前 ttl ← ttl − 1
//! HC′ = ~(~HC + ~m + m′)            首部校验和增量更新（RFC 1624 式 3）
//! ```
//!
//! `p.src = lease(ℓ)` 即入站源地址校验：节点只能用中继分配给它的地址发包，
//! 与 WireGuard 的 cryptokey routing（AllowedIPs）和 RFC 2827 入口过滤同理。

use std::net::Ipv4Addr;

use thiserror::Error;

use crate::network::checksum::verify_internet_checksum;
use crate::network::ipv4::IPV4_MIN_HEADER_LEN;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ForwardError {
    #[error("malformed IPv4 header")]
    Malformed,
    #[error("IPv4 header checksum mismatch")]
    BadChecksum,
    #[error("source {src} does not match the link lease {lease}")]
    Spoofed { src: Ipv4Addr, lease: Ipv4Addr },
    #[error("TTL expired")]
    TtlExpired,
}

/// 16 位反码加法（进位回卷）。
fn ones_add(a: u16, b: u16) -> u16 {
    let sum = a as u32 + b as u32;
    ((sum & 0xffff) + (sum >> 16)) as u16
}

/// 检查从租约为 `lease` 的链路收到的包，TTL 减 1 并更新校验和，返回目的地址。
pub fn forward(packet: &mut [u8], lease: Ipv4Addr) -> Result<Ipv4Addr, ForwardError> {
    if packet.len() < IPV4_MIN_HEADER_LEN || packet[0] >> 4 != 4 {
        return Err(ForwardError::Malformed);
    }
    let header_len = ((packet[0] & 0x0f) as usize) * 4;
    let total_len = u16::from_be_bytes([packet[2], packet[3]]) as usize;
    if header_len < IPV4_MIN_HEADER_LEN || header_len > total_len || total_len != packet.len() {
        return Err(ForwardError::Malformed);
    }
    if !verify_internet_checksum(&packet[..header_len]) {
        return Err(ForwardError::BadChecksum);
    }
    let src = Ipv4Addr::new(packet[12], packet[13], packet[14], packet[15]);
    if src != lease {
        return Err(ForwardError::Spoofed { src, lease });
    }
    if packet[8] <= 1 {
        return Err(ForwardError::TtlExpired);
    }

    let checksum = u16::from_be_bytes([packet[10], packet[11]]);
    let old_word = u16::from_be_bytes([packet[8], packet[9]]);
    packet[8] -= 1;
    let new_word = u16::from_be_bytes([packet[8], packet[9]]);
    let updated = !ones_add(ones_add(!checksum, !old_word), new_word);
    packet[10..12].copy_from_slice(&updated.to_be_bytes());

    Ok(Ipv4Addr::new(packet[16], packet[17], packet[18], packet[19]))
}
