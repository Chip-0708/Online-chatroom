//! 设备层：统一的虚拟网卡接口与按平台打开的工厂。
//!
//! 设备只收发完整 IP 包；IPv4 的解析与构造由 `network` 负责。

use std::path::Path;
use std::sync::Arc;

use crate::error::DeviceError;

#[cfg(windows)]
mod wintun;
#[cfg(target_os = "linux")]
mod tun_linux;

/// 一块已经就绪的三层虚拟网卡。
pub trait Device: Send + Sync {
    /// 阻塞读取一个完整 IP 包；设备关闭后返回 `ShuttingDown`。
    fn receive(&self) -> Result<Vec<u8>, DeviceError>;
    fn send(&self, packet: &[u8]) -> Result<(), DeviceError>;
    /// 唤醒阻塞中的 `receive`。
    fn shutdown(&self) -> Result<(), DeviceError>;
    /// 设备实际使用的名字（Linux 上可能比请求的名字短）。
    fn name(&self) -> &str;
}

/// 按平台打开（或创建）虚拟网卡；Linux 上忽略 `dll_path`。
pub fn open(
    dll_path: Option<&Path>,
    config: &DeviceConfig,
) -> Result<Arc<dyn Device>, DeviceError> {
    config.validate()?;

    #[cfg(windows)]
    {
        let dll_path = dll_path.ok_or_else(|| {
            DeviceError::InvalidConfig("--dll is required on Windows".to_string())
        })?;
        Ok(Arc::new(wintun::WintunDevice::open_or_create(dll_path, config)?))
    }

    #[cfg(target_os = "linux")]
    {
        let _ = dll_path;
        Ok(Arc::new(tun_linux::LinuxTun::open(config)?))
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = dll_path;
        Err(DeviceError::InvalidConfig(
            "no device backend for this platform".to_string(),
        ))
    }
}

/// 创建/打开设备所需的配置。
#[derive(Debug, Clone)]
pub struct DeviceConfig {
    /// 请求的设备名字，例如 "RustackA"。
    pub adapter_name: String,
    /// 可选的固定 GUID，让同一角色的 Windows 适配器身份稳定。
    pub guid: Option<u128>,
    /// Windows Wintun session 的 ring buffer 容量（2 的幂）。
    pub ring_capacity: u32,
}

const MIN_RING_CAPACITY: u32 = 128 * 1024;
const MAX_RING_CAPACITY: u32 = 64 * 1024 * 1024;
const DEFAULT_RING_CAPACITY: u32 = 4 * 1024 * 1024;
pub(crate) const MAX_IP_PACKET_SIZE: u32 = 65535;

impl DeviceConfig {
    pub fn new(adapter_name: impl Into<String>) -> Self {
        Self {
            adapter_name: adapter_name.into(),
            guid: None,
            ring_capacity: DEFAULT_RING_CAPACITY,
        }
    }

    pub fn with_guid(mut self, guid: u128) -> Self {
        self.guid = Some(guid);
        self
    }

    pub fn with_ring_capacity(mut self, ring_capacity: u32) -> Self {
        self.ring_capacity = ring_capacity;
        self
    }

    fn validate(&self) -> Result<(), DeviceError> {
        if self.adapter_name.trim().is_empty() {
            return Err(DeviceError::InvalidConfig(
                "adapter_name must not be empty".to_string(),
            ));
        }
        if self.ring_capacity < MIN_RING_CAPACITY || self.ring_capacity > MAX_RING_CAPACITY {
            return Err(DeviceError::InvalidConfig(format!(
                "ring_capacity must be between {MIN_RING_CAPACITY} and {MAX_RING_CAPACITY}, got {}",
                self.ring_capacity
            )));
        }
        if !self.ring_capacity.is_power_of_two() {
            return Err(DeviceError::InvalidConfig(format!(
                "ring_capacity must be a power of two, got {}",
                self.ring_capacity
            )));
        }
        Ok(())
    }
}

pub(crate) fn validate_packet_len(len: usize) -> Result<(), DeviceError> {
    if len == 0 {
        return Err(DeviceError::EmptyPacket);
    }
    if len > MAX_IP_PACKET_SIZE as usize {
        return Err(DeviceError::PacketTooLarge {
            size: len,
            max: MAX_IP_PACKET_SIZE as usize,
        });
    }
    Ok(())
}
