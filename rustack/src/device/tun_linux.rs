//! Linux TUN 设备：`/dev/net/tun` + `TUNSETIFF`，读写裸 IP 包。
//!
//! `IFF_NO_PI` 保证 read/write 不携带 4 字节前缀；接口名最多 15 字符；
//! 接收用 `poll` 同时监听 TUN 与 eventfd，`shutdown` 通过 eventfd 唤醒阻塞读。
//! 非持久接口随 fd 关闭一起消失。

use std::fs::OpenOptions;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::OpenOptionsExt;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::device::{validate_packet_len, Device, DeviceConfig};
use crate::error::DeviceError;

const TUN_PATH: &str = "/dev/net/tun";

pub(super) struct LinuxTun {
    tun: OwnedFd,
    wake: OwnedFd,
    name: String,
    shutting_down: AtomicBool,
}

impl LinuxTun {
    pub(super) fn open(config: &DeviceConfig) -> Result<Self, DeviceError> {
        let name = shorten_name(&config.adapter_name);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_CLOEXEC | libc::O_NONBLOCK)
            .open(TUN_PATH)
            .map_err(|error| {
                DeviceError::Io(io::Error::new(
                    error.kind(),
                    format!("打开 {TUN_PATH} 失败：{error}（需要 root 或 CAP_NET_ADMIN）"),
                ))
            })?;
        let tun: OwnedFd = file.into();
        configure_interface(tun.as_raw_fd(), &name)?;

        let wake_fd = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
        if wake_fd < 0 {
            return Err(io::Error::last_os_error().into());
        }
        // SAFETY: eventfd 返回一个由本进程独占的新 fd。
        let wake = unsafe { OwnedFd::from_raw_fd(wake_fd) };

        Ok(Self {
            tun,
            wake,
            name,
            shutting_down: AtomicBool::new(false),
        })
    }

    /// 等待 TUN 可读；被 `shutdown` 唤醒时返回错误。
    fn wait_readable(&self) -> Result<(), DeviceError> {
        let mut fds = [
            libc::pollfd {
                fd: self.tun.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: self.wake.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        poll_or_retry(&mut fds)?;
        if fds[1].revents != 0 {
            self.drain_wake();
            return Err(DeviceError::ShuttingDown);
        }
        if fds[0].revents & libc::POLLIN != 0 {
            return Ok(());
        }
        Err(DeviceError::Io(io::Error::other(
            "TUN 接口报告了错误（POLLERR/POLLHUP）",
        )))
    }

    fn read_packet(&self) -> Result<Option<Vec<u8>>, DeviceError> {
        let mut buffer = vec![0u8; crate::device::MAX_IP_PACKET_SIZE as usize];
        let read = unsafe {
            libc::read(
                self.tun.as_raw_fd(),
                buffer.as_mut_ptr() as *mut libc::c_void,
                buffer.len(),
            )
        };
        if read < 0 {
            let error = io::Error::last_os_error();
            return match error.kind() {
                io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted => Ok(None),
                _ => Err(error.into()),
            };
        }
        if read == 0 {
            return Ok(None);
        }
        buffer.truncate(read as usize);
        Ok(Some(buffer))
    }

    fn drain_wake(&self) {
        let mut value: u64 = 0;
        unsafe {
            libc::read(
                self.wake.as_raw_fd(),
                &mut value as *mut u64 as *mut libc::c_void,
                std::mem::size_of::<u64>(),
            );
        }
    }

    fn wait_writable(&self) -> Result<(), DeviceError> {
        let mut fds = [libc::pollfd {
            fd: self.tun.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        }];
        poll_or_retry(&mut fds)?;
        Ok(())
    }
}

impl Device for LinuxTun {
    fn receive(&self) -> Result<Vec<u8>, DeviceError> {
        loop {
            if self.shutting_down.load(Ordering::SeqCst) {
                return Err(DeviceError::ShuttingDown);
            }
            self.wait_readable()?;
            if let Some(packet) = self.read_packet()? {
                return Ok(packet);
            }
        }
    }

    fn send(&self, packet: &[u8]) -> Result<(), DeviceError> {
        validate_packet_len(packet.len())?;

        let mut remaining = packet;
        while !remaining.is_empty() {
            let written = unsafe {
                libc::write(
                    self.tun.as_raw_fd(),
                    remaining.as_ptr() as *const libc::c_void,
                    remaining.len(),
                )
            };
            if written < 0 {
                let error = io::Error::last_os_error();
                match error.kind() {
                    io::ErrorKind::Interrupted => continue,
                    io::ErrorKind::WouldBlock => {
                        self.wait_writable()?;
                        continue;
                    }
                    _ => return Err(error.into()),
                }
            }
            if written == 0 {
                return Err(DeviceError::Io(io::Error::other("TUN 写入返回 0")));
            }
            remaining = &remaining[written as usize..];
        }
        Ok(())
    }

    fn shutdown(&self) -> Result<(), DeviceError> {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let value: u64 = 1;
        let written = unsafe {
            libc::write(
                self.wake.as_raw_fd(),
                &value as *const u64 as *const libc::c_void,
                std::mem::size_of::<u64>(),
            )
        };
        if written < 0 {
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::WouldBlock
                && error.kind() != io::ErrorKind::Interrupted
            {
                return Err(error.into());
            }
        }
        Ok(())
    }

    fn name(&self) -> &str {
        &self.name
    }
}

/// `ioctl(TUNSETIFF)`：把 fd 绑定成指定名字的三层 TUN，裸 IP 包模式。
fn configure_interface(fd: RawFd, name: &str) -> Result<(), DeviceError> {
    let bytes = name.as_bytes();
    if bytes.len() >= libc::IFNAMSIZ {
        return Err(DeviceError::InvalidConfig(format!(
            "Linux 接口名 {name} 超过 {} 个字符",
            libc::IFNAMSIZ - 1
        )));
    }

    // SAFETY: ifreq 全零是合法初始状态；随后写入名字和 flags。
    let mut request: libc::ifreq = unsafe { std::mem::zeroed() };
    for (slot, byte) in request.ifr_name.iter_mut().zip(bytes) {
        *slot = *byte as libc::c_char;
    }
    request.ifr_ifru.ifru_flags = (libc::IFF_TUN | libc::IFF_NO_PI) as libc::c_short;

    if unsafe { libc::ioctl(fd, libc::TUNSETIFF, &mut request) } < 0 {
        let error = io::Error::last_os_error();
        return Err(DeviceError::Io(io::Error::new(
            error.kind(),
            format!("TUNSETIFF {name} 失败：{error}"),
        )));
    }
    Ok(())
}

/// `poll` 的 EINTR 重试包装（阻塞等待）。
fn poll_or_retry(fds: &mut [libc::pollfd]) -> Result<libc::c_int, DeviceError> {
    loop {
        let ready = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
        if ready >= 0 {
            return Ok(ready);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error.into());
        }
    }
}

/// 把请求名缩到 15 字符以内：`RustackA-<pid>-<seq>` → `rs<pid>-<seq>`，
/// 无法解析的名字用 FNV-1a 哈希兜底。
fn shorten_name(requested: &str) -> String {
    let valid = requested.len() < libc::IFNAMSIZ
        && !requested.is_empty()
        && !requested.contains(['/', ' ', '\t', '\n', ':'])
        && requested != "."
        && requested != "..";
    if valid {
        return requested.to_string();
    }

    let parts: Vec<&str> = requested.rsplitn(3, '-').collect();
    if parts.len() == 3
        && !parts[0].is_empty()
        && parts[0].bytes().all(|byte| byte.is_ascii_digit())
        && !parts[1].is_empty()
        && parts[1].bytes().all(|byte| byte.is_ascii_digit())
    {
        let candidate = format!("rs{}-{}", parts[1], parts[0]);
        if candidate.len() < libc::IFNAMSIZ {
            return candidate;
        }
    }

    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in requested.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("rs{:012x}", hash & 0xffff_ffff_ffff)
}
