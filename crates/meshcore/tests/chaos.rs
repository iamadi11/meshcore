//! Chaos: sync through a fault-injecting TCP proxy (latency, resets after random byte counts,
//! bit flips). Sessions die repeatedly; reconnect + idempotent sync must still converge.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use meshcore::proto::{Role, Value};
use meshcore::{Config, Node};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

struct Rng(AtomicU64);
impl Rng {
    fn next(&self) -> u64 {
        let mut x = self.0.load(Ordering::Relaxed);
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0.store(x, Ordering::Relaxed);
        x
    }
}

#[derive(Default)]
struct Stats {
    conns: AtomicU64,
    resets: AtomicU64,
    flips: AtomicU64,
}

async fn pump(
    mut r: tokio::net::tcp::OwnedReadHalf,
    mut w: tokio::net::tcp::OwnedWriteHalf,
    rng: Arc<Rng>,
    stats: Arc<Stats>,
    budget: u64,
) {
    let mut buf = vec![0u8; 4096];
    let mut sent = 0u64;
    loop {
        let n = match r.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => n,
        };
        tokio::time::sleep(Duration::from_millis(rng.next() % 5)).await; // latency/jitter
        if rng.next() % 400 == 0 {
            let i = (rng.next() as usize) % n;
            buf[i] ^= 0x40; // corruption: Noise must reject, session must restart
            stats.flips.fetch_add(1, Ordering::Relaxed);
        }
        sent += n as u64;
        if sent > budget {
            let cut = n - ((sent - budget) as usize).min(n); // partial transfer, then reset
            let _ = w.write_all(&buf[..cut]).await;
            stats.resets.fetch_add(1, Ordering::Relaxed);
            return;
        }
        if w.write_all(&buf[..n]).await.is_err() {
            return;
        }
    }
}

async fn proxy(listen: TcpListener, upstream: String, rng: Arc<Rng>, stats: Arc<Stats>) {
    loop {
        let Ok((down, _)) = listen.accept().await else {
            return;
        };
        let Ok(up) = TcpStream::connect(&upstream).await else {
            continue;
        };
        stats.conns.fetch_add(1, Ordering::Relaxed);
        let budget = 2_000 + rng.next() % 60_000;
        let (dr, dw) = down.into_split();
        let (ur, uw) = up.into_split();
        tokio::spawn(pump(dr, uw, rng.clone(), stats.clone(), budget));
        tokio::spawn(pump(ur, dw, rng.clone(), stats.clone(), budget));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn converges_through_resets_corruption_and_latency() {
    let seed = std::env::var("CHAOS_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0x5eed_1234_u64);
    eprintln!("chaos seed = {seed} (set CHAOS_SEED to reproduce)");
    let rng = Arc::new(Rng(AtomicU64::new(seed)));
    let stats = Arc::new(Stats::default());
    let a = Node::open(Config {
        listen_tcp: Some("127.0.0.1:0".into()),
        ..Config::default()
    })
    .await
    .unwrap();
    let b = Node::open(Config::default()).await.unwrap();
    let upstream = a.listen_addrs()[0].trim_start_matches("tcp://").to_owned();
    let pl = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let paddr = format!("tcp://{}", pl.local_addr().unwrap());
    tokio::spawn(proxy(pl, upstream, rng.clone(), stats.clone()));

    let ws = a.create_workspace("chaos").unwrap();
    for i in 0..1500 {
        a.put(
            &ws,
            "c",
            &format!("r{}", i % 300),
            vec![
                ("v".into(), Value::Int(i)),
                ("pad".into(), Value::text("x".repeat(40))),
            ],
        )
        .unwrap();
    }
    a.invite(&ws, b.peer_id(), Role::Writer).unwrap();
    b.join(&meshcore::proto::Ticket {
        ws,
        peer: a.peer_id(),
        addrs: vec![paddr],
    })
    .unwrap();
    // Concurrent writes on both sides while the link keeps failing.
    let (a2, b2) = (a.clone(), b.clone());
    let wa = tokio::spawn(async move {
        for i in 0..200 {
            a2.text_insert(&ws, "d", "doc", "body", 0, "a").unwrap();
            if i % 20 == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    });
    let wb = tokio::spawn(async move {
        for _ in 0..1200 {
            if b2
                .role(&ws, &b2.peer_id())
                .map(|r| r == Role::Writer)
                .unwrap_or(false)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        for i in 0..200 {
            b2.put(
                &ws,
                "fromb",
                &format!("k{i}"),
                vec![("i".into(), Value::Int(i))],
            )
            .unwrap();
            if i % 20 == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    });
    wa.await.unwrap();
    wb.await.unwrap();
    let mut converged = false;
    for _ in 0..1200 {
        if b.workspaces().contains(&ws)
            && a.canonical_state(&ws).unwrap() == b.canonical_state(&ws).unwrap()
            && b.list(&ws, "fromb").unwrap().len() == 200
        {
            converged = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let (c, r, f) = (
        stats.conns.load(Ordering::Relaxed),
        stats.resets.load(Ordering::Relaxed),
        stats.flips.load(Ordering::Relaxed),
    );
    eprintln!("proxy: {c} connections, {r} resets, {f} bit flips");
    assert!(
        converged,
        "did not converge (connections={c}, resets={r}, flips={f})"
    );
    assert!(r >= 3, "chaos too mild to be meaningful: only {r} resets");
    assert_eq!(a.text(&ws, "d", "doc", "body").unwrap().unwrap().len(), 200);
}
