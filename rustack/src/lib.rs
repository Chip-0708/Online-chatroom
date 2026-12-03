//! Rustack：一个简化的用户态 TCP/IP 协议栈。
//!
//! `device` 收发完整 IP 包，`network` 处理 IPv4，`transport` 实现 TCP，
//! `socket` 提供 Socket 风格 API。

pub mod device;
pub mod error;
pub mod network;
pub mod socket;
pub mod transport;
