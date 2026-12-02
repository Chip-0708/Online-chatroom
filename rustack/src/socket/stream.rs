//! Socket 风格 API：`TcpListener` / `TcpStream`。
//!
//! 负责地址校验、默认超时和错误映射（`recv` 在连接关闭时返回空 `Vec`）；
//! 握手、序号、ACK、重传等协议逻辑在 `transport` 层。

use std::io;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::Duration;

use crate::transport::{Connection, CoreError, Listener, StackError, TcpStack};

/// 默认阻塞超时（accept/connect/send/close）。
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// 单次 recv 最多读取的字节数。
const RECV_CHUNK: usize = 4096;

pub struct TcpListener {
    listener: Listener,
}

impl TcpListener {
    /// 绑定本地地址（必须是 IPv4，且与栈的本地 IP 一致）。
    pub fn bind(stack: &TcpStack, address: &str) -> io::Result<Self> {
        let addr = parse_ipv4_socket_addr(address)?;
        if addr.ip() != &stack.local_ip() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "bind address {} does not match stack local IP {}",
                    addr.ip(),
                    stack.local_ip()
                ),
            ));
        }
        let listener = stack.listen(addr.port());
        Ok(Self { listener })
    }

    pub fn port(&self) -> u16 {
        self.listener.port()
    }

    pub fn accept(&self) -> io::Result<TcpStream> {
        self.accept_timeout(DEFAULT_TIMEOUT)
    }

    pub fn accept_timeout(&self, timeout: Duration) -> io::Result<TcpStream> {
        let connection = self.listener.accept(timeout).map_err(map_stack_error)?;
        Ok(TcpStream { connection })
    }
}

pub struct TcpStream {
    connection: Connection,
}

impl TcpStream {
    /// 主动连接远端地址；本地端口由栈自动分配。
    pub fn connect(stack: &TcpStack, address: &str) -> io::Result<Self> {
        Self::connect_timeout(stack, address, DEFAULT_TIMEOUT)
    }

    /// 主动连接远端地址，并指定三次握手的超时时间。
    ///
    /// 超时只决定调用方等待多久；SYN 本身由状态机按 1 秒起的指数退避重传，
    /// 因此预算内通常能覆盖前几次丢包。
    pub fn connect_timeout(
        stack: &TcpStack,
        address: &str,
        timeout: Duration,
    ) -> io::Result<Self> {
        let addr = parse_ipv4_socket_addr(address)?;
        let local_port = stack.allocate_local_port().ok_or_else(|| {
            io::Error::new(io::ErrorKind::AddrNotAvailable, "没有可用的本地端口")
        })?;
        Self::connect_with_local_port_timeout(stack, *addr.ip(), addr.port(), local_port, timeout)
    }

    /// 指定本地端口主动连接（便于演示固定端口）。
    pub fn connect_with_local_port(
        stack: &TcpStack,
        remote_ip: Ipv4Addr,
        remote_port: u16,
        local_port: u16,
    ) -> io::Result<Self> {
        Self::connect_with_local_port_timeout(
            stack,
            remote_ip,
            remote_port,
            local_port,
            DEFAULT_TIMEOUT,
        )
    }

    /// 指定本地端口与握手超时的主动连接。
    pub fn connect_with_local_port_timeout(
        stack: &TcpStack,
        remote_ip: Ipv4Addr,
        remote_port: u16,
        local_port: u16,
        timeout: Duration,
    ) -> io::Result<Self> {
        let connection = stack
            .connect(local_port, remote_ip, remote_port, timeout)
            .map_err(map_stack_error)?;
        Ok(Self { connection })
    }

    /// 发送数据，返回发送的字节数。
    pub fn send(&self, data: &[u8]) -> io::Result<usize> {
        self.connection.send(data).map_err(map_stack_error)?;
        Ok(data.len())
    }

    /// 阻塞接收一块数据；连接正常关闭时返回空 `Vec`（EOF）。
    pub fn recv(&self) -> io::Result<Vec<u8>> {
        self.recv_timeout(DEFAULT_TIMEOUT)
    }

    pub fn recv_timeout(&self, timeout: Duration) -> io::Result<Vec<u8>> {
        match self.connection.recv(RECV_CHUNK, timeout) {
            Ok(data) => Ok(data),
            Err(StackError::ConnectionClosed) => Ok(Vec::new()),
            Err(error) => Err(map_stack_error(error)),
        }
    }

    /// 主动关闭连接（等待发送缓冲排空后发 FIN）。
    pub fn close(&self) -> io::Result<()> {
        self.close_timeout(DEFAULT_TIMEOUT)
    }

    /// 主动关闭连接，并指定等待对端确认的超时时间。
    ///
    /// 网关在 stdin 结束时用它尽快收尾：对端失联时不必等满 30 秒。
    pub fn close_timeout(&self, timeout: Duration) -> io::Result<()> {
        self.connection.close(timeout).map_err(map_stack_error)
    }

    /// 等待对端关闭。
    pub fn wait_closed(&self) -> io::Result<()> {
        self.connection
            .wait_closed(DEFAULT_TIMEOUT)
            .map_err(map_stack_error)
    }

    pub fn local_addr(&self) -> SocketAddr {
        let tuple = self.connection.tuple();
        SocketAddr::V4(SocketAddrV4::new(tuple.local_ip, tuple.local_port))
    }

    pub fn remote_addr(&self) -> SocketAddr {
        let tuple = self.connection.tuple();
        SocketAddr::V4(SocketAddrV4::new(tuple.remote_ip, tuple.remote_port))
    }
}

fn parse_ipv4_socket_addr(address: &str) -> io::Result<SocketAddrV4> {
    match address.parse::<SocketAddr>() {
        Ok(SocketAddr::V4(addr)) => Ok(addr),
        Ok(SocketAddr::V6(_)) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "IPv6 is not supported",
        )),
        Err(error) => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid socket address: {error}"),
        )),
    }
}

fn map_stack_error(error: StackError) -> io::Error {
    match &error {
        // 发送缓冲已满：返回可重试的错误，但 send 本身不阻塞。
        StackError::Core(CoreError::SendBufferFull { .. }) => {
            io::Error::new(io::ErrorKind::WouldBlock, error)
        }
        _ => io::Error::other(error),
    }
}
