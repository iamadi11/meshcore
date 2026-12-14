//! LAN discovery: a member that joined with a ticket carrying *no addresses* finds the inviter
//! through UDP multicast beacons alone. Uses a test-specific multicast port.
#![allow(clippy::unwrap_used)]
use meshcore::proto::{Role, Ticket, Value};
use meshcore::{Config, Node};
use std::time::Duration;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn joins_via_lan_beacons_without_addresses() {
    let lan_port = 47_000 + (std::process::id() % 1000) as u16;
    let cfg = || Config {
        listen_tcp: Some("0.0.0.0:0".into()),
        lan: true,
        lan_port,
        ..Config::default()
    };
    let a = Node::open(cfg()).await.unwrap();
    let b = Node::open(cfg()).await.unwrap();
    let ws = a.create_workspace("lan").unwrap();
    a.put(
        &ws,
        "t",
        "1",
        vec![("title".into(), Value::text("hello lan"))],
    )
    .unwrap();
    a.invite(&ws, b.peer_id(), Role::Writer).unwrap();
    b.join(&Ticket {
        ws,
        peer: a.peer_id(),
        addrs: vec![],
    })
    .unwrap();
    let mut ok = false;
    for _ in 0..300 {
        if b.workspaces().contains(&ws)
            && a.canonical_state(&ws).unwrap() == b.canonical_state(&ws).unwrap()
        {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ok, "B did not discover A over LAN multicast within 30 s");
}
