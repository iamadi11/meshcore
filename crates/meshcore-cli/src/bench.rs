//! Local benchmarks (`meshcore bench [N]`). Reports measurements; sets no targets.
use meshcore::proto::{Body, Identity, Op, SignedOp, Value, WorkspaceId};
use meshcore::{Config, Node};
use meshcore_engine::Workspace;
use std::time::{Duration, Instant};

fn rate(n: usize, d: Duration) -> String {
    format!(
        "{:>10.0} ops/s ({:.3} s for {n})",
        n as f64 / d.as_secs_f64(),
        d.as_secs_f64()
    )
}

pub async fn run(n: usize) {
    println!("meshcore bench: N = {n} (release build recommended)");
    // 1. Engine: sign + ingest local record ops.
    let id = Identity::from_secret(&[1; 32]);
    let nonce = [1; 16];
    let wsid = WorkspaceId::derive(&id.peer_id(), &nonce);
    let mut w = Workspace::new(wsid);
    let g = Op {
        ws: wsid,
        author: id.peer_id(),
        seq: 1,
        deps: vec![],
        ts: 1 << 40,
        body: Body::Genesis {
            name: "b".into(),
            nonce,
        },
    };
    w.ingest(SignedOp::sign(&id, g).expect("sign"), 1 << 30)
        .expect("genesis");
    let t = Instant::now();
    for i in 0..n {
        let body = Body::RecPut {
            coll: "c".into(),
            id: format!("r{}", i % 1000),
            fields: vec![("v".into(), Value::Int(i as i64))],
        };
        let op = w.prepare(id.peer_id(), body, (1 << 30) + i as u64);
        w.ingest(SignedOp::sign(&id, op).expect("sign"), 1 << 31)
            .expect("ingest");
    }
    println!("engine sign+ingest            {}", rate(n, t.elapsed()));
    let ops: Vec<Vec<u8>> = w.ops().map(|o| o.encode()).collect();
    // 2. Decode + verify + ingest into a fresh replica (what a joining peer does).
    let t = Instant::now();
    let mut fresh = Workspace::new(wsid);
    for b in &ops {
        fresh
            .ingest(SignedOp::decode(b).expect("decode"), 1 << 31)
            .expect("ingest");
    }
    println!(
        "decode+verify+ingest          {}",
        rate(ops.len(), t.elapsed())
    );
    // 3. Materialise from scratch.
    fresh.invalidate_state();
    let t = Instant::now();
    let _ = fresh.state();
    println!(
        "materialise from scratch      {}",
        rate(ops.len(), t.elapsed())
    );
    // 4. SQLite append (batches of 256) and reload.
    let dir = std::env::temp_dir().join(format!("mc-bench-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("dir");
    let mut store = meshcore_store::Store::open(&dir.join("b.db")).expect("store");
    let all: Vec<SignedOp> = w.ops().map(|o| (**o).clone()).collect();
    let t = Instant::now();
    for chunk in all.chunks(256) {
        store.append_ops(&wsid, chunk.iter()).expect("append");
    }
    println!(
        "sqlite append (batch 256)     {}",
        rate(all.len(), t.elapsed())
    );
    let t = Instant::now();
    let loaded = store.load_ops(&wsid).expect("load");
    println!(
        "sqlite load                   {}",
        rate(loaded.len(), t.elapsed())
    );
    // 5. Network sync of the whole log to a fresh peer over loopback TCP.
    let a = Node::open(Config {
        data_dir: Some(dir.join("node-a")),
        listen_tcp: Some("127.0.0.1:0".into()),
        ..Config::default()
    })
    .await
    .expect("node a");
    let b = Node::open(Config::default()).await.expect("node b");
    let ws = a.create_workspace("bench").expect("ws");
    let m = n.min(20_000);
    let t = Instant::now();
    for i in 0..m {
        a.put(
            &ws,
            "c",
            &format!("r{}", i % 1000),
            vec![("v".into(), Value::Int(i as i64))],
        )
        .expect("put");
    }
    println!("node put (sqlite FULL sync)   {}", rate(m, t.elapsed()));
    let ticket = a
        .invite(&ws, b.peer_id(), meshcore::proto::Role::Reader)
        .expect("invite");
    let t = Instant::now();
    b.join(&ticket).expect("join");
    let target = a.op_count(&ws).expect("count");
    loop {
        if b.workspaces().contains(&ws) && b.op_count(&ws).unwrap_or(0) >= target {
            break;
        }
        if t.elapsed() > Duration::from_secs(300) {
            println!("sync: TIMEOUT");
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    println!(
        "tcp sync to fresh peer        {}",
        rate(target, t.elapsed())
    );
    a.shutdown();
    std::fs::remove_dir_all(dir).ok();
}
