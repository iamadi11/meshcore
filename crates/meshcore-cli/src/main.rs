//! `meshcore` — command-line MeshCore peer.
//!
//! ```text
//! meshcore [--data DIR] [--listen ADDR] [--ws-listen ADDR] [--advertise ADDR]... [--lan] [--connect ADDR]... <command>
//!   id                     print this node's peer id
//!   run                    run the node; read commands from stdin (JSON lines), print results/events
//!   call METHOD [JSON]     open the node offline, run one method, print the JSON result
//!   bench [N]              run local benchmarks
//! ```
//! REPL input: `{"method":"put","args":{...},"id":1}` or `method {json-args}` or `method`.
//! REPL output: one JSON object per line: `{"id":..,"result":..}`, `{"id":..,"error":{..}}`, `{"event":{..}}`.
#![forbid(unsafe_code)]

mod bench;

use meshcore::{Config, Node};
use serde_json::{json, Value as J};
use std::io::Write;
use std::path::PathBuf;
use tokio::io::{AsyncBufReadExt, BufReader};

struct Args {
    cfg: Config,
    connect: Vec<String>,
    cmd: Vec<String>,
}

fn usage() -> ! {
    eprintln!(
        "usage: meshcore [--data DIR] [--listen ADDR] [--ws-listen ADDR] [--advertise ADDR]... [--lan] [--connect ADDR]... <id|run|call METHOD [JSON]|bench [N]>"
    );
    std::process::exit(2)
}

fn parse() -> Args {
    let mut a = std::env::args().skip(1);
    let mut cfg = Config::default();
    let mut connect = vec![];
    let mut cmd = vec![];
    while let Some(x) = a.next() {
        let mut val = || a.next().unwrap_or_else(|| usage());
        match x.as_str() {
            "--data" => cfg.data_dir = Some(PathBuf::from(val())),
            "--listen" => cfg.listen_tcp = Some(val()),
            "--ws-listen" => cfg.listen_ws = Some(val()),
            "--advertise" => cfg.advertise.push(val()),
            "--lan" => cfg.lan = true,
            "--lan-port" => cfg.lan_port = val().parse().unwrap_or_else(|_| usage()),
            "--connect" => connect.push(val()),
            "-h" | "--help" => usage(),
            _ => {
                cmd.push(x);
                cmd.extend(a.by_ref());
                break;
            }
        }
    }
    if cmd.is_empty() {
        usage()
    }
    Args { cfg, connect, cmd }
}

fn out(j: &J) {
    let mut o = std::io::stdout().lock();
    let _ = writeln!(o, "{j}");
    let _ = o.flush();
}

fn err_json(e: &meshcore::Error) -> J {
    json!({ "code": e.code(), "message": e.to_string() })
}

fn parse_line(line: &str) -> Result<(String, J, J), String> {
    let line = line.trim();
    if line.starts_with('{') {
        let v: J = serde_json::from_str(line).map_err(|e| format!("invalid JSON: {e}"))?;
        let m = v
            .get("method")
            .and_then(J::as_str)
            .ok_or("missing 'method'")?
            .to_owned();
        Ok((
            m,
            v.get("args").cloned().unwrap_or(json!({})),
            v.get("id").cloned().unwrap_or(J::Null),
        ))
    } else {
        let (m, rest) = line.split_once(char::is_whitespace).unwrap_or((line, ""));
        let args = if rest.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(rest).map_err(|e| format!("invalid JSON args: {e}"))?
        };
        Ok((m.to_owned(), args, J::Null))
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();
    let args = parse();
    match args.cmd[0].as_str() {
        "bench" => {
            let n = args
                .cmd
                .get(1)
                .and_then(|s| s.parse().ok())
                .unwrap_or(20_000);
            bench::run(n).await;
        }
        "id" => {
            let mut cfg = args.cfg;
            cfg.listen_tcp = None;
            cfg.listen_ws = None;
            cfg.lan = false;
            match Node::open(cfg).await {
                Ok(n) => println!("{}", n.peer_id()),
                Err(e) => {
                    eprintln!("error: {e}");
                    std::process::exit(1)
                }
            }
        }
        "call" => {
            let Some(method) = args.cmd.get(1) else {
                usage()
            };
            let a: J = match args.cmd.get(2) {
                Some(s) => serde_json::from_str(s).unwrap_or_else(|e| {
                    eprintln!("invalid JSON args: {e}");
                    std::process::exit(2)
                }),
                None => json!({}),
            };
            let node = Node::open(args.cfg).await.unwrap_or_else(|e| {
                eprintln!("error: {e}");
                std::process::exit(1)
            });
            match node.call(method, a).await {
                Ok(r) => println!("{r}"),
                Err(e) => {
                    println!("{}", json!({ "error": err_json(&e) }));
                    std::process::exit(1)
                }
            }
        }
        "run" => run(args).await,
        _ => usage(),
    }
}

async fn run(args: Args) {
    let node = match Node::open(args.cfg).await {
        Ok(n) => n,
        Err(e) => {
            eprintln!("error: {e}");
            std::process::exit(1)
        }
    };
    let mut events = node.subscribe();
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(e) => out(&json!({ "event": e.to_json() })),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    out(&json!({ "event": { "type": "lagged", "missed": n } }))
                }
                Err(_) => return,
            }
        }
    });
    out(&json!({ "ready": { "peer_id": node.peer_id().to_hex(), "listen": node.listen_addrs() } }));
    for a in args.connect {
        let n = node.clone();
        tokio::spawn(async move {
            if let Err(e) = n.connect(&a, None, true).await {
                out(
                    &json!({ "event": { "type": "connect_failed", "addr": a, "error": e.to_string() } }),
                );
            }
        });
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        if line.trim() == "quit" {
            break;
        }
        match parse_line(&line) {
            Err(e) => out(&json!({ "error": { "code": "bad_args", "message": e } })),
            Ok((m, a, id)) => {
                let n = node.clone();
                // Run concurrently so slow calls (blob_fetch, connect) don't block the REPL;
                // results carry the request id.
                tokio::spawn(async move {
                    match n.call(&m, a).await {
                        Ok(r) => out(&json!({ "id": id, "result": r })),
                        Err(e) => out(&json!({ "id": id, "error": err_json(&e) })),
                    }
                });
            }
        }
    }
    node.shutdown();
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
}
