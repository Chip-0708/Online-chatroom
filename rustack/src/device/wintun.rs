//! Wintun 设备：把 wintun.dll 的三层网卡封装成 `Device`。
//!
//! 收包时复制成 `Vec<u8>`（驱动缓冲区在 Packet drop 时回收）；发包时先申请
//! Wintun 发送缓冲区再发出。

use std::path::Path;
use std::sync::Arc;

use wintun_bindings::{Adapter, Session, Wintun};

use crate::device::{validate_packet_len, Device, DeviceConfig};
use crate::error::DeviceError;

pub(super) struct WintunDevice {
    session: Arc<Session>,
    name: String,
}

impl WintunDevice {
    /// 优先创建；同名适配器已存在时改为打开它。
    pub(super) fn open_or_create(
        dll_path: impl AsRef<Path>,
        config: &DeviceConfig,
    ) -> Result<Self, DeviceError> {
        let wintun = load_library(dll_path.as_ref())?;
        let adapter =
            match Adapter::create(&wintun, &config.adapter_name, "Rustack", config.guid) {
                Ok(adapter) => adapter,
                Err(create_error) => match Adapter::open(&wintun, &config.adapter_name) {
                    Ok(adapter) => adapter,
                    // create 的错误通常更能说明问题（权限、名字冲突等）。
                    Err(_) => return Err(DeviceError::Wintun(create_error)),
                },
            };

        let session = adapter
            .start_session(config.ring_capacity)
            .map_err(map_wintun_error)?;
        Ok(Self {
            session,
            name: config.adapter_name.clone(),
        })
    }
}

impl Device for WintunDevice {
    fn receive(&self) -> Result<Vec<u8>, DeviceError> {
        let packet = self.session.receive_blocking().map_err(map_wintun_error)?;
        Ok(packet.bytes().to_vec())
    }

    fn send(&self, packet: &[u8]) -> Result<(), DeviceError> {
        validate_packet_len(packet.len())?;
        let mut wintun_packet = self
            .session
            .allocate_send_packet(packet.len() as u16)
            .map_err(map_wintun_error)?;
        wintun_packet.bytes_mut().copy_from_slice(packet);
        self.session.send_packet(wintun_packet);
        Ok(())
    }

    fn shutdown(&self) -> Result<(), DeviceError> {
        self.session.shutdown().map_err(map_wintun_error)
    }

    fn name(&self) -> &str {
        &self.name
    }
}

/// Wintun 的 `ShuttingDown` 映射成平台中立的错误，供接收线程判断退出。
fn map_wintun_error(error: wintun_bindings::Error) -> DeviceError {
    match error {
        wintun_bindings::Error::ShuttingDown => DeviceError::ShuttingDown,
        other => DeviceError::Wintun(other),
    }
}

fn load_library(dll_path: &Path) -> Result<Wintun, DeviceError> {
    // SAFETY: 调用方负责传入可信的 wintun.dll（项目内为官方 0.14.1）。
    let wintun = unsafe { wintun_bindings::load_from_path(dll_path) }?;
    Ok(wintun)
}
