//! 覆盖网络的确定性测试：两个 `Node` 经过一个模拟中继交换 IPv4 包，
//! 不需要管理员/root，也不创建虚拟网卡。

use std::collections::HashMap;
use std::net::Ipv4Addr;

use rustack::network::checksum::{internet_checksum, verify_internet_checksum};
use rustack::network::forward::{forward, ForwardError};
use rustack::network::icmp::host_unreachable;
use rustack::network::ipv4::{IpProtocol, Ipv4PacketBuilder};
use rustack::node::Node;
use rustack::transport::{TcpState, ACK_DELAY};

const SERVER: Ipv4Addr = Ipv4Addr::new(10, 0, 0, 2);
const CLIENT: Ipv4Addr = Ipv4Addr::new(10, 0, 0, 7);
const GATEWAY: Ipv4Addr = Ipv4Addr::new(10, 0, 0, 1);
const OVERLAY_MTU: usize = 65535;

fn overlay_node(ip: Ipv4Addr, seed: u32) -> Node {
    Node::new(ip, seed).with_mtu(OVERLAY_MTU).with_gateway(GATEWAY)
}

/// 建立 CLIENT → SERVER:7000 的连接，返回 (客户端句柄, 服务端句柄)。
fn connected(nodes: &mut HashMap<Ipv4Addr, Node>) -> (u32, u32) {
    nodes.get_mut(&SERVER).unwrap().listen(7000);
    let client = nodes.get_mut(&CLIENT).unwrap().connect(SERVER, 7000).unwrap();
    relay(nodes);
    let server = nodes.get_mut(&SERVER).unwrap().accept(7000).expect("accepted");
    (client, server)
}

/// 模拟中继：每个节点一条链路，租约即节点地址；返回本轮转发的包数。
fn relay(nodes: &mut HashMap<Ipv4Addr, Node>) -> usize {
    let mut forwarded = 0;
    loop {
        let mut in_flight = Vec::new();
        for (lease, node) in nodes.iter_mut() {
            while let Some(mut packet) = node.next_packet() {
                let ttl = packet[8];
                let dst = forward(&mut packet, *lease).expect("relay accepts packet");
                assert_eq!(packet[8], ttl - 1);
                assert!(verify_internet_checksum(&packet[..20]));
                in_flight.push((dst, packet));
            }
        }
        if in_flight.is_empty() {
            return forwarded;
        }
        for (dst, packet) in in_flight {
            forwarded += 1;
            nodes.get_mut(&dst).expect("route exists").input(&packet);
        }
    }
}

#[test]
fn two_nodes_handshake_transfer_and_close_through_relay() {
    let mut nodes = HashMap::from([(SERVER, Node::new(SERVER, 1)), (CLIENT, Node::new(CLIENT, 2))]);
    nodes.get_mut(&SERVER).unwrap().listen(7000);
    let client = nodes.get_mut(&CLIENT).unwrap().connect(SERVER, 7000).unwrap();
    assert_eq!(nodes[&CLIENT].state(client).unwrap(), TcpState::SynSent);

    assert_eq!(relay(&mut nodes), 3, "SYN, SYN-ACK, ACK");
    assert_eq!(nodes[&CLIENT].state(client).unwrap(), TcpState::Established);
    let server = nodes.get_mut(&SERVER).unwrap().accept(7000).expect("accepted");
    let (peer_ip, peer_port) = nodes[&SERVER].peer(server).unwrap();
    assert_eq!(peer_ip, CLIENT);
    assert!(peer_port >= 49152);

    // 超过 MSS 的数据被分段，经中继按序到达。
    let message: Vec<u8> = (0..3000u32).map(|i| (i % 251) as u8).collect();
    nodes.get_mut(&CLIENT).unwrap().send(client, &message).unwrap();
    relay(&mut nodes);
    let received = nodes.get_mut(&SERVER).unwrap().recv(server, 8192).unwrap().unwrap();
    assert_eq!(received, message);

    // 1024 字节 MSS 下共 3 段：第 2 段立即确认，第 3 段的确认在 ACK_DELAY 后由 tick 发出。
    std::thread::sleep(ACK_DELAY);
    nodes.get_mut(&SERVER).unwrap().tick();
    assert_eq!(relay(&mut nodes), 1);

    // 关闭请求在发送缓冲排空后才发 FIN；被动方由核心自动完成关闭。
    nodes.get_mut(&CLIENT).unwrap().close(client).unwrap();
    relay(&mut nodes);
    assert_eq!(nodes[&SERVER].state(server).unwrap(), TcpState::Closed);
    assert_eq!(nodes[&CLIENT].state(client).unwrap(), TcpState::Closed);
}

fn packet(src: Ipv4Addr, dst: Ipv4Addr, ttl: u8) -> Vec<u8> {
    Ipv4PacketBuilder::new(src, dst, IpProtocol::Tcp).with_ttl(ttl).build(b"payload").unwrap()
}

#[test]
fn forward_decrements_ttl_and_matches_full_checksum() {
    for ttl in [2u8, 64, 128, 255] {
        let mut bytes = packet(CLIENT, SERVER, ttl);
        assert_eq!(forward(&mut bytes, CLIENT), Ok(SERVER));
        assert_eq!(bytes[8], ttl - 1);
        let incremental = u16::from_be_bytes([bytes[10], bytes[11]]);
        bytes[10..12].fill(0);
        assert_eq!(incremental, internet_checksum(&bytes[..20]), "ttl {ttl}");
    }
}

#[test]
fn forward_rejects_spoofed_expired_and_corrupt_packets() {
    let mut spoofed = packet(SERVER, CLIENT, 64);
    assert_eq!(forward(&mut spoofed, CLIENT), Err(ForwardError::Spoofed { src: SERVER, lease: CLIENT }));

    let mut expired = packet(CLIENT, SERVER, 1);
    assert_eq!(forward(&mut expired, CLIENT), Err(ForwardError::TtlExpired));

    let mut corrupt = packet(CLIENT, SERVER, 64);
    corrupt[15] ^= 1;
    assert_eq!(forward(&mut corrupt, CLIENT), Err(ForwardError::BadChecksum));

    let mut truncated = packet(CLIENT, SERVER, 64);
    truncated.pop();
    assert_eq!(forward(&mut truncated, CLIENT), Err(ForwardError::Malformed));
}

#[test]
fn overlay_mtu_carries_a_whole_frame_in_one_segment() {
    let mut nodes = HashMap::from([(SERVER, overlay_node(SERVER, 1)), (CLIENT, overlay_node(CLIENT, 2))]);
    let (client, server) = connected(&mut nodes);
    let frame = vec![0x42u8; 60_000];
    nodes.get_mut(&CLIENT).unwrap().send(client, &frame).unwrap();
    // 1 个数据段；ACK 延迟，本轮不出现。
    assert_eq!(relay(&mut nodes), 1);
    assert_eq!(nodes.get_mut(&SERVER).unwrap().recv(server, 65536).unwrap().unwrap(), frame);
}

#[test]
fn gateway_icmp_unreachable_aborts_the_quoted_connection() {
    let mut nodes = HashMap::from([(SERVER, overlay_node(SERVER, 1)), (CLIENT, overlay_node(CLIENT, 2))]);
    let (_client, server) = connected(&mut nodes);

    // 客户端离开覆盖网络；服务端发给它的包由中继引用，回送主机不可达。
    nodes.get_mut(&SERVER).unwrap().send(server, b"presence").unwrap();
    let mut to_client = nodes.get_mut(&SERVER).unwrap().next_packet().unwrap();
    forward(&mut to_client, SERVER).unwrap();

    // 其他节点冒充网关以外的来源：忽略。
    let mut forged = host_unreachable(GATEWAY, &to_client).unwrap();
    forged[12..16].copy_from_slice(&CLIENT.octets());
    let header_sum = internet_checksum(&{ let mut h = forged[..20].to_vec(); h[10..12].fill(0); h });
    forged[10..12].copy_from_slice(&header_sum.to_be_bytes());
    nodes.get_mut(&SERVER).unwrap().input(&forged);
    assert_eq!(nodes[&SERVER].state(server).unwrap(), TcpState::Established);

    let icmp = host_unreachable(GATEWAY, &to_client).unwrap();
    assert_eq!(&icmp[16..20], &SERVER.octets(), "发回原始包的源地址");
    nodes.get_mut(&SERVER).unwrap().input(&icmp);
    assert_eq!(nodes[&SERVER].state(server).unwrap(), TcpState::Closed);
}
