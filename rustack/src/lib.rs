//! Rustack：一个简化的用户态 TCP/IP 协议栈。
//!
//! `device` 收发完整 IP 包，`network` 处理 IPv4，`transport` 实现 TCP，
//! `socket` 提供 Socket 风格 API。
//!
//! TCP 核心（`transport::TcpCore`）是不依赖线程与设备的纯状态机，因此同一份源码
//! 有两种运行形态：原生平台通过虚拟网卡收发 IP 包（`device` + `TcpStack`）；
//! `wasm32` 上由 `wasm` 模块导出给浏览器或 Node，IP 包经覆盖网络的链路收发。

#[cfg(not(target_arch = "wasm32"))]
pub mod device;
pub mod error;
pub mod network;
pub mod node;
#[cfg(not(target_arch = "wasm32"))]
pub mod socket;
pub mod time;
pub mod transport;
#[cfg(target_arch = "wasm32")]
pub mod wasm;
