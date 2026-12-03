//! 核心 TCP 状态机的确定性测试：虚拟时间，不需要管理员/root，也不创建虚拟网卡。

use std::net::Ipv4Addr;
use std::time::{Duration, Instant};

use rustack::transport::tcp::{TcpFlags, TcpSegmentBuilder};
use rustack::transport::{
    TcpCore, TcpFourTuple, TcpState, CLOSED_TIMEOUT, KEEPALIVE_IDLE, KEEPALIVE_INTERVAL,
    KEEPALIVE_PROBES, MAX_DATA_RETRANSMISSIONS,
};

const LOCAL_IP: Ipv4Addr = Ipv4Addr::new(10, 0, 0, 2);
const REMOTE_IP: Ipv4Addr = Ipv4Addr::new(10, 0, 0, 1);
const REMOTE_PORT: u16 = 7000;

fn segment(
    src_port: u16,
    dst_port: u16,
    seq: u32,
    ack: u32,
    flags: TcpFlags,
    payload: &[u8],
) -> Vec<u8> {
    TcpSegmentBuilder::new(REMOTE_IP, LOCAL_IP, src_port, dst_port)
        .with_sequence_number(seq)
        .with_acknowledgment_number(ack)
        .with_flags(flags)
        .build(payload)
        .expect("build TCP segment")
}

fn establish_client(core: &mut TcpCore, now: Instant, local_port: u16) -> (TcpFourTuple, u32) {
    let tuple = TcpFourTuple::new(LOCAL_IP, local_port, REMOTE_IP, REMOTE_PORT);
    core.start_connect_at(now, &tuple).expect("start connect");
    let client_isn = core.connection(&tuple).unwrap().send_una.wrapping_sub(1);

    let server_isn = 9_000_000u32;
    let syn_ack = segment(
        REMOTE_PORT,
        local_port,
        server_isn,
        client_isn.wrapping_add(1),
        TcpFlags::empty().with(TcpFlags::SYN).with(TcpFlags::ACK),
        &[],
    );
    core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &syn_ack);
    assert_eq!(core.state_of(&tuple), Some(TcpState::Established));
    (tuple, server_isn)
}

#[test]
fn handshake_transfers_data_and_closes() {
    let mut core = TcpCore::new(LOCAL_IP);
    let now = Instant::now();
    let (tuple, server_isn) = establish_client(&mut core, now, 40000);

    assert_eq!(core.send_data_at(now, &tuple, b"hello").unwrap().len(), 1);
    let send_next = core.connection(&tuple).unwrap().send_next;

    let ack = segment(
        REMOTE_PORT,
        40000,
        server_isn.wrapping_add(1),
        send_next,
        TcpFlags::empty().with(TcpFlags::ACK),
        &[],
    );
    core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &ack);
    assert!(core.connection(&tuple).unwrap().send_buffer.is_empty());

    let data = segment(
        REMOTE_PORT,
        40000,
        server_isn.wrapping_add(1),
        send_next,
        TcpFlags::empty().with(TcpFlags::ACK),
        b"world",
    );
    let out = core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &data);
    assert_eq!(out.len(), 1);
    assert_eq!(
        core.take_recv(&tuple, 64).unwrap().as_slice(),
        b"world"
    );

    core.start_close_at(now, &tuple).expect("start close");
    let fin = segment(
        REMOTE_PORT,
        40000,
        server_isn.wrapping_add(6),
        core.connection(&tuple).unwrap().send_next,
        TcpFlags::empty().with(TcpFlags::ACK).with(TcpFlags::FIN),
        &[],
    );
    core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &fin);
    assert_eq!(core.state_of(&tuple), Some(TcpState::Closed));
}

#[test]
fn ack_requires_flag_and_valid_range() {
    let mut core = TcpCore::new(LOCAL_IP);
    let now = Instant::now();
    let (tuple, _) = establish_client(&mut core, now, 40001);
    core.send_data_at(now, &tuple, b"hello").unwrap();

    let (send_una, send_next) = {
        let conn = core.connection(&tuple).unwrap();
        (conn.send_una, conn.send_next)
    };

    let no_flag = segment(REMOTE_PORT, 40001, 1, send_next, TcpFlags::empty(), &[]);
    core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &no_flag);
    assert_eq!(core.connection(&tuple).unwrap().send_una, send_una);

    let beyond = segment(
        REMOTE_PORT,
        40001,
        1,
        send_next.wrapping_add(100),
        TcpFlags::empty().with(TcpFlags::ACK),
        &[],
    );
    core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &beyond);
    assert_eq!(core.connection(&tuple).unwrap().send_una, send_una);

    let partial = segment(
        REMOTE_PORT,
        40001,
        1,
        send_una.wrapping_add(2),
        TcpFlags::empty().with(TcpFlags::ACK),
        &[],
    );
    core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &partial);
    let conn = core.connection(&tuple).unwrap();
    assert_eq!(conn.send_una, send_una.wrapping_add(2));
    assert_eq!(conn.send_buffer.len(), 3);

    let full = segment(
        REMOTE_PORT,
        40001,
        1,
        send_next,
        TcpFlags::empty().with(TcpFlags::ACK),
        &[],
    );
    core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &full);
    assert!(core.connection(&tuple).unwrap().send_buffer.is_empty());
}

#[test]
fn data_retransmissions_stop_and_connection_is_reaped() {
    let mut core = TcpCore::new(LOCAL_IP);
    let base = Instant::now();
    let (tuple, _) = establish_client(&mut core, base, 40002);
    core.send_data_at(base, &tuple, &[0x5a; 100]).unwrap();

    for round in 1..=MAX_DATA_RETRANSMISSIONS {
        let at = base + Duration::from_secs(round as u64);
        assert!(!core.handle_timeouts_at(at).is_empty());
        assert_eq!(
            core.connection(&tuple).unwrap().data_retransmissions,
            round
        );
    }

    let at = base + Duration::from_secs(MAX_DATA_RETRANSMISSIONS as u64 + 1);
    assert!(core.handle_timeouts_at(at).is_empty());
    assert_eq!(core.state_of(&tuple), Some(TcpState::Closed));

    let reaped = core.reap_closed(at + CLOSED_TIMEOUT, CLOSED_TIMEOUT);
    assert_eq!(reaped, vec![tuple]);
}

#[test]
fn closed_entries_are_reaped_and_ports_reused() {
    let mut core = TcpCore::new(LOCAL_IP);
    let base = Instant::now();
    let (tuple, server_isn) = establish_client(&mut core, base, 40003);

    core.start_close_at(base, &tuple).expect("start close");
    let ack_fin = segment(
        REMOTE_PORT,
        40003,
        server_isn.wrapping_add(1),
        core.connection(&tuple).unwrap().send_next,
        TcpFlags::empty().with(TcpFlags::ACK).with(TcpFlags::FIN),
        &[],
    );
    core.handle_segment_at(base, REMOTE_IP, LOCAL_IP, &ack_fin);
    assert_eq!(core.state_of(&tuple), Some(TcpState::Closed));
    assert!(core.local_port_in_use(40003));

    assert!(core
        .reap_closed(base + Duration::from_secs(9), CLOSED_TIMEOUT)
        .is_empty());
    assert!(core.local_port_in_use(40003));

    assert_eq!(
        core.reap_closed(base + CLOSED_TIMEOUT, CLOSED_TIMEOUT),
        vec![tuple]
    );
    assert!(!core.local_port_in_use(40003));
    establish_client(&mut core, base, 40003);
}

#[test]
fn keepalive_probes_close_dead_connection() {
    let mut core = TcpCore::new(LOCAL_IP);
    let base = Instant::now();
    let (tuple, _) = establish_client(&mut core, base, 40004);

    assert!(
        !core.handle_timeouts_at(base + KEEPALIVE_IDLE).is_empty(),
        "first keepalive probe"
    );
    assert_eq!(core.state_of(&tuple), Some(TcpState::Established));

    for step in 1..KEEPALIVE_PROBES {
        let at = base + KEEPALIVE_IDLE + KEEPALIVE_INTERVAL * step;
        assert!(
            !core.handle_timeouts_at(at).is_empty(),
            "keepalive probe {step}"
        );
    }

    let close_at = base + KEEPALIVE_IDLE + KEEPALIVE_INTERVAL * KEEPALIVE_PROBES;
    assert!(core.handle_timeouts_at(close_at).is_empty());
    assert_eq!(core.state_of(&tuple), Some(TcpState::Closed));
}

#[test]
fn keepalive_responses_keep_connection_alive() {
    let mut core = TcpCore::new(LOCAL_IP);
    let base = Instant::now();
    let (tuple, server_isn) = establish_client(&mut core, base, 40005);

    let mut now = base;
    for _ in 0..4 {
        now += KEEPALIVE_IDLE;
        assert!(!core.handle_timeouts_at(now).is_empty(), "keepalive probe");
        let response = segment(
            REMOTE_PORT,
            40005,
            server_isn.wrapping_add(1),
            core.connection(&tuple).unwrap().send_next,
            TcpFlags::empty().with(TcpFlags::ACK),
            &[],
        );
        core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &response);
        assert_eq!(core.state_of(&tuple), Some(TcpState::Established));
    }
}

#[test]
fn responds_to_peer_keepalive_probe() {
    let mut core = TcpCore::new(LOCAL_IP);
    let base = Instant::now();
    let (tuple, server_isn) = establish_client(&mut core, base, 40006);

    let probe = segment(
        REMOTE_PORT,
        40006,
        server_isn,
        core.connection(&tuple).unwrap().send_next,
        TcpFlags::empty().with(TcpFlags::ACK),
        &[],
    );
    let out = core.handle_segment_at(base, REMOTE_IP, LOCAL_IP, &probe);
    assert_eq!(out.len(), 1);
    assert_eq!(core.state_of(&tuple), Some(TcpState::Established));
}
