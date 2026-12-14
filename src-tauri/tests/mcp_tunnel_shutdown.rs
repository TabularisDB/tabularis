//! `tabularis --mcp` stops the SSH tunnels it opened when it exits, both on a
//! normal shutdown (stdin closed) and on SIGTERM (issue #1797).
//!
//! The binary runs with a stand-in `ssh` first on `PATH`: it records its pid
//! and accepts connections on the `-L` port, so the system SSH backend sees a
//! working tunnel without an SSH server. With `FAKE_SSH_HANG` set it never
//! opens the port, like an `ssh` still in its handshake, so the server is
//! stopped while the tunnel is starting.
#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const FAKE_SSH: &str = r#"#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-L" ]; then spec="$2"; fi
  shift
done
port=$(echo "$spec" | cut -d: -f2)
echo "$$" > "$FAKE_SSH_PID_FILE.tmp" && mv "$FAKE_SSH_PID_FILE.tmp" "$FAKE_SSH_PID_FILE"
if [ -n "$FAKE_SSH_HANG" ]; then exec sleep 60; fi
exec python3 -c '
import socket, sys
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1])))
s.listen(16)
while True:
    conn, _ = s.accept()
    conn.close()
' "$port"
"#;

struct McpServer {
    _dir: tempfile::TempDir,
    pid_file: PathBuf,
    child: Child,
    stdin: Option<ChildStdin>,
    responses: mpsc::Receiver<String>,
}

fn write_connections(storage_dir: &Path) {
    fs::create_dir_all(storage_dir).unwrap();
    let connections = serde_json::json!({
        "groups": [],
        "connections": [{
            "id": "ssh-conn",
            "name": "via ssh",
            "params": {
                "driver": "mysql",
                "host": "127.0.0.1",
                "port": 3306,
                "username": "root",
                "password": "",
                "database": "db",
                "ssh_enabled": true,
                "ssh_host": "127.0.0.1",
                "ssh_port": 22,
                "ssh_user": "user"
            }
        }]
    });
    fs::write(
        storage_dir.join("connections.json"),
        connections.to_string(),
    )
    .unwrap();
}

fn start_mcp_server(hang_in_handshake: bool) -> McpServer {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    let ssh = bin.join("ssh");
    fs::write(&ssh, FAKE_SSH).unwrap();
    fs::set_permissions(&ssh, fs::Permissions::from_mode(0o755)).unwrap();
    // `TABULARIS_DATA_DIR` sets the config folder on every platform (macOS
    // ignores `XDG_CONFIG_HOME`) and replaces any override the caller has.
    let storage_dir = dir.path().join("config/tabularis");
    write_connections(&storage_dir);
    let pid_file = dir.path().join("ssh.pid");

    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    let mut command = Command::new(env!("CARGO_BIN_EXE_tabularis"));
    if hang_in_handshake {
        command.env("FAKE_SSH_HANG", "1");
    }
    let mut child = command
        .arg("--mcp")
        .env("PATH", path)
        .env("HOME", dir.path())
        .env("TABULARIS_DATA_DIR", &storage_dir)
        .env("XDG_DATA_HOME", dir.path().join("data"))
        .env("TABULARIS_DISABLE_PLUGIN_AUTO_INSTALL", "1")
        .env("FAKE_SSH_PID_FILE", &pid_file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let stdout = child.stdout.take().unwrap();
    let (tx, responses) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });

    McpServer {
        stdin: child.stdin.take(),
        _dir: dir,
        pid_file,
        child,
        responses,
    }
}

impl McpServer {
    /// Calls `list_databases`, which opens the SSH tunnel.
    fn call_list_databases(&mut self) {
        let stdin = self.stdin.as_mut().unwrap();
        for request in [
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_databases","arguments":{"connection_id":"ssh-conn"}}}"#,
        ] {
            writeln!(stdin, "{request}").unwrap();
        }
        stdin.flush().unwrap();
    }

    /// Calls `list_databases` and returns the pid of the tunnel's `ssh`
    /// process once the call has answered.
    fn open_tunnel(&mut self) -> i32 {
        self.call_list_databases();

        // The driver fails against the stand-in, but only after the tunnel
        // is up, so wait for the tool call to answer either way.
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let line = self
                .responses
                .recv_timeout(remaining)
                .expect("no answer to list_databases");
            if line.contains(r#""id":2"#) {
                break;
            }
        }
        let pid = fs::read_to_string(&self.pid_file).expect("the tunnel was never started");
        let pid = pid.trim().parse().unwrap();
        assert!(is_running(pid), "the tunnel stopped before shutdown");
        pid
    }

    /// Waits until the tunnel's `ssh` process has started and returns its pid.
    fn wait_for_ssh(&self) -> i32 {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Ok(pid) = fs::read_to_string(&self.pid_file) {
                return pid.trim().parse().unwrap();
            }
            assert!(Instant::now() < deadline, "the tunnel was never started");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn wait_for_exit(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while self.child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "tabularis --mcp did not exit");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for McpServer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Never leave the stand-in behind, even when an assertion failed.
        if let Ok(pid) = fs::read_to_string(&self.pid_file) {
            if let Ok(pid) = pid.trim().parse::<i32>() {
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        }
    }
}

fn is_running(pid: i32) -> bool {
    if unsafe { libc::kill(pid, 0) } != 0 {
        return false;
    }
    // Where nothing reaps orphans (PID 1 in a bare container), a killed
    // `ssh` stays a zombie: it has stopped, though `kill(pid, 0)` succeeds.
    match Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
    {
        Ok(output) => !String::from_utf8_lossy(&output.stdout)
            .trim_start()
            .starts_with('Z'),
        Err(_) => true,
    }
}

/// The `ssh` is killed without being waited for, so poll until it is gone
/// or a zombie.
fn assert_stops(pid: i32) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while is_running(pid) {
        assert!(
            Instant::now() < deadline,
            "ssh tunnel {pid} is still running after tabularis --mcp exited"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn closing_stdin_stops_the_ssh_tunnel() {
    let mut server = start_mcp_server(false);
    let pid = server.open_tunnel();

    drop(server.stdin.take());
    server.wait_for_exit();

    assert_stops(pid);
}

#[test]
fn sigterm_stops_the_ssh_tunnel() {
    let mut server = start_mcp_server(false);
    let pid = server.open_tunnel();

    unsafe { libc::kill(server.child.id() as i32, libc::SIGTERM) };
    server.wait_for_exit();

    assert_stops(pid);
}

#[test]
fn sigterm_during_the_ssh_handshake_stops_the_tunnel() {
    let mut server = start_mcp_server(true);
    server.call_list_databases();
    let pid = server.wait_for_ssh();
    // The tunnel waits for its port, which never opens, so it is still
    // starting and not yet cached when the signal arrives.
    assert!(is_running(pid), "the tunnel stopped before shutdown");

    unsafe { libc::kill(server.child.id() as i32, libc::SIGTERM) };
    server.wait_for_exit();

    assert_stops(pid);
}
