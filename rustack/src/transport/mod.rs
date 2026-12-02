//! 传输层：TCP 报文、连接管理与可靠数据传输。
pub mod connection;
pub mod stack;
pub mod tcp;

pub use connection::{
    CoreError, TcpCore, TcpFourTuple, TcpState, CLOSED_TIMEOUT, KEEPALIVE_IDLE,
    KEEPALIVE_INTERVAL, KEEPALIVE_PROBES, MAX_CONTROL_RETRANSMISSIONS, MAX_DATA_RETRANSMISSIONS,
    MAX_RECV_BUFFER, MAX_SEND_BUFFER,
};
pub use stack::{Connection, Listener, StackError, TcpStack};
