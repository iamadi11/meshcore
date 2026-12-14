//! LAN discovery beacons over UDP multicast (spec §6). Beacons are unauthenticated hints.
use meshcore_proto::limits::MAX_BEACON_BYTES;
use meshcore_proto::Beacon;
use socket2::{Domain, Protocol, Socket, Type};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use tokio::net::UdpSocket;

pub const GROUP: Ipv4Addr = Ipv4Addr::new(239, 255, 42, 99);
pub const PORT: u16 = 7499;

/// Bind a multicast socket on `port` (shared with other local nodes via SO_REUSEADDR/PORT).
pub fn bind(port: u16) -> std::io::Result<UdpSocket> {
    let s = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    s.set_reuse_address(true)?;
    #[cfg(unix)]
    s.set_reuse_port(true)?;
    s.set_nonblocking(true)?;
    s.bind(&SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port)).into())?;
    s.join_multicast_v4(&GROUP, &Ipv4Addr::UNSPECIFIED)?;
    s.set_multicast_loop_v4(true)?;
    s.set_multicast_ttl_v4(1)?;
    UdpSocket::from_std(s.into())
}

pub async fn send(sock: &UdpSocket, beacon: &Beacon, port: u16) -> std::io::Result<()> {
    sock.send_to(&beacon.encode(), SocketAddrV4::new(GROUP, port))
        .await
        .map(|_| ())
}

/// Receive the next well-formed beacon (malformed datagrams are skipped).
pub async fn recv(sock: &UdpSocket) -> std::io::Result<(Beacon, SocketAddr)> {
    let mut buf = [0u8; MAX_BEACON_BYTES + 1];
    loop {
        let (n, from) = sock.recv_from(&mut buf).await?;
        if n > MAX_BEACON_BYTES {
            continue;
        }
        if let Ok(b) = Beacon::decode(&buf[..n]) {
            return Ok((b, from));
        }
    }
}
