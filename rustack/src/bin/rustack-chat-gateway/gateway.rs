//! 聊天网关的网络自配置：占位 IP、接口转发与虚拟 IP 的 /32 路由。
//!
//! Windows 使用 `netsh` / `fltmc`，Linux 使用 `ip` / `sysctl` / `geteuid`。
//! 退出时删除路由，并恢复本次改动过的 `ip_forward`。

use std::fmt;
use std::net::Ipv4Addr;
use std::process::Command;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use std::process::Stdio;
use std::thread;
use std::time::{Duration, Instant};

/// 让 netsh / fltmc 这类控制台程序不弹出窗口。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 网关进程报告给 Node 的错误：`code` 是稳定标识，`message` 面向人。
#[derive(Debug)]
pub struct GatewayError {
    pub code: &'static str,
    pub message: String,
}

impl GatewayError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for GatewayError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{} {}", self.code, self.message)
    }
}

#[cfg(windows)]
const ELEVATION_HINT: &str = "创建 Wintun 适配器需要管理员权限，请从管理员终端启动聊天程序";
#[cfg(unix)]
const ELEVATION_HINT: &str = "创建 TUN 接口需要 root 权限，请用 sudo 或以 root 身份启动聊天程序";

fn is_elevated() -> bool {
    #[cfg(windows)]
    {
        let mut command = Command::new("fltmc");
        command.stdout(Stdio::null()).stderr(Stdio::null());
        command
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    #[cfg(unix)]
    {
        // SAFETY: geteuid 没有前置条件，也不会失败。
        unsafe { libc::geteuid() == 0 }
    }
}

/// 创建设备之前先检查权限，把权限问题报成稳定的 `ACCESS_DENIED`。
pub fn ensure_elevated() -> Result<(), GatewayError> {
    if is_elevated() {
        Ok(())
    } else {
        Err(GatewayError::new("ACCESS_DENIED", ELEVATION_HINT))
    }
}

/// 一个接口的网络配置；Drop 时删除自己添加的路由并恢复转发开关。
pub struct NetConfig {
    #[cfg(windows)]
    adapter: String,
    route: Option<Ipv4Addr>,
    #[cfg(unix)]
    saved_ip_forward: Option<String>,
}

impl NetConfig {
    /// 在虚拟网卡创建之后调用；`adapter` 必须是设备实际使用的名字。
    pub fn configure(
        adapter: &str,
        placeholder: Ipv4Addr,
        virtual_ip: Ipv4Addr,
    ) -> Result<Self, String> {
        #[cfg(windows)]
        {
            configure_windows(adapter, placeholder, virtual_ip)
        }

        #[cfg(unix)]
        {
            configure_linux(adapter, placeholder, virtual_ip)
        }
    }

    /// 删除本网关添加的路由并恢复开关；可以重复调用。
    pub fn cleanup(&mut self) {
        #[cfg(windows)]
        {
            if let Some(route) = self.route.take() {
                let prefix = format!("prefix={route}/32");
                let interface = format!("interface={}", self.adapter);
                let _ = run(
                    "netsh",
                    &[
                        "interface",
                        "ipv4",
                        "delete",
                        "route",
                        &prefix,
                        &interface,
                        "store=active",
                    ],
                );
            }
        }

        #[cfg(unix)]
        {
            if let Some(route) = self.route.take() {
                let _ = run("ip", &["route", "del", &format!("{route}/32")]);
            }
            if let Some(original) = self.saved_ip_forward.take() {
                // 只在本次确实把 0 改成 1 时恢复原值。
                let _ = run("sysctl", &["-w", &format!("net.ipv4.ip_forward={original}")]);
            }
        }
    }
}

impl Drop for NetConfig {
    fn drop(&mut self) {
        self.cleanup();
    }
}

#[cfg(windows)]
fn configure_windows(
    adapter: &str,
    placeholder: Ipv4Addr,
    virtual_ip: Ipv4Addr,
) -> Result<NetConfig, String> {
    set_address_when_ready(adapter, placeholder)?;

    run(
        "netsh",
        &["interface", "ipv4", "set", "interface", adapter, "forwarding=enabled"],
    )
    .map_err(|error| format!("开启接口转发失败：{error}"))?;

    add_route_windows(adapter, virtual_ip).map_err(|error| format!("添加路由失败：{error}"))?;

    // MTU 只影响 Windows 侧的转发，设置失败不影响功能。
    let _ = run(
        "netsh",
        &[
            "interface",
            "ipv4",
            "set",
            "subinterface",
            adapter,
            "mtu=1500",
            "store=active",
        ],
    );

    Ok(NetConfig {
        adapter: adapter.to_string(),
        route: Some(virtual_ip),
    })
}

/// 重试设置占位 IP，等待新适配器出现在 IP 接口列表里。
#[cfg(windows)]
fn set_address_when_ready(adapter: &str, placeholder: Ipv4Addr) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    let name = format!("name={adapter}");
    let address = format!("address={placeholder}");
    loop {
        let failure = match run(
            "netsh",
            &[
                "interface",
                "ipv4",
                "set",
                "address",
                &name,
                "source=static",
                &address,
                "mask=255.255.255.252",
            ],
        ) {
            Ok(()) => return Ok(()),
            Err(error) => error,
        };

        if Instant::now() >= deadline {
            return Err(format!(
                "15 秒内未能配置适配器 {adapter} 的占位 IP：{failure}"
            ));
        }
        thread::sleep(Duration::from_millis(300));
    }
}

/// 添加 `virtual_ip/32` 路由：先删旧路由（忽略失败），再添加。
#[cfg(windows)]
fn add_route_windows(adapter: &str, virtual_ip: Ipv4Addr) -> Result<(), String> {
    let prefix = format!("prefix={virtual_ip}/32");
    let interface = format!("interface={adapter}");

    let _ = run(
        "netsh",
        &[
            "interface",
            "ipv4",
            "delete",
            "route",
            &prefix,
            "store=active",
        ],
    );

    let added = run(
        "netsh",
        &[
            "interface",
            "ipv4",
            "add",
            "route",
            &prefix,
            &interface,
            "nexthop=0.0.0.0",
            "store=active",
        ],
    );
    if added.is_ok() {
        return Ok(());
    }

    // 同前缀同接口的路由已存在时 add 会失败，改用 set 覆盖。
    run(
        "netsh",
        &[
            "interface",
            "ipv4",
            "set",
            "route",
            &prefix,
            &interface,
            "nexthop=0.0.0.0",
            "store=active",
        ],
    )
}

#[cfg(unix)]
fn configure_linux(
    adapter: &str,
    placeholder: Ipv4Addr,
    virtual_ip: Ipv4Addr,
) -> Result<NetConfig, String> {
    wait_link_up(adapter)?;

    run(
        "ip",
        &["addr", "replace", &format!("{placeholder}/30"), "dev", adapter],
    )
    .map_err(|error| format!("设置占位 IP 失败：{error}"))?;

    let original_forward = sysctl_get("net.ipv4.ip_forward");
    let mut saved_ip_forward = None;
    if original_forward.as_deref() != Some("1") {
        run("sysctl", &["-w", "net.ipv4.ip_forward=1"])
            .map_err(|error| format!("开启 ip_forward 失败：{error}"))?;
        // 读不到原值就不恢复，避免把未知状态改成 0。
        saved_ip_forward = original_forward;
    }

    run(
        "sysctl",
        &["-w", &format!("net.ipv4.conf.{adapter}.forwarding=1")],
    )
    .map_err(|error| format!("开启接口转发失败：{error}"))?;

    // 两个 TUN 之间的转发可能被反向路径过滤误伤；best-effort 关闭。
    let _ = run(
        "sysctl",
        &["-w", &format!("net.ipv4.conf.{adapter}.rp_filter=0")],
    );

    let prefix = format!("{virtual_ip}/32");
    let _ = run("ip", &["route", "del", &prefix]);
    run("ip", &["route", "add", &prefix, "dev", adapter])
        .map_err(|error| format!("添加路由失败：{error}"))?;

    let _ = run("ip", &["link", "set", "dev", adapter, "mtu", "1500"]);

    Ok(NetConfig {
        route: Some(virtual_ip),
        saved_ip_forward,
    })
}

/// 反复尝试把 TUN 接口置为 up（接口刚创建时可能还需要一点时间）。
#[cfg(unix)]
fn wait_link_up(adapter: &str) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match run("ip", &["link", "set", "dev", adapter, "up"]) {
            Ok(()) => return Ok(()),
            Err(failure) => {
                if Instant::now() >= deadline {
                    return Err(format!(
                        "15 秒内未能启用 TUN 接口 {adapter}：{failure}"
                    ));
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
    }
}

/// 读取一个 sysctl 的当前值（失败返回 None）。
#[cfg(unix)]
fn sysctl_get(name: &str) -> Option<String> {
    let output = Command::new("sysctl").arg("-n").arg(name).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

/// 运行一条命令；失败时把命令输出拼进错误信息。
fn run(program: &str, args: &[&str]) -> Result<(), String> {
    let mut command = Command::new(program);
    command.args(args);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    let output = command
        .output()
        .map_err(|error| format!("无法启动 {program}：{error}"))?;
    if output.status.success() {
        return Ok(());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let detail = format!("{} {}", stdout.trim(), stderr.trim())
        .trim()
        .to_string();
    Err(format!(
        "{program} 返回 {:?}：{}",
        output.status.code(),
        if detail.is_empty() { "（无输出）" } else { &detail }
    ))
}
