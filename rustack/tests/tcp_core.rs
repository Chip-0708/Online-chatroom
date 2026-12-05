//! 核心 TCP 状态机的确定性测试：虚拟时间，不需要管理员/root，也不创建虚拟网卡。

use std::net::Ipv4Addr;
use std::time::{Duration, Instant};

use rustack::transport::tcp::{TcpFlags, TcpSegmentBuilder};
use rustack::network::ipv4::Ipv4Packet;
use rustack::transport::tcp::TcpSegment;
use rustack::transport::{
    TcpCore, TcpFourTuple, TcpState, TcpTuning, ACK_DELAY, CLOSED_TIMEOUT, DATA_GIVE_UP, DEFAULT_PEER_MSS,
    KEEPALIVE_IDLE, KEEPALIVE_INTERVAL, KEEPALIVE_PROBES, RTO_MIN,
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
    // 单个数据段延迟确认，ACK_DELAY 后单独发出。
    assert!(core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &data).is_empty());
    assert_eq!(core.handle_timeouts_at(now + ACK_DELAY).len(), 1);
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
fn data_retransmissions_back_off_and_give_up_after_r2() {
    let mut core = TcpCore::new(LOCAL_IP);
    let base = Instant::now();
    let (tuple, _) = establish_client(&mut core, base, 40002);
    core.send_data_at(base, &tuple, &[0x5a; 100]).unwrap();

    // RTO 从 1 s 起每次超时翻倍：重传发生在 1、3、7、15 s。
    let secs = |s: f64| base + Duration::from_secs_f64(s);
    let mut retransmissions = 0;
    for (at, expect) in [(0.9, false), (1.0, true), (2.9, false), (3.0, true), (6.9, false), (7.0, true), (14.9, false), (15.0, true), (19.9, false)] {
        let fired = !core.handle_timeouts_at(secs(at)).is_empty();
        assert_eq!(fired, expect, "t = {at} s");
        retransmissions += fired as u32;
        assert_eq!(core.connection(&tuple).unwrap().data_retransmissions, retransmissions);
    }
    assert_eq!(core.state_of(&tuple), Some(TcpState::Established));

    // R2 内没有确认进展：关闭连接。
    let at = base + DATA_GIVE_UP;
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

fn parse(packet: &[u8]) -> (Vec<u8>, usize, u32) {
    let ip = Ipv4Packet::parse(packet).unwrap();
    let tcp = TcpSegment::parse(ip.payload, ip.header.src, ip.header.dst).unwrap();
    (tcp.header.options.clone(), tcp.payload.len(), tcp.header.acknowledgment_number)
}

#[test]
fn mss_comes_from_link_mtu_and_peer_option() {
    let now = Instant::now();
    let mut core = TcpCore::new(LOCAL_IP).with_mtu(65535);
    let tuple = TcpFourTuple::new(LOCAL_IP, 40010, REMOTE_IP, REMOTE_PORT);
    let syn = core.start_connect_at(now, &tuple).unwrap();
    assert_eq!(parse(&syn[0]).0, vec![2, 4, 0xff, 0xd7], "SYN 通告 65535 − 40 = 65495");

    let client_isn = core.connection(&tuple).unwrap().send_una.wrapping_sub(1);
    let syn_ack = TcpSegmentBuilder::new(REMOTE_IP, LOCAL_IP, REMOTE_PORT, 40010)
        .with_sequence_number(7)
        .with_acknowledgment_number(client_isn.wrapping_add(1))
        .with_flags(TcpFlags::empty().with(TcpFlags::SYN).with(TcpFlags::ACK))
        .with_options(vec![2, 4, 0x05, 0xb4])
        .build(&[])
        .unwrap();
    core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &syn_ack);
    assert_eq!(core.connection(&tuple).unwrap().send_mss, 1460, "min(65495, 1460)");
    let sizes: Vec<usize> = core.send_data_at(now, &tuple, &[1; 3000]).unwrap().iter().map(|p| parse(p).1).collect();
    assert_eq!(sizes, vec![1460, 1460, 80]);

    // 对端不带 MSS 选项：按 536。
    let mut plain = TcpCore::new(LOCAL_IP).with_mtu(65535);
    let (tuple, _) = establish_client(&mut plain, now, 40011);
    assert_eq!(plain.connection(&tuple).unwrap().send_mss, DEFAULT_PEER_MSS);
}

#[test]
fn delayed_ack_is_piggybacked_or_sent_after_delay() {
    let mut core = TcpCore::new(LOCAL_IP);
    let now = Instant::now();
    let (tuple, server_isn) = establish_client(&mut core, now, 40012);
    let send_next = core.connection(&tuple).unwrap().send_next;
    let data = |offset: u32, bytes: &[u8]| segment(REMOTE_PORT, 40012, server_isn.wrapping_add(1 + offset), send_next, TcpFlags::empty().with(TcpFlags::ACK), bytes);

    // 第 1 段：不立即确认；随后的应答数据捎带确认号，延迟 ACK 取消。
    assert!(core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &data(0, b"req")).is_empty());
    let reply = core.send_data_at(now, &tuple, b"resp").unwrap();
    assert_eq!(parse(&reply[0]).2, server_isn.wrapping_add(4));
    assert!(core.handle_timeouts_at(now + ACK_DELAY).is_empty());

    // 连续 2 段：第 2 段立即确认。
    assert!(core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &data(3, b"a")).is_empty());
    assert_eq!(core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &data(4, b"b")).len(), 1);

    // 乱序段：立即发重复 ACK。
    assert_eq!(core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &data(9, b"x")).len(), 1);

    // 单段且无应答：ACK_DELAY 到期前不发，到期后发 1 个。
    assert!(core.handle_segment_at(now, REMOTE_IP, LOCAL_IP, &data(5, b"c")).is_empty());
    assert!(core.handle_timeouts_at(now + ACK_DELAY / 2).is_empty());
    assert_eq!(core.handle_timeouts_at(now + ACK_DELAY).len(), 1);
}

#[test]
fn rto_follows_measured_rtt_and_ignores_retransmitted_samples() {
    let mut core = TcpCore::new(LOCAL_IP);
    let base = Instant::now();
    let (tuple, server_isn) = establish_client(&mut core, base, 40013);
    let ack_all = |core: &TcpCore| segment(REMOTE_PORT, 40013, server_isn.wrapping_add(1), core.connection(&tuple).unwrap().send_next, TcpFlags::empty().with(TcpFlags::ACK), &[]);

    // 首个样本 R = 1.2 s：SRTT = 1.2，RTTVAR = 0.6，RTO = 1.2 + 4 × 0.6 = 3.6 s。
    core.send_data_at(base, &tuple, b"one").unwrap();
    let rtt = Duration::from_millis(1200);
    core.handle_segment_at(base + rtt, REMOTE_IP, LOCAL_IP, &ack_all(&core));
    let conn = core.connection(&tuple).unwrap();
    assert_eq!(conn.srtt, Some(rtt));
    assert_eq!(conn.rto, Duration::from_millis(3600));

    // RTT 超过 1 s 不再触发重传。
    let t1 = base + Duration::from_secs(10);
    core.send_data_at(t1, &tuple, b"two").unwrap();
    assert!(core.handle_timeouts_at(t1 + Duration::from_millis(1500)).is_empty());

    // 发生重传后，这一段的确认不作为样本（Karn）。
    assert!(!core.handle_timeouts_at(t1 + Duration::from_millis(3600)).is_empty());
    let before = core.connection(&tuple).unwrap().srtt;
    core.handle_segment_at(t1 + Duration::from_secs(4), REMOTE_IP, LOCAL_IP, &ack_all(&core));
    assert_eq!(core.connection(&tuple).unwrap().srtt, before);
    assert!(core.connection(&tuple).unwrap().rto >= RTO_MIN);
}

#[test]
fn tuning_switches_restore_the_unoptimized_behavior() {
    let off = TcpTuning { delayed_ack: false, adaptive_rto: false };
    let mut core = TcpCore::new(LOCAL_IP).with_tuning(off);
    let base = Instant::now();
    let (tuple, server_isn) = establish_client(&mut core, base, 40020);
    let send_next = core.connection(&tuple).unwrap().send_next;

    // 关闭延迟确认：每个按序数据段立即确认。
    let data = segment(REMOTE_PORT, 40020, server_isn.wrapping_add(1), send_next, TcpFlags::empty().with(TcpFlags::ACK), b"x");
    assert_eq!(core.handle_segment_at(base, REMOTE_IP, LOCAL_IP, &data).len(), 1);

    // 关闭自适应 RTO：RTT 样本不改变 RTO，超时也不退避，每 1 s 重传一次。
    core.send_data_at(base, &tuple, b"one").unwrap();
    let ack = segment(REMOTE_PORT, 40020, server_isn.wrapping_add(2), core.connection(&tuple).unwrap().send_next, TcpFlags::empty().with(TcpFlags::ACK), &[]);
    core.handle_segment_at(base + Duration::from_millis(1500), REMOTE_IP, LOCAL_IP, &ack);
    assert_eq!(core.connection(&tuple).unwrap().rto, RTO_MIN);
    let t1 = base + Duration::from_secs(5);
    core.send_data_at(t1, &tuple, b"two").unwrap();
    for second in 1..=3 {
        assert!(!core.handle_timeouts_at(t1 + Duration::from_secs(second)).is_empty(), "第 {second} 次重传");
    }
    assert_eq!(core.connection(&tuple).unwrap().rto, RTO_MIN);
}
