//! Internet checksum（16 位反码求和）。
//!
//! 这个算法同时用于 IPv4 头校验和与 TCP 校验和（TCP 还要加上伪首部）。
//! 算法步骤：
//!
//! 1. 按 16 位大端字分组求和（奇数长度时最后补一个 0 字节）；
//! 2. 把高位的进位折回低 16 位；
//! 3. 对结果取反。
//!
//! 验证一个已经带校验和字段的字节序列时，重新计算应得到 0。

/// 计算 Internet checksum。
pub fn internet_checksum(data: &[u8]) -> u16 {
    let mut sum: u32 = 0;
    let mut index = 0;

    while index + 1 < data.len() {
        sum += u16::from_be_bytes([data[index], data[index + 1]]) as u32;
        index += 2;
    }
    if index < data.len() {
        // 奇数长度：最后一个字节作为高字节，低字节补 0。
        sum += (data[index] as u32) << 8;
    }

    while (sum >> 16) != 0 {
        sum = (sum & 0xffff) + (sum >> 16);
    }

    !(sum as u16)
}

/// 验证一个包含校验和字段的字节序列是否有效。
///
/// 有效时，`internet_checksum` 对整段字节（含校验和字段）重新计算会得到 0。
pub fn verify_internet_checksum(data: &[u8]) -> bool {
    internet_checksum(data) == 0
}
