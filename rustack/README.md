# Rustack

Rustack 是一个用 Rust 编写的简化用户态 TCP/IP 协议栈。它实现了 IPv4、TCP 报文、连接管理、基础可靠传输，并提供 Socket 风格 API 与聊天网关。同一份源码有两种构建：

- 原生构建，运行在 Windows 与 Linux 上：Windows 使用 Wintun，Linux 使用 `/dev/net/tun`，两者都是三层虚拟网卡；
- `wasm32-unknown-unknown` 构建，运行在浏览器和 Node 中，作为覆盖网络的节点，IP 包经 WebSocket 链路由中继转发（见上级目录 README 的「架构」）。

## 功能

- 设备层：Windows 的 Wintun / Linux 的 TUN，创建虚拟网卡、启动 session、收发原始 IP 包
- IPv4：头部解析/构造、Internet 校验和、protocol 分发
- TCP：头部解析/构造、TCP 校验和（含 IPv4 伪首部）、flags、数据偏移
- 连接管理：四元组、连接表、TCP 状态机、三次握手、基础关闭
- 可靠传输：发送/接收缓冲、seq/ACK、MSS 分段、数据与 SYN/FIN 超时重传、重复/乱序处理
- 连接与错误兜底：ACK Flag/范围校验、CLOSED 表项 10 秒回收、数据重传上限、设备错误传播、收发缓冲 1 MiB 上限
- Socket API：`TcpListener` / `TcpStream`
- 聊天网关：`rustack-chat-gateway`，把 Rustack TCP 接到聊天程序（client-stdio / server-mux）
- 覆盖网络：`Node`（`TcpCore` + 待发队列，不依赖线程和设备）、wasm32 导出接口、中继转发规则（首部校验、源地址校验、TTL 与校验和增量更新）
- 链路相关的 TCP 参数：SYN 中的 MSS 选项（MSS = MTU − 40）、延迟确认与捎带确认（RFC 1122）、自适应 RTO 与 Karn 算法（RFC 6298）、R2 放弃时限（RFC 9293）、网关 ICMP 主机不可达（RFC 792）；规则与基准数据见上级目录 README

## 架构

```text
TcpListener / TcpStream        (socket)
        │
TcpStack / Connection / TcpCore (transport)
        │
IPv4 / checksum                (network)
        │
Device (WintunDevice / LinuxTun) (device)
        │
wintun.dll (Windows) / /dev/net/tun (Linux)
```

原生构建中，两个 Rustack 实例各使用一个虚拟网卡（`RustackA` / `RustackB`；Linux 上接口名超过 15 字符时会在设备内部缩短），由操作系统的 IP 转发在两者之间传递 IP 包。接口上配置占位地址（`192.0.2.1/30`、`198.51.100.1/30`），`10.0.0.1` / `10.0.0.2` 只存在于 Rustack 内部。

wasm32 构建不使用 `device`、`socket` 和 `TcpStack`（它们依赖线程与系统设备），只编译 `TcpCore`、`network`、`node` 和 `wasm`：

```text
Node (node.rs)                     input(packet) / tick() / next_packet()，连接以整数句柄表示
        │
TcpCore (transport/connection.rs)  与原生构建相同的状态机
        │
IPv4 / checksum / forward          forward.rs 供中继使用
        │
宿主（JS）                          推进时钟 rs_clock，经 WebSocket 链路收发 IPv4 包
```

`time.rs` 统一时间源：原生构建使用 `std::time::Instant`；wasm32 没有系统时钟，由宿主推进单调时钟，初始序号种子也由宿主提供（RFC 6528 要求 ISN 不可预测）。跨机器通信由覆盖网络完成，各节点不需要虚拟网卡和管理员权限。

## 目录

```text
src/
├── device/        Wintun（Windows）与 TUN（Linux）设备层，统一 Device trait（仅原生）
├── network/       IPv4、Internet 校验和、中继转发规则 forward.rs
├── transport/     TCP 报文、连接状态机、可靠传输、设备绑定的 TcpStack（仅原生）
├── socket/        TcpListener / TcpStream（仅原生）
├── bin/           rustack-chat-gateway（聊天网关，仅原生）
├── node.rs        覆盖网络节点：TcpCore + 待发队列
├── wasm.rs        wasm32 导出接口（仅 wasm32）
├── time.rs        时间源：原生 Instant / 宿主推进的时钟
├── error.rs
└── lib.rs
tests/             核心状态机确定性测试（tcp_core.rs）、两节点经模拟中继的传输与转发规则（overlay.rs）
vendor/wintun/     官方 wintun.dll 0.14.1
```

## 构建

wasm32（浏览器、Node 中的覆盖网络节点；产物约 92 KB，无导入）：

```bash
rustup target add wasm32-unknown-unknown
cargo build --release --lib --target wasm32-unknown-unknown
# 产物：target/wasm32-unknown-unknown/release/rustack.wasm
```

原生 Windows：需要 Rust（MSVC 工具链）和 Windows 10/11 x64。

```powershell
cargo build
```

Linux：需要 Rust、`iproute2` 和内核 TUN 支持；运行时需要 root（或 CAP_NET_ADMIN）。

```bash
# 前置检查：TUN 设备存在、ip / sysctl 可用
ls -l /dev/net/tun
ip -V && sysctl --version

cargo build
```

- 网关会临时设置 `net.ipv4.ip_forward=1`（退出时恢复原值），并为自己的接口打开转发；
- 如果主机防火墙默认丢弃 FORWARD 流量，需要自行放行 `10.0.0.0/24`（代码不修改防火墙）；
- 进程被强杀时 TUN 接口会随 fd 关闭消失，残留的 `10.0.0.x/32` 路由可用 `ip route del` 清理。

## Socket API

```rust
use rustack::socket::{TcpListener, TcpStream};
use rustack::transport::TcpStack;

let stack = TcpStack::new(device, "10.0.0.2".parse()?);

// 服务端
let listener = TcpListener::bind(&stack, "10.0.0.2:8080")?;
let stream = listener.accept()?;
let data = stream.recv()?;
stream.send(b"Hello")?;
stream.close()?;

// 客户端
let stream = TcpStream::connect(&stack, "10.0.0.2:8080")?;
stream.send(b"Hello")?;
let data = stream.recv()?;
stream.wait_closed()?;
```

`recv()` 在连接正常关闭时返回空 `Vec`（EOF 语义）；所有阻塞操作有 30 秒默认超时。

## 测试

`cargo test` 运行核心状态机的确定性测试：握手、数据收发、关闭、ACK Flag/范围校验、数据重传上限和 CLOSED 回收。测试使用虚拟时间，不需要管理员/root，也不会创建虚拟网卡。

```bash
cargo test
```

## 限制

- 只支持 IPv4；不做 IP 分片重组。
- 不做 Ethernet / ARP（Wintun 与 TUN 都是三层设备）。
- TCP 只实现三次握手、基础关闭（无 TIME_WAIT / 半关闭）和基础可靠传输（go-back-N、固定 1 秒 RTO、按序接收）；SYN / SYN-ACK / FIN 支持超时重传（1 秒起指数退避，最多 4 次）；关闭后的连接表项保留 10 秒用于隔离旧包，之后自动回收并释放端口。
- 已建立连接上未确认的数据最多重传 8 次（约 8 秒），仍然收不到 ACK 时连接置为 CLOSED 并回收，不会无限重传。
- 发送与接收缓冲各有 1 MiB 上限：发送超出时 `send` 返回错误；接收缓冲满时新数据被丢弃并照常 ACK（不做窗口通告和背压）。
- 设备收发失败会记录到栈中，阻塞中的 `connect` / `accept` / `recv` / `close` 会尽快返回设备错误，而不是挂死。
- 没有自适应 RTO、完整拥塞控制、SACK / 快速重传、窗口流量控制。
- 不包含 IPv6、ICMP、DNS、VPN 等。

## 后续计划

聊天可靠性修复（ACK 校验、连接回收、重传上限、错误传播、缓冲上限）已包含；完整 TCP 化（窗口、拥塞控制、乱序重组、TIME_WAIT 等）不在当前范围内。

## 第三方

`vendor/wintun/amd64/wintun.dll` 来自 [wintun.net](https://www.wintun.net/) 0.14.1（WireGuard LLC），许可证见 `vendor/wintun/LICENSE.txt`。Rust 依赖见 `Cargo.toml`。
