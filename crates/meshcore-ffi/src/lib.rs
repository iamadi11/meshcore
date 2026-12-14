//! MeshCore C ABI (see `include/meshcore.h` and `docs/development/api.md`).
//!
//! Design: an opaque `McNode` handle owns a Tokio runtime and a [`meshcore::Node`]. Every call
//! takes and returns UTF-8 JSON, using exactly the shared API contract, so bindings for other
//! languages (Swift, Kotlin, Python, …) only need string marshalling.
//!
//! Safety contract for callers:
//! - Strings passed in must be NUL-terminated UTF-8 and valid for the duration of the call.
//! - Every non-NULL `char*` returned by this library must be released with `mc_string_free`,
//!   exactly once, and never with the C `free`.
//! - `mc_node_close` must be called at most once per handle, after all other calls on that
//!   handle have returned. A handle may be used concurrently from several threads otherwise.
//! - Never call into this library from a thread that is itself running inside the handle's
//!   callbacks (there are none today) or from inside another Tokio runtime.
//!
//! No function unwinds across the ABI: panics are caught and reported as `internal` errors.
#![allow(unsafe_code)] // The C ABI is the only crate permitted to use `unsafe` (AGENTS.md rule 6).

use meshcore::{Config, Node};
use serde_json::{json, Value as J};
use std::ffi::{c_char, c_int, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tokio::sync::broadcast;

/// ABI version. Bumped on any incompatible change to `meshcore.h`.
pub const MC_ABI_VERSION: c_int = 1;

/// Opaque node handle.
pub struct McNode {
    rt: tokio::runtime::Runtime,
    node: Node,
    events: Mutex<broadcast::Receiver<meshcore::Event>>,
}

impl std::fmt::Debug for McNode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McNode")
            .field("peer", &self.node.peer_id().to_hex())
            .finish()
    }
}

fn err(code: &str, message: impl Into<String>) -> J {
    json!({ "error": { "code": code, "message": message.into() } })
}

/// Convert JSON to a heap C string owned by the caller. JSON produced by serde_json never
/// contains interior NUL bytes (they are escaped as `\u0000`), so this cannot fail.
fn to_c(v: &J) -> *mut c_char {
    match CString::new(v.to_string()) {
        Ok(s) => s.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}

/// Borrow a C string as `&str`. Returns `None` for NULL or invalid UTF-8.
///
/// # Safety
/// `p` must be NULL or point to a NUL-terminated string valid for `'a`.
unsafe fn from_c<'a>(p: *const c_char) -> Option<&'a str> {
    if p.is_null() {
        return None;
    }
    // SAFETY: caller guarantees `p` is a valid NUL-terminated string for the call's duration.
    unsafe { CStr::from_ptr(p) }.to_str().ok()
}

fn parse_config(text: Option<&str>) -> Result<Config, String> {
    let mut cfg = Config::default();
    let Some(text) = text.filter(|t| !t.trim().is_empty()) else {
        return Ok(cfg);
    };
    let v: J = serde_json::from_str(text).map_err(|e| format!("config is not JSON: {e}"))?;
    let obj = v.as_object().ok_or("config must be a JSON object")?;
    for (k, val) in obj {
        let s = || {
            val.as_str()
                .map(str::to_owned)
                .ok_or(format!("config.{k} must be a string"))
        };
        match k.as_str() {
            "data_dir" => cfg.data_dir = Some(PathBuf::from(s()?)),
            "listen_tcp" => cfg.listen_tcp = Some(s()?),
            "listen_ws" => cfg.listen_ws = Some(s()?),
            "advertise" => {
                let arr = val.as_array().ok_or("config.advertise must be an array")?;
                cfg.advertise = arr
                    .iter()
                    .map(|a| {
                        a.as_str()
                            .map(str::to_owned)
                            .ok_or("config.advertise entries must be strings")
                    })
                    .collect::<Result<_, _>>()?;
            }
            "lan" => cfg.lan = val.as_bool().ok_or("config.lan must be a boolean")?,
            "lan_port" => {
                cfg.lan_port = val
                    .as_u64()
                    .and_then(|p| u16::try_from(p).ok())
                    .ok_or("config.lan_port must be a port number")?
            }
            other => return Err(format!("unknown config key: {other}")),
        }
    }
    Ok(cfg)
}

/// Write an error JSON string to `*err_out` if `err_out` is non-NULL.
///
/// # Safety
/// `err_out` must be NULL or a valid, writable `char**`.
unsafe fn set_err(err_out: *mut *mut c_char, v: &J) {
    if !err_out.is_null() {
        // SAFETY: caller guarantees `err_out` is writable.
        unsafe { *err_out = to_c(v) };
    }
}

/// Return the ABI version implemented by this library (compare with `MC_ABI_VERSION`).
#[no_mangle]
pub extern "C" fn mc_abi_version() -> c_int {
    MC_ABI_VERSION
}

/// Open a node. `config_json` may be NULL or `"{}"` for an in-memory node with an ephemeral
/// identity. Keys: `data_dir`, `listen_tcp`, `listen_ws`, `advertise` (array), `lan` (bool),
/// `lan_port`. On failure returns NULL and, if `err_out` is non-NULL, stores an error JSON
/// string there (free it with `mc_string_free`).
///
/// # Safety
/// `config_json` must be NULL or a valid NUL-terminated string; `err_out` NULL or writable.
#[no_mangle]
pub unsafe extern "C" fn mc_node_open(
    config_json: *const c_char,
    err_out: *mut *mut c_char,
) -> *mut McNode {
    let r = catch_unwind(AssertUnwindSafe(|| -> Result<Box<McNode>, J> {
        if !config_json.is_null() && unsafe { from_c(config_json) }.is_none() {
            return Err(err("bad_args", "config is not valid UTF-8"));
        }
        let cfg = parse_config(unsafe { from_c(config_json) }).map_err(|e| err("bad_args", e))?;
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("meshcore")
            .enable_all()
            .build()
            .map_err(|e| err("io", e.to_string()))?;
        let node = rt
            .block_on(Node::open(cfg))
            .map_err(|e| err(e.code(), e.to_string()))?;
        let events = Mutex::new(node.subscribe());
        Ok(Box::new(McNode { rt, node, events }))
    }));
    match r {
        Ok(Ok(b)) => Box::into_raw(b),
        Ok(Err(e)) => {
            unsafe { set_err(err_out, &e) };
            std::ptr::null_mut()
        }
        Err(_) => {
            unsafe { set_err(err_out, &err("internal", "panic in mc_node_open")) };
            std::ptr::null_mut()
        }
    }
}

/// Call an API method (see `docs/development/api.md`). `args_json` may be NULL (= `{}`).
/// Always returns a JSON string: `{"result": ...}` or `{"error": {"code","message"}}`.
/// Returns NULL only if memory allocation for the result failed. Free with `mc_string_free`.
///
/// # Safety
/// `node` must be a live handle from `mc_node_open`; strings NULL or NUL-terminated.
#[no_mangle]
pub unsafe extern "C" fn mc_node_call(
    node: *const McNode,
    method: *const c_char,
    args_json: *const c_char,
) -> *mut c_char {
    let r = catch_unwind(AssertUnwindSafe(|| -> J {
        // SAFETY: caller guarantees `node` is NULL or a live handle.
        let Some(n) = (unsafe { node.as_ref() }) else {
            return err("bad_args", "node is NULL");
        };
        let Some(method) = (unsafe { from_c(method) }) else {
            return err("bad_args", "method is NULL or not UTF-8");
        };
        let args: J = if args_json.is_null() {
            json!({})
        } else {
            let Some(text) = (unsafe { from_c(args_json) }) else {
                return err("bad_args", "args are not UTF-8");
            };
            match serde_json::from_str(text) {
                Ok(v) => v,
                Err(e) => return err("bad_args", format!("args are not JSON: {e}")),
            }
        };
        match n.rt.block_on(n.node.call(method, args)) {
            Ok(v) => json!({ "result": v }),
            Err(e) => err(e.code(), e.to_string()),
        }
    }));
    to_c(&r.unwrap_or_else(|_| err("internal", "panic in mc_node_call")))
}

/// Wait up to `timeout_ms` (0 = don't wait, negative = treat as 0) for the next event.
/// Returns an event JSON string (free with `mc_string_free`), or NULL if none arrived.
/// If the caller fell behind, returns `{"type":"lagged","missed":N}` once, then continues.
/// To stop an event thread, poll with a short timeout and check your own stop flag; join that
/// thread *before* calling `mc_node_close` (closing while a poll is in progress is undefined
/// behaviour, as for every other call).
///
/// # Safety
/// `node` must be a live handle from `mc_node_open`.
#[no_mangle]
pub unsafe extern "C" fn mc_node_poll_event(node: *const McNode, timeout_ms: c_int) -> *mut c_char {
    let r = catch_unwind(AssertUnwindSafe(|| -> Option<J> {
        // SAFETY: caller guarantees `node` is NULL or a live handle.
        let n = unsafe { node.as_ref() }?;
        let mut rx = n.events.lock().ok()?;
        let wait = Duration::from_millis(u64::try_from(timeout_ms.max(0)).unwrap_or(0));
        let res =
            n.rt.block_on(async { tokio::time::timeout(wait, rx.recv()).await });
        match res {
            Ok(Ok(ev)) => Some(ev.to_json()),
            Ok(Err(broadcast::error::RecvError::Lagged(missed))) => {
                Some(json!({ "type": "lagged", "missed": missed }))
            }
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => None,
        }
    }));
    match r {
        Ok(Some(v)) => to_c(&v),
        _ => std::ptr::null_mut(),
    }
}

/// Release a string returned by this library. NULL is ignored.
///
/// # Safety
/// `s` must be NULL or a pointer returned by this library and not yet freed.
#[no_mangle]
pub unsafe extern "C" fn mc_string_free(s: *mut c_char) {
    if !s.is_null() {
        // SAFETY: `s` came from `CString::into_raw` in this library and is freed once.
        drop(unsafe { CString::from_raw(s) });
    }
}

/// Shut the node down (closing sessions and listeners) and free the handle. NULL is ignored.
///
/// # Safety
/// `node` must be NULL or a handle from `mc_node_open` not yet closed, with no concurrent calls.
#[no_mangle]
pub unsafe extern "C" fn mc_node_close(node: *mut McNode) {
    if node.is_null() {
        return;
    }
    let _ = catch_unwind(AssertUnwindSafe(|| {
        // SAFETY: `node` came from `Box::into_raw` in `mc_node_open` and is closed once.
        let b = unsafe { Box::from_raw(node) };
        b.node.shutdown();
        let McNode { rt, node, events } = *b;
        drop(events);
        drop(node);
        rt.shutdown_timeout(Duration::from_secs(2));
    }));
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn call(n: *const McNode, m: &str, a: &str) -> J {
        let m = CString::new(m).unwrap();
        let a = CString::new(a).unwrap();
        let p = unsafe { mc_node_call(n, m.as_ptr(), a.as_ptr()) };
        assert!(!p.is_null());
        let v: J = serde_json::from_str(unsafe { CStr::from_ptr(p) }.to_str().unwrap()).unwrap();
        unsafe { mc_string_free(p) };
        v
    }

    #[test]
    fn open_call_poll_close() {
        let mut e: *mut c_char = std::ptr::null_mut();
        let n = unsafe { mc_node_open(std::ptr::null(), &mut e) };
        assert!(!n.is_null() && e.is_null());
        let ws = call(n, "create_workspace", r#"{"name":"ffi"}"#)["result"]["ws"]
            .as_str()
            .unwrap()
            .to_owned();
        let r = call(
            n,
            "put",
            &format!(r#"{{"ws":"{ws}","coll":"t","id":"1","fields":{{"a":1}}}}"#),
        );
        assert!(r["result"]["op"].is_string(), "{r}");
        let g = call(n, "get", &format!(r#"{{"ws":"{ws}","coll":"t","id":"1"}}"#));
        assert_eq!(g["result"]["fields"]["a"], 1);
        // Events were produced for the local ops.
        let ev = unsafe { mc_node_poll_event(n, 1000) };
        assert!(!ev.is_null());
        unsafe { mc_string_free(ev) };
        unsafe { mc_node_close(n) };
    }

    #[test]
    fn errors_are_json_not_crashes() {
        let n = unsafe { mc_node_open(std::ptr::null(), std::ptr::null_mut()) };
        assert_eq!(call(n, "nope", "{}")["error"]["code"], "unknown_method");
        assert_eq!(call(n, "put", "not json")["error"]["code"], "bad_args");
        assert_eq!(
            call(n, "get", r#"{"ws":"00"}"#)["error"]["code"],
            "bad_args"
        );
        let p = unsafe { mc_node_call(n, std::ptr::null(), std::ptr::null()) };
        let v: J = serde_json::from_str(unsafe { CStr::from_ptr(p) }.to_str().unwrap()).unwrap();
        assert_eq!(v["error"]["code"], "bad_args");
        unsafe { mc_string_free(p) };
        let p = unsafe { mc_node_call(std::ptr::null(), std::ptr::null(), std::ptr::null()) };
        unsafe { mc_string_free(p) };
        assert!(unsafe { mc_node_poll_event(std::ptr::null(), 0) }.is_null());
        unsafe { mc_node_close(n) };
        unsafe { mc_node_close(std::ptr::null_mut()) };
        unsafe { mc_string_free(std::ptr::null_mut()) };
    }

    #[test]
    fn bad_config_reports_error() {
        for bad in [r#"{"lan":"yes"}"#, r#"{"bogus":1}"#, "[1]", "{"] {
            let c = CString::new(bad).unwrap();
            let mut e: *mut c_char = std::ptr::null_mut();
            let n = unsafe { mc_node_open(c.as_ptr(), &mut e) };
            assert!(n.is_null(), "{bad}");
            assert!(!e.is_null());
            let v: J =
                serde_json::from_str(unsafe { CStr::from_ptr(e) }.to_str().unwrap()).unwrap();
            assert_eq!(v["error"]["code"], "bad_args");
            unsafe { mc_string_free(e) };
        }
    }
}
