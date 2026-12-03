//! 设备层错误类型。

use thiserror::Error;

/// 设备层可能产生的错误（平台中立）。
#[derive(Debug, Error)]
pub enum DeviceError {
    /// wintun.dll / Wintun API 返回的错误（DLL 加载、适配器、session、收发等）。
    #[cfg(windows)]
    #[error("Wintun API error: {0}")]
    Wintun(#[from] wintun_bindings::Error),

    /// 设备被主动关闭：阻塞中的接收返回它，接收线程据此退出。
    #[error("device is shutting down")]
    ShuttingDown,

    /// 操作系统设备 I/O 错误（Linux TUN 的 open/read/write/poll/ioctl）。
    #[error("device I/O error: {0}")]
    Io(#[from] std::io::Error),

    /// 调用方传入的配置不合法（名字为空、ring 容量不是 2 的幂等）。
    #[error("invalid device configuration: {0}")]
    InvalidConfig(String),

    /// 不允许发送空包。
    #[error("cannot send an empty IP packet")]
    EmptyPacket,

    /// 包长度超过设备允许的最大 IP 包长度（65535 字节）。
    #[error("packet size {size} exceeds the maximum of {max} bytes")]
    PacketTooLarge { size: usize, max: usize },
}
