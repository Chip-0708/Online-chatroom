//! 传输层：TCP 报文、连接管理与可靠数据传输。
pub mod connection;
#[cfg(not(target_arch = "wasm32"))]
pub mod stack;
pub mod tcp;

pub use connection::{
    CoreError, TcpCore, TcpFourTuple, TcpState, TcpTuning, ACK_DELAY, CLOSED_TIMEOUT, DATA_GIVE_UP,
    DEFAULT_PEER_MSS, KEEPALIVE_IDLE, KEEPALIVE_INTERVAL, KEEPALIVE_PROBES,
    MAX_CONTROL_RETRANSMISSIONS, MAX_MSS, MAX_RECV_BUFFER, MAX_SEND_BUFFER, RTO_MAX, RTO_MIN,
    TCP_MSS,
};
#[cfg(not(target_arch = "wasm32"))]
pub use stack::{Connection, Listener, StackError, TcpStack};
