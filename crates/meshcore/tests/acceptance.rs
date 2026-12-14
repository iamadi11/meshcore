//! Phase 5 minimum acceptance demonstration (two independent native peers over TCP).
#![allow(clippy::unwrap_used, clippy::expect_used)]
use meshcore::proto::{Role, Value};
use meshcore::{Config, Event, Node};
use std::path::PathBuf;
use std::time::Duration;

async fn wait_for(what: &str, mut f: impl FnMut() -> bool) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for: {what}");
}

fn tmpdir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "mc-accept-{name}-{}-{}",
        std::process::id(),
        meshcore::proto::crypto::random_bytes::<4>()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn cfg(dir: &std::path::Path, listen: &str) -> Config {
    Config {
        data_dir: Some(dir.to_path_buf()),
        listen_tcp: Some(listen.into()),
        ..Config::default()
    }
}

async fn open_retry(c: Config) -> Node {
    for _ in 0..100 {
        match Node::open(c.clone()).await {
            Ok(n) => return n,
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
    panic!("could not reopen node");
}

fn title(n: &Node, ws: &meshcore::proto::WorkspaceId, id: &str) -> Option<Value> {
    n.get(ws, "tasks", id)
        .unwrap()
        .and_then(|r| r.fields.get("title").cloned())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_peers_offline_edit_restart_converge() {
    let (da, db) = (tmpdir("a"), tmpdir("b"));
    let a = Node::open(cfg(&da, "127.0.0.1:0")).await.unwrap();
    let a_listen = a.listen_addrs()[0].clone();
    let a_port = a_listen.rsplit(':').next().unwrap().to_owned();
    let b = Node::open(cfg(&db, "127.0.0.1:0")).await.unwrap();
    let (pa, pb) = (a.peer_id(), b.peer_id());

    // 1. Shared workspace via invitation ticket (no server: B dials A directly).
    let ws = a.create_workspace("demo").unwrap();
    a.put(
        &ws,
        "tasks",
        "t1",
        vec![("title".into(), Value::text("from A"))],
    )
    .unwrap();
    let ticket = a.invite(&ws, pb, Role::Writer).unwrap();
    assert!(ticket
        .addrs
        .iter()
        .any(|x| x.starts_with("tcp://127.0.0.1:")));
    b.join(&ticket).unwrap();
    wait_for("B joins and receives A's data", || {
        b.get(&ws, "tasks", "t1").ok().flatten().is_some()
    })
    .await;
    assert_eq!(b.role(&ws, &pb).unwrap(), Role::Writer);

    // 2. Both modify while connected; live propagation both ways.
    b.put(
        &ws,
        "tasks",
        "t2",
        vec![("title".into(), Value::text("from B"))],
    )
    .unwrap();
    a.text_insert(&ws, "pages", "p", "body", 0, "Hello")
        .unwrap();
    wait_for("A sees B's task", || title(&a, &ws, "t2").is_some()).await;
    wait_for("B sees A's text", || {
        b.text(&ws, "pages", "p", "body").unwrap().as_deref() == Some("Hello")
    })
    .await;

    // 3. Disconnect both (process-level shutdown), keep editing offline independently.
    a.shutdown();
    b.shutdown();
    drop(a);
    drop(b);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let b = open_retry(cfg(&db, "127.0.0.1:0")).await; // A is down: B is offline
    assert_eq!(
        title(&b, &ws, "t1"),
        Some(Value::text("from A")),
        "B recovered persisted data after restart"
    );
    b.put(
        &ws,
        "tasks",
        "t1",
        vec![("title".into(), Value::text("B offline edit"))],
    )
    .unwrap();
    b.text_insert(&ws, "pages", "p", "body", 5, " from B")
        .unwrap();
    // 4. Restart A on the same port (B's remembered target) after its own offline edits.
    let a = open_retry(cfg(&da, &format!("127.0.0.1:{a_port}"))).await;
    assert_eq!(a.peer_id(), pa, "identity persisted");
    a.put(
        &ws,
        "tasks",
        "t3",
        vec![("title".into(), Value::text("A offline edit"))],
    )
    .unwrap();
    a.text_insert(&ws, "pages", "p", "body", 0, ">> ").unwrap();

    // 5. B reconnects automatically (backoff) and both converge.
    wait_for("reconnect + convergence", || {
        a.canonical_state(&ws).unwrap() == b.canonical_state(&ws).unwrap()
            && title(&a, &ws, "t3").is_some()
            && title(&a, &ws, "t1") == Some(Value::text("B offline edit"))
    })
    .await;
    assert_eq!(
        a.text(&ws, "pages", "p", "body").unwrap().as_deref(),
        Some(">> Hello from B")
    );

    // 6. Duplicate delivery does not corrupt state: replay A's whole log into B again.
    let before = b.canonical_state(&ws).unwrap();
    let n_before = b.op_count(&ws).unwrap();
    let all = a.history(&ws, 10_000).unwrap();
    {
        let st_ops: Vec<_> = all.iter().rev().map(|o| (**o).clone()).collect();
        for o in st_ops {
            let _ = b.ingest_for_test(&ws, o);
        }
    }
    assert_eq!(b.canonical_state(&ws).unwrap(), before);
    assert_eq!(b.op_count(&ws).unwrap(), n_before);

    // 7. Unauthorised peer: connects fine, but cannot sync or write.
    let c = Node::open(Config::default()).await.unwrap();
    let mut events = c.subscribe();
    c.join(&meshcore::proto::Ticket {
        ws,
        peer: pa,
        addrs: a.listen_addrs(),
    })
    .unwrap();
    let got_not_member = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(Event::RemoteError { code, .. }) = events.recv().await {
                if code == "not_member" {
                    return true;
                }
            }
        }
    })
    .await
    .unwrap_or(false);
    assert!(got_not_member, "non-member must be refused");
    assert!(
        c.workspaces().is_empty(),
        "non-member received no workspace data"
    );

    // 8. Restart both again: everything persisted.
    let final_state = a.canonical_state(&ws).unwrap();
    a.shutdown();
    b.shutdown();
    drop((a, b));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let a2 = open_retry(cfg(&da, "127.0.0.1:0")).await;
    let b2 = open_retry(cfg(&db, "127.0.0.1:0")).await;
    assert_eq!(a2.canonical_state(&ws).unwrap(), final_state);
    assert_eq!(b2.canonical_state(&ws).unwrap(), final_state);
    std::fs::remove_dir_all(da).ok();
    std::fs::remove_dir_all(db).ok();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn security_revoked_writer_is_cut_off_and_blob_transfer() {
    let a = Node::open(Config {
        listen_tcp: Some("127.0.0.1:0".into()),
        ..Config::default()
    })
    .await
    .unwrap();
    let b = Node::open(Config::default()).await.unwrap();
    let ws = a.create_workspace("w").unwrap();
    let data: Vec<u8> = (0..600_000u32).map(|i| (i % 251) as u8).collect();
    let h = a.blob_put(&ws, &data).unwrap();
    b.join(&a.invite(&ws, b.peer_id(), Role::Writer).unwrap())
        .unwrap();
    wait_for("join", || {
        b.workspaces().contains(&ws) && b.role(&ws, &b.peer_id()).unwrap() == Role::Writer
    })
    .await;
    // Blob: chunked transfer + hash verification.
    let n = b
        .blob_fetch(&ws, &h, Duration::from_secs(10))
        .await
        .unwrap();
    assert_eq!(n, data.len());
    assert_eq!(b.blob_get(&ws, &h).unwrap().unwrap(), data);
    // Revoke: B's subsequent writes fail locally once it learns; A stops serving B.
    a.set_role(&ws, b.peer_id(), Role::None).unwrap();
    wait_for("B learns revocation", || {
        b.role(&ws, &b.peer_id()).unwrap() == Role::None
    })
    .await;
    assert!(matches!(
        b.put(&ws, "x", "y", vec![("f".into(), Value::Int(1))]),
        Err(meshcore::Error::NotAuthorized(_))
    ));
    let fresh_hash = a.blob_put(&ws, b"secret after revocation").unwrap();
    assert!(
        b.blob_fetch(&ws, &fresh_hash, Duration::from_secs(3))
            .await
            .is_err(),
        "revoked peer cannot fetch blobs"
    );
}
