//! `tabularis --mcp` ends its background queries when it exits, both on a
//! normal shutdown (stdin closed) and on SIGTERM, and a job id means nothing
//! to the server of another client (issue #2015).
#![cfg(unix)]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Lines, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};
use tabularis_lib::{ai_activity, ai_approval, heartbeat};

/// Takes minutes unless it is stopped.
const SLOW: &str = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 9000000000) SELECT count(*) FROM c";

struct McpServer {
    child: Child,
    stdin: Option<ChildStdin>,
    responses: Lines<BufReader<ChildStdout>>,
}

impl McpServer {
    fn start(storage: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_tabularis"))
            .arg("--mcp")
            .env("HOME", storage)
            .env("TABULARIS_DATA_DIR", storage)
            .env("XDG_DATA_HOME", storage.join("data"))
            .env("TABULARIS_DISABLE_PLUGIN_AUTO_INSTALL", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut server = Self {
            stdin: child.stdin.take(),
            child,
            responses: BufReader::new(stdout).lines(),
        };
        server.request("initialize", json!({}));
        server
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        writeln!(self.stdin.as_mut().unwrap(), "{request}").unwrap();
        serde_json::from_str(&self.responses.next().unwrap().unwrap()).unwrap()
    }

    fn call(&mut self, tool: &str, arguments: Value) -> Result<Value, String> {
        let params = json!({ "name": tool, "arguments": arguments });
        let response = self.request("tools/call", params);
        match response["error"]["message"].as_str() {
            Some(message) => Err(message.to_string()),
            None => {
                let text = response["result"]["content"][0]["text"].as_str().unwrap();
                Ok(serde_json::from_str(text).unwrap())
            }
        }
    }

    fn start_query(&mut self, connection: &str) -> Value {
        let query = json!({ "connection_id": connection, "query": SLOW });
        self.call("start_query", query).unwrap()
    }

    fn wait_for_exit(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while self.child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "tabularis --mcp did not exit");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for McpServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Two connections to one SQLite file; queries on the second need approval.
fn storage() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("sales.sqlite");
    std::fs::write(&file, "").unwrap();
    let params = json!({ "driver": "sqlite", "database": file });
    let mut asks = params.clone();
    asks["mcp_approval_mode"] = json!("all");
    let connections = json!([
        { "id": "free", "name": "Free", "params": params },
        { "id": "asks", "name": "Asks", "params": asks }
    ]);
    std::fs::write(dir.path().join("connections.json"), connections.to_string()).unwrap();
    std::fs::write(
        dir.path().join("config.json"),
        json!({ "mcpPreflightExplain": false }).to_string(),
    )
    .unwrap();
    dir
}

/// Leaves with one query running and one waiting for approval.
fn queries_end_when_the_server_exits(exit: impl Fn(&mut McpServer)) {
    let storage = storage();
    heartbeat::write_now_in(storage.path()).unwrap();
    let mut server = McpServer::start(storage.path());
    assert_eq!(server.start_query("free")["state"], "running");
    assert_eq!(server.start_query("asks")["state"], "waiting_for_approval");
    let pending = || ai_approval::list_pending_in(storage.path()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while pending().is_empty() {
        assert!(Instant::now() < deadline, "the app was never asked");
        std::thread::sleep(Duration::from_millis(20));
    }

    exit(&mut server);
    server.wait_for_exit();

    assert!(pending().is_empty(), "the app must stop asking");
    let events = ai_activity::read_events_in(storage.path(), &Default::default()).unwrap();
    let mut ended: Vec<_> = events
        .iter()
        .map(|event| {
            let name = event.connection_name.as_deref().unwrap_or_default();
            (name, event.tool.as_str(), event.status.as_str())
        })
        .collect();
    ended.sort();
    assert_eq!(
        ended,
        [
            ("Asks", "start_query", "cancelled"),
            ("Free", "start_query", "cancelled")
        ]
    );
}

#[test]
fn closing_stdin_ends_the_background_queries() {
    queries_end_when_the_server_exits(|server| drop(server.stdin.take()));
}

#[test]
fn sigterm_ends_the_background_queries() {
    queries_end_when_the_server_exits(|server| {
        unsafe { libc::kill(server.child.id() as i32, libc::SIGTERM) };
    });
}

#[test]
fn a_job_id_means_nothing_to_another_client() {
    let storage = storage();
    let mut owner = McpServer::start(storage.path());
    let mut other = McpServer::start(storage.path());
    let job = json!({ "job_id": owner.start_query("free")["job_id"] });

    for tool in ["query_status", "cancel_query"] {
        let error = other.call(tool, job.clone()).unwrap_err();
        assert!(error.starts_with("Unknown job"), "{error}");
    }
    let mine = owner.call("query_status", job.clone()).unwrap();
    assert_eq!(mine["state"], "running");

    owner.call("cancel_query", job.clone()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while owner.call("query_status", job.clone()).unwrap()["state"] != "cancelled" {
        assert!(Instant::now() < deadline, "SQLite never confirmed");
        std::thread::sleep(Duration::from_millis(20));
    }
}
