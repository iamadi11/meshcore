//! Independent OS processes: join, sync, crash (SIGKILL) one peer mid-session, keep editing,
//! restart it, and verify convergence and durability.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use serde_json::{json, Value as J};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

struct Proc {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<J>,
    next: u64,
    ready: J,
}

impl Proc {
    fn start(args: &[&str]) -> Proc {
        let mut child = Command::new(env!("CARGO_BIN_EXE_meshcore"))
            .args(args)
            .arg("run")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn meshcore");
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(j) = serde_json::from_str::<J>(&line) {
                    if tx.send(j).is_err() {
                        return;
                    }
                }
            }
        });
        let ready = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("ready line");
        assert!(ready.get("ready").is_some(), "{ready}");
        Proc {
            child,
            stdin,
            rx,
            next: 1,
            ready: ready["ready"].clone(),
        }
    }
    fn call(&mut self, method: &str, args: J) -> J {
        let j = self.raw(method, args);
        assert!(j.get("error").is_none(), "{method} failed: {j}");
        j["result"].clone()
    }
    /// Like `call` but returns `null` on error (for polling).
    fn poll(&mut self, method: &str, args: J) -> J {
        self.raw(method, args)["result"].clone()
    }
    fn raw(&mut self, method: &str, args: J) -> J {
        self.next += 1;
        let id = self.next;
        writeln!(
            self.stdin,
            "{}",
            json!({ "method": method, "args": args, "id": id })
        )
        .unwrap();
        self.stdin.flush().unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            if let Ok(j) = self.rx.recv_timeout(Duration::from_millis(100)) {
                if j.get("id") == Some(&json!(id)) {
                    return j;
                }
            }
        }
        panic!("no reply to {method}");
    }
    fn wait(&mut self, what: &str, mut f: impl FnMut(&mut Proc) -> bool) {
        for _ in 0..150 {
            if f(self) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("timed out: {what}");
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn two_processes_crash_restart_converge() {
    let base = std::env::temp_dir().join(format!("mc-mp-{}", std::process::id()));
    let (da, db) = (base.join("a"), base.join("b"));
    let (da, db) = (
        da.to_str().unwrap().to_owned(),
        db.to_str().unwrap().to_owned(),
    );
    let mut a = Proc::start(&["--data", &da, "--listen", "127.0.0.1:0"]);
    let mut b = Proc::start(&["--data", &db]);
    let pb = b.call("peer_id", json!({}))["peer_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let ws = a.call("create_workspace", json!({"name": "mp"}))["ws"]
        .as_str()
        .unwrap()
        .to_owned();
    a.call(
        "put",
        json!({"ws": ws, "coll": "tasks", "id": "t1", "fields": {"title": "A1", "n": 1}}),
    );
    let ticket = a.call("invite", json!({"ws": ws, "peer": pb, "role": "writer"}))["ticket"]
        .as_str()
        .unwrap()
        .to_owned();
    b.call("join", json!({"ticket": ticket}));
    let wsc = ws.clone();
    b.wait("B synced", |p| {
        !p.poll("get", json!({"ws": wsc, "coll": "tasks", "id": "t1"}))
            .is_null()
    });
    b.call(
        "put",
        json!({"ws": ws, "coll": "tasks", "id": "t2", "fields": {"title": "B1"}}),
    );
    let wsc = ws.clone();
    a.wait("A sees B", |p| {
        !p.poll("get", json!({"ws": wsc, "coll": "tasks", "id": "t2"}))
            .is_null()
    });

    // Crash B (SIGKILL), A keeps writing.
    b.child.kill().unwrap();
    b.child.wait().unwrap();
    drop(b);
    for i in 0..50 {
        a.call(
            "put",
            json!({"ws": ws, "coll": "tasks", "id": format!("a{i}"), "fields": {"i": i}}),
        );
    }
    a.call("text_insert", json!({"ws": ws, "coll": "pages", "id": "p", "field": "body", "pos": 0, "text": "while B was down"}));

    // Restart B: it recovers from disk, reconnects to A by itself, and catches up.
    let mut b = Proc::start(&["--data", &db]);
    let got = b.call("get", json!({"ws": ws, "coll": "tasks", "id": "t2"}));
    assert_eq!(
        got["fields"]["title"], "B1",
        "B's own write survived the crash"
    );
    let wsc = ws.clone();
    b.wait("B catches up after restart", |p| {
        p.poll("list", json!({"ws": wsc, "coll": "tasks"}))
            .as_array()
            .map(Vec::len)
            == Some(52)
    });
    let sa = a.call("state", json!({"ws": ws}));
    let wsc = ws.clone();
    b.wait("states equal", |p| {
        p.poll("state", json!({"ws": wsc})) == sa
    });
    assert_eq!(sa["texts"]["pages"]["p"]["body"], "while B was down");
    let st = a.call("status", json!({}));
    assert_eq!(st["connections"].as_array().unwrap().len(), 1, "{st}");
    let _ = a.ready.clone();
    std::fs::remove_dir_all(base).ok();
}
