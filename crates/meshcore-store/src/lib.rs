//! MeshCore local persistence (SQLite): signed op log in topological order per workspace,
//! content-addressed blobs, peer addresses, small key/value metadata.
//!
//! The op log is the source of truth for local state; everything else is derivable or
//! re-fetchable. Every append is a single transaction (durable with WAL + synchronous=FULL).
#![forbid(unsafe_code)]

use meshcore_proto::{OpId, PeerId, SignedOp, WorkspaceId};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

/// Current schema version (`PRAGMA user_version`).
pub const SCHEMA_VERSION: i64 = 1;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("database schema version {0} is newer than supported {SCHEMA_VERSION}")]
    TooNew(i64),
    #[error("corrupt row: {0}")]
    Corrupt(String),
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// A known address for a peer in a workspace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PeerAddr {
    pub peer: PeerId,
    pub addr: String,
    pub last_ok_ms: Option<i64>,
}

#[derive(Debug)]
pub struct Store {
    conn: Connection,
}

const MIGRATIONS: &[&str] = &[
    // v1
    "CREATE TABLE workspaces(ws BLOB PRIMARY KEY, added_ms INTEGER NOT NULL);
     CREATE TABLE ops(rowid_ INTEGER PRIMARY KEY AUTOINCREMENT, ws BLOB NOT NULL, opid BLOB NOT NULL UNIQUE, signed BLOB NOT NULL);
     CREATE INDEX ops_ws ON ops(ws, rowid_);
     CREATE TABLE blobs(hash BLOB PRIMARY KEY, data BLOB NOT NULL);
     CREATE TABLE blob_ws(ws BLOB NOT NULL, hash BLOB NOT NULL, PRIMARY KEY(ws, hash));
     CREATE TABLE peers(ws BLOB NOT NULL, peer BLOB NOT NULL, addr TEXT NOT NULL, last_ok_ms INTEGER, PRIMARY KEY(ws, peer, addr));
     CREATE TABLE kv(key TEXT PRIMARY KEY, value BLOB NOT NULL);",
];

impl Store {
    pub fn open(path: &Path) -> Result<Store> {
        Self::init(Connection::open(path)?)
    }
    pub fn open_in_memory() -> Result<Store> {
        Self::init(Connection::open_in_memory()?)
    }
    fn init(conn: Connection) -> Result<Store> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let mut s = Store { conn };
        s.migrate()?;
        Ok(s)
    }
    fn migrate(&mut self) -> Result<()> {
        let v: i64 = self
            .conn
            .pragma_query_value(None, "user_version", |r| r.get(0))?;
        if v > SCHEMA_VERSION {
            return Err(StoreError::TooNew(v));
        }
        for (i, m) in MIGRATIONS.iter().enumerate().skip(v as usize) {
            let tx = self.conn.transaction()?;
            tx.execute_batch(m)?;
            tx.pragma_update(None, "user_version", (i + 1) as i64)?;
            tx.commit()?;
        }
        Ok(())
    }

    pub fn schema_version(&self) -> Result<i64> {
        Ok(self
            .conn
            .pragma_query_value(None, "user_version", |r| r.get(0))?)
    }

    pub fn add_workspace(&self, ws: &WorkspaceId, now_ms: i64) -> Result<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO workspaces(ws, added_ms) VALUES (?1, ?2)",
            params![&ws.0[..], now_ms],
        )?;
        Ok(())
    }

    pub fn workspaces(&self) -> Result<Vec<WorkspaceId>> {
        let mut st = self
            .conn
            .prepare("SELECT ws FROM workspaces ORDER BY added_ms, ws")?;
        let rows = st.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| {
            WorkspaceId::from_slice(&b?).ok_or_else(|| StoreError::Corrupt("workspace id".into()))
        })
        .collect()
    }

    /// Append ops (already validated, in topological order) atomically. Duplicates are ignored.
    pub fn append_ops<'a>(
        &mut self,
        ws: &WorkspaceId,
        ops: impl IntoIterator<Item = &'a SignedOp>,
    ) -> Result<usize> {
        let tx = self.conn.transaction()?;
        let mut n = 0;
        {
            let mut st = tx.prepare_cached(
                "INSERT OR IGNORE INTO ops(ws, opid, signed) VALUES (?1, ?2, ?3)",
            )?;
            for o in ops {
                n += st.execute(params![&ws.0[..], &o.id.0[..], o.encode()])?;
            }
        }
        tx.commit()?;
        Ok(n)
    }

    /// Encoded signed ops of a workspace in append (topological) order.
    pub fn load_ops(&self, ws: &WorkspaceId) -> Result<Vec<Vec<u8>>> {
        let mut st = self
            .conn
            .prepare("SELECT signed FROM ops WHERE ws = ?1 ORDER BY rowid_")?;
        let rows = st.query_map(params![&ws.0[..]], |r| r.get::<_, Vec<u8>>(0))?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    pub fn op_count(&self, ws: &WorkspaceId) -> Result<u64> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*) FROM ops WHERE ws = ?1",
            params![&ws.0[..]],
            |r| r.get::<_, i64>(0),
        )? as u64)
    }

    pub fn has_op(&self, id: &OpId) -> Result<bool> {
        Ok(self
            .conn
            .query_row(
                "SELECT 1 FROM ops WHERE opid = ?1",
                params![&id.0[..]],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    /// Store a blob (caller has verified `hash = BLAKE3(data)`) and associate it with `ws`.
    pub fn put_blob(&mut self, ws: &WorkspaceId, hash: &[u8; 32], data: &[u8]) -> Result<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO blobs(hash, data) VALUES (?1, ?2)",
            params![&hash[..], data],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO blob_ws(ws, hash) VALUES (?1, ?2)",
            params![&ws.0[..], &hash[..]],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn get_blob(&self, hash: &[u8; 32]) -> Result<Option<Vec<u8>>> {
        Ok(self
            .conn
            .query_row(
                "SELECT data FROM blobs WHERE hash = ?1",
                params![&hash[..]],
                |r| r.get(0),
            )
            .optional()?)
    }

    /// Blob bytes only if associated with `ws` (protocol §4.6 access rule).
    pub fn get_blob_for(&self, ws: &WorkspaceId, hash: &[u8; 32]) -> Result<Option<Vec<u8>>> {
        Ok(self
            .conn
            .query_row(
                "SELECT b.data FROM blobs b JOIN blob_ws w ON w.hash = b.hash WHERE w.ws = ?1 AND b.hash = ?2",
                params![&ws.0[..], &hash[..]],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn add_peer_addr(&self, ws: &WorkspaceId, peer: &PeerId, addr: &str) -> Result<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO peers(ws, peer, addr) VALUES (?1, ?2, ?3)",
            params![&ws.0[..], &peer.0[..], addr],
        )?;
        Ok(())
    }

    pub fn mark_peer_ok(&self, peer: &PeerId, addr: &str, now_ms: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE peers SET last_ok_ms = ?3 WHERE peer = ?1 AND addr = ?2",
            params![&peer.0[..], addr, now_ms],
        )?;
        Ok(())
    }

    pub fn peer_addrs(&self, ws: &WorkspaceId) -> Result<Vec<PeerAddr>> {
        let mut st = self.conn.prepare(
            "SELECT peer, addr, last_ok_ms FROM peers WHERE ws = ?1 ORDER BY last_ok_ms DESC",
        )?;
        let rows = st.query_map(params![&ws.0[..]], |r| {
            Ok((
                r.get::<_, Vec<u8>>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
            ))
        })?;
        rows.map(|r| {
            let (p, addr, last_ok_ms) = r?;
            Ok(PeerAddr {
                peer: PeerId::from_slice(&p)
                    .ok_or_else(|| StoreError::Corrupt("peer id".into()))?,
                addr,
                last_ok_ms,
            })
        })
        .collect()
    }

    pub fn kv_get(&self, key: &str) -> Result<Option<Vec<u8>>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM kv WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()?)
    }
    pub fn kv_set(&self, key: &str, value: &[u8]) -> Result<()> {
        self.conn.execute("INSERT INTO kv(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![key, value])?;
        Ok(())
    }
    pub fn kv_delete(&self, key: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM kv WHERE key = ?1", params![key])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use meshcore_proto::{Body, Identity, Op};

    fn genesis() -> SignedOp {
        let id = Identity::from_secret(&[1; 32]);
        let nonce = [2; 16];
        let ws = WorkspaceId::derive(&id.peer_id(), &nonce);
        SignedOp::sign(
            &id,
            Op {
                ws,
                author: id.peer_id(),
                seq: 1,
                deps: vec![],
                ts: 1024,
                body: Body::Genesis {
                    name: "x".into(),
                    nonce,
                },
            },
        )
        .expect("sign")
    }

    #[test]
    fn persist_and_reopen() {
        let dir = std::env::temp_dir().join(format!("mc-store-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("t.db");
        let g = genesis();
        {
            let mut s = Store::open(&path).expect("open");
            s.add_workspace(&g.op.ws, 1).expect("ws");
            assert_eq!(s.append_ops(&g.op.ws, [&g]).expect("append"), 1);
            assert_eq!(
                s.append_ops(&g.op.ws, [&g]).expect("dup"),
                0,
                "duplicates ignored"
            );
            s.put_blob(&g.op.ws, &[9; 32], b"data").expect("blob");
        }
        let s = Store::open(&path).expect("reopen");
        assert_eq!(s.schema_version().expect("v"), SCHEMA_VERSION);
        assert_eq!(s.workspaces().expect("ws"), vec![g.op.ws]);
        let ops = s.load_ops(&g.op.ws).expect("load");
        assert_eq!(SignedOp::decode(&ops[0]).expect("decode"), g);
        assert_eq!(
            s.get_blob_for(&g.op.ws, &[9; 32]).expect("b"),
            Some(b"data".to_vec())
        );
        assert_eq!(
            s.get_blob_for(&WorkspaceId([0; 32]), &[9; 32]).expect("b"),
            None,
            "blob scoped to workspace"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rejects_newer_schema() {
        let dir = std::env::temp_dir().join(format!("mc-store-new-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("t.db");
        {
            let c = Connection::open(&path).expect("c");
            c.pragma_update(None, "user_version", 99).expect("pragma");
        }
        assert!(matches!(Store::open(&path), Err(StoreError::TooNew(99))));
        std::fs::remove_dir_all(&dir).ok();
    }
}
