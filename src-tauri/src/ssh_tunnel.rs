use async_trait::async_trait;
use russh::client;
use russh_keys::key;
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc, Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant};
use tokio::io::copy_bidirectional;
use tokio::runtime::Runtime;

// Constants for timeouts and configuration
const SSH_TUNNEL_TIMEOUT_SECS: u64 = 10;
/// How long a Docker or Kubernetes watcher gets for its first report. Longer
/// than `kubectl port-forward --pod-running-timeout`, so kubectl's own error
/// arrives before this times out.
const WATCH_FIRST_REPORT_SECS: u64 = 15;
const SSH_AUTH_TIMEOUT_SECS: u64 = 30;
/// System `ssh` running a remote command: login (with any prompt) plus the
/// command itself.
const REMOTE_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
const SSH_ACCEPT_POLL_MS: u64 = 200;
const SSH_CONNECT_RETRY_MS: u64 = 100;
const DEFAULT_SSH_PORT: u16 = 22;
/// Seconds between keepalives on an idle tunnel session.
const SSH_KEEPALIVE_INTERVAL_SECS: u64 = 15;
/// Unanswered keepalives after which the session counts as dropped.
const SSH_KEEPALIVE_MAX: usize = 3;
const LOG_BUFFER_INITIAL_CAPACITY: usize = 64;
const SSH_TUNNEL_TIMEOUT_MESSAGE: &str =
    "Timed out waiting for SSH tunnel to establish connection.";
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(200);
const UPSTREAM_FORWARD_ERROR_WAIT: Duration = Duration::from_millis(100);
const MAX_CAPTURED_LOG_LINES: usize = 256;
const MAX_STDERR_SUMMARY_LINES: usize = 10;
const MAX_STDERR_DEBUG_FALLBACK_LINES: usize = 5;
const MAX_STDERR_SUMMARY_BYTES: usize = 1024;

#[derive(Clone)]
enum TunnelBackend {
    Russh(Arc<AtomicBool>),
    SystemSsh(Arc<Mutex<Child>>),
}

#[derive(Clone)]
struct RusshClientHandler {
    ssh_host: String,
    ssh_port: u16,
}

#[async_trait]
impl client::Handler for RusshClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &key::PublicKey,
    ) -> Result<bool, Self::Error> {
        match russh_keys::check_known_hosts(&self.ssh_host, self.ssh_port, server_public_key) {
            Ok(true) => Ok(true),
            Ok(false) => {
                // Host not yet in known_hosts; add it (trust on first use)
                if let Err(e) =
                    russh_keys::learn_known_hosts(&self.ssh_host, self.ssh_port, server_public_key)
                {
                    eprintln!(
                        "[SSH Tunnel] Warning: could not save host key to known_hosts: {}",
                        e
                    );
                }
                Ok(true)
            }
            Err(russh_keys::Error::KeyChanged { line }) => {
                eprintln!(
                    "[SSH Tunnel Error] Host key mismatch at known_hosts line {}; \
                     possible MITM attack on {}:{}",
                    line, self.ssh_host, self.ssh_port
                );
                Err(russh::Error::KeyChanged { line })
            }
            Err(e) => {
                eprintln!("[SSH Tunnel Error] Host key check failed: {}", e);
                Err(russh::Error::CouldNotReadKey)
            }
        }
    }
}

/// What the tunnel's local port forwards to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForwardTarget {
    /// Like `ssh -L`: every connection goes to one `host:port`.
    Fixed { host: String, port: u16 },
    /// Like `ssh -L <localPort>:/path/to/socket`: every connection opens a
    /// `direct-streamlocal@openssh.com` channel to a remote Unix socket.
    UnixSocket { path: String },
    /// Like `ssh -D`: the local port is a SOCKS5 proxy and each connection
    /// names its own destination, resolved on the SSH server side.
    Socks5,
    /// A Docker container or a `kubectl port-forward` on the SSH host. Its
    /// address is looked up there and followed while the tunnel runs, so
    /// every connection goes to the current one (see [`crate::ssh_docker`]).
    Watched(crate::ssh_docker::WatchTarget),
}

impl ForwardTarget {
    pub fn log_description(&self) -> String {
        match self {
            Self::Fixed { host, port } => format!("{}:{}", host, port),
            Self::UnixSocket { path } => path.clone(),
            Self::Socks5 => "socks5".to_string(),
            Self::Watched(target) => target.describe(),
        }
    }
}

#[derive(Clone)]
pub struct SshTunnel {
    pub local_port: u16,
    /// Credentials the local SOCKS5 listener requires. Set for a SOCKS5
    /// tunnel on the russh backend only: OpenSSH's `-D` listener cannot
    /// authenticate clients.
    pub socks5_credentials: Option<crate::ssh_socks5::Credentials>,
    /// Unique per opened tunnel, so a tunnel replaced under the same cache
    /// key can be told apart from the one a connection used.
    pub generation: u64,
    /// Ordered `(cache_key, generation)` pairs for any jump-host hops this
    /// tunnel dialed through when opened.
    pub(crate) parent_hops: Vec<(String, u64)>,
    backend: TunnelBackend,
}

static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
static NEXT_FORWARD_ERROR_SEQ: AtomicU64 = AtomicU64::new(1);

struct ForwardErrorEntry {
    seq: u64,
    message: String,
}

struct ForwardErrorSlot {
    /// Tunnel generation that currently owns `local_port`. Late stderr writes
    /// or `stop()` calls from an earlier generation cannot clobber a newer one.
    owner_generation: u64,
    last_error: Option<ForwardErrorEntry>,
}

/// The latest failure to reach the target through each tunnel, keyed by its
/// local port. The database client only sees its socket close, so its error
/// says nothing about why; the connection test adds this reason to it.
static FORWARD_ERRORS: Mutex<BTreeMap<u16, ForwardErrorSlot>> = Mutex::new(BTreeMap::new());

/// Claims `local_port` for `generation`, dropping any stale error left behind
/// by a previous tunnel that used the same local port.
fn register_forward_error_owner(local_port: u16, generation: u64) {
    let mut errors = FORWARD_ERRORS.lock().unwrap_or_else(|e| e.into_inner());
    errors.insert(
        local_port,
        ForwardErrorSlot {
            owner_generation: generation,
            last_error: None,
        },
    );
}

/// Records why the tunnel owned by `generation` on `local_port` could not reach
/// its target, or clears the error when `error` is `None`. Ignored when a newer
/// tunnel generation has already claimed `local_port`.
fn note_forward_error_for_generation(local_port: u16, generation: u64, error: Option<String>) {
    let mut errors = FORWARD_ERRORS.lock().unwrap_or_else(|e| e.into_inner());
    match errors.get_mut(&local_port) {
        Some(slot) if slot.owner_generation != generation => return,
        Some(slot) => {
            slot.last_error = error.map(|message| ForwardErrorEntry {
                seq: NEXT_FORWARD_ERROR_SEQ.fetch_add(1, Ordering::Relaxed),
                message,
            });
        }
        None => {
            if let Some(message) = error {
                errors.insert(
                    local_port,
                    ForwardErrorSlot {
                        owner_generation: generation,
                        last_error: Some(ForwardErrorEntry {
                            seq: NEXT_FORWARD_ERROR_SEQ.fetch_add(1, Ordering::Relaxed),
                            message,
                        }),
                    },
                );
            }
        }
    }
}

/// Removes the slot for `local_port` only when `generation` still owns it, so
/// stopping an exited cached tunnel never clears a newer tunnel's diagnostics
/// after port reuse.
fn clear_forward_error_for_generation(local_port: u16, generation: u64) {
    let mut errors = FORWARD_ERRORS.lock().unwrap_or_else(|e| e.into_inner());
    if errors
        .get(&local_port)
        .is_some_and(|slot| slot.owner_generation == generation)
    {
        errors.remove(&local_port);
    }
}

/// Captures the latest error sequence recorded for `local_port` without
/// deleting it, so concurrent dials through the same parent hop keep their own
/// freshness cursor.
fn current_forward_error_seq(local_port: u16) -> u64 {
    FORWARD_ERRORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&local_port)
        .and_then(|slot| slot.last_error.as_ref())
        .map_or(0, |entry| entry.seq)
}

/// Reads the latest forward failure recorded on `local_port` strictly after
/// `after_seq`, without deleting it for other concurrent dials.
fn read_forward_error_since(local_port: u16, after_seq: u64) -> Option<String> {
    FORWARD_ERRORS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&local_port)
        .and_then(|slot| slot.last_error.as_ref())
        .filter(|entry| entry.seq > after_seq)
        .map(|entry| entry.message.clone())
}

/// Takes the latest forward failure recorded for the tunnel on `local_port`.
pub fn take_forward_error(local_port: u16) -> Option<String> {
    let mut errors = FORWARD_ERRORS.lock().unwrap_or_else(|e| e.into_inner());
    errors
        .get_mut(&local_port)
        .and_then(|slot| slot.last_error.take())
        .map(|entry| entry.message)
}

/// Reads a forward error recorded on `local_port` after `after_seq`, polling
/// briefly for the parent hop's stderr reader thread to finish recording a
/// concurrent failure.
fn read_forward_error_since_within(
    local_port: u16,
    after_seq: u64,
    wait: Duration,
) -> Option<String> {
    if let Some(error) = read_forward_error_since(local_port, after_seq) {
        return Some(error);
    }
    let deadline = Instant::now() + wait;
    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
        if let Some(error) = read_forward_error_since(local_port, after_seq) {
            return Some(error);
        }
    }
    None
}

fn attach_upstream_forward_error(error: String, upstream_forward: Option<(u16, u64)>) -> String {
    match upstream_forward.and_then(|(port, after_seq)| {
        read_forward_error_since_within(port, after_seq, UPSTREAM_FORWARD_ERROR_WAIT)
    }) {
        Some(reason) => format!("{reason}\n{error}"),
        None => error,
    }
}

fn unreachable_target(target: &str, error: impl std::fmt::Display) -> String {
    format!("The SSH host could not connect to {}: {}", target, error)
}

fn parse_forward_error_line(line: &str, target_desc: &str) -> Option<String> {
    let trimmed = line.trim();
    // OpenSSH: "channel 2: open failed: connect failed: Connection refused".
    if let Some((_, reason)) = trimmed.split_once("open failed: ") {
        let reason = reason.trim();
        if !reason.is_empty() {
            return Some(unreachable_target(target_desc, reason));
        }
    }
    if let Some(rest) = trimmed.strip_prefix("connect_to ") {
        if rest.ends_with("failed.") || rest.contains(": failed") {
            return Some(unreachable_target(target_desc, trimmed));
        }
    }
    None
}

fn collect_ssh_secrets<'a>(
    ssh_password: Option<&'a str>,
    ssh_key_passphrase: Option<&'a str>,
) -> Vec<&'a str> {
    [ssh_password, ssh_key_passphrase]
        .into_iter()
        .flatten()
        .filter(|s| !s.trim().is_empty())
        .collect()
}

fn redact_ssh_secrets(text: &str, secrets: &[&str]) -> String {
    let active: Vec<&str> = secrets
        .iter()
        .copied()
        .filter(|s| !s.trim().is_empty())
        .collect();
    if active.is_empty() {
        return text.to_string();
    }
    // Collect all occurrences across the original text and merge overlapping
    // byte spans before replacing so overlapping secrets at different offsets
    // cannot leak suffixes and `[REDACTED]` is never rescanned.
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for &secret in &active {
        let mut search_from = 0;
        while search_from < text.len() {
            let Some(rel) = text[search_from..].find(secret) else {
                break;
            };
            let start = search_from + rel;
            let end = start + secret.len();
            spans.push((start, end));
            let step = text[start..].chars().next().map_or(1, char::len_utf8);
            search_from = start + step;
        }
    }
    if spans.is_empty() {
        return text.to_string();
    }
    spans.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::with_capacity(spans.len());
    for (start, end) in spans {
        if let Some(last) = merged.last_mut() {
            if start < last.1 {
                if end > last.1 {
                    last.1 = end;
                }
                continue;
            }
        }
        merged.push((start, end));
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for (start, end) in merged {
        out.push_str(&text[cursor..start]);
        out.push_str("[REDACTED]");
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

/// Keeps the tail of `text` within `max_bytes` on a valid UTF-8 boundary so
/// fatal OpenSSH errors printed at the end of stderr are preserved.
fn truncate_utf8_tail(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("...{}", &text[start..])
}

/// Reads lines lossily until EOF or I/O error so a single non-UTF-8 banner or
/// localized message never terminates stdout/stderr capture for a tunnel.
fn for_each_lossy_line<R: std::io::Read, F: FnMut(String)>(reader: R, mut on_line: F) {
    let mut buf_reader = BufReader::new(reader);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match buf_reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                if buf.last() == Some(&b'\n') {
                    buf.pop();
                    if buf.last() == Some(&b'\r') {
                        buf.pop();
                    }
                }
                on_line(String::from_utf8_lossy(&buf).into_owned());
            }
            Err(_) => break,
        }
    }
}

fn is_ssh_debug_line(line: &str) -> bool {
    line.starts_with("debug1:") || line.starts_with("debug2:") || line.starts_with("debug3:")
}

fn is_ssh_banner_line(line: &str) -> bool {
    line.starts_with("OpenSSH_")
}

fn summarize_ssh_stderr(lines: &[String], secrets: &[&str]) -> Option<String> {
    // Redact raw lines before trimming so credentials with leading or trailing
    // whitespace are still matched and masked before boundary spaces are removed.
    let redacted_lines: Vec<String> = lines
        .iter()
        .map(|l| redact_ssh_secrets(l, secrets))
        .collect();
    let cleaned: Vec<&str> = redacted_lines
        .iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let relevant: Vec<&str> = cleaned
        .iter()
        .copied()
        .filter(|l| !is_ssh_debug_line(l) && !is_ssh_banner_line(l))
        .collect();
    let selected: &[&str] = if !relevant.is_empty() {
        let start = relevant.len().saturating_sub(MAX_STDERR_SUMMARY_LINES);
        &relevant[start..]
    } else {
        let start = cleaned
            .len()
            .saturating_sub(MAX_STDERR_DEBUG_FALLBACK_LINES);
        &cleaned[start..]
    };
    let joined = selected.join("\n");
    Some(truncate_utf8_tail(&joined, MAX_STDERR_SUMMARY_BYTES))
}

fn format_system_ssh_timeout_error(
    upstream_error: Option<&str>,
    stderr_summary: Option<&str>,
) -> String {
    let mut parts = Vec::with_capacity(3);
    if let Some(upstream) = upstream_error.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(upstream.to_string());
    }
    parts.push(SSH_TUNNEL_TIMEOUT_MESSAGE.to_string());
    if let Some(stderr) = stderr_summary.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("SSH stderr: {}", stderr));
    }
    parts.join("\n")
}

fn format_system_ssh_exit_error(
    status: std::process::ExitStatus,
    upstream_error: Option<&str>,
    stderr_summary: Option<&str>,
    stdout_content: &str,
) -> String {
    let base = format!(
        "SSH process exited prematurely with status: {}.\nStderr: {}\nStdout: {}",
        status,
        stderr_summary.unwrap_or_default(),
        stdout_content
    );
    match upstream_error.map(str::trim).filter(|s| !s.is_empty()) {
        Some(upstream) => format!("{upstream}\n{base}"),
        None => base,
    }
}

fn push_captured_line(log: &Mutex<Vec<String>>, line: String) {
    if let Ok(mut g) = log.lock() {
        if g.len() >= MAX_CAPTURED_LOG_LINES {
            g.remove(0);
        }
        g.push(line);
    }
}

fn drain_reader(done: Option<mpsc::Receiver<()>>) {
    if let Some(rx) = done {
        let _ = rx.recv_timeout(STDERR_DRAIN_TIMEOUT);
    }
}

#[allow(clippy::too_many_arguments)]
fn wait_for_system_ssh_ready(
    child_arc: &Arc<Mutex<Child>>,
    ssh_forward_port: u16,
    timeout: Duration,
    askpass_server: Option<&crate::askpass::AskpassServer>,
    stdout_log: &Arc<Mutex<Vec<String>>>,
    stderr_log: &Arc<Mutex<Vec<String>>>,
    stdout_done: Option<mpsc::Receiver<()>>,
    stderr_done: Option<mpsc::Receiver<()>>,
    upstream_forward: Option<(u16, u64)>,
    secrets: &[&str],
) -> Result<(), String> {
    let mut start = Instant::now();

    while start.elapsed() < timeout {
        // While the user is answering an askpass prompt (PIN entry,
        // security-key touch) the clock must not run against them. The
        // prompt itself is bounded by the askpass response timeout.
        if askpass_server.is_some_and(|s| s.has_pending()) {
            start = Instant::now();
        }

        // Check if process is still alive
        let exited = {
            let mut c = child_arc.lock().unwrap();
            c.try_wait().ok().flatten()
        };
        if let Some(status) = exited {
            drain_reader(stderr_done);
            drain_reader(stdout_done);
            let stdout_raw = stdout_log.lock().unwrap().join("\n");
            let stdout_content = redact_ssh_secrets(&stdout_raw, secrets);
            let stderr_summary = {
                let lines = stderr_log.lock().unwrap();
                summarize_ssh_stderr(&lines, secrets)
            };
            let upstream = upstream_forward
                .and_then(|(port, after_seq)| {
                    read_forward_error_since_within(port, after_seq, UPSTREAM_FORWARD_ERROR_WAIT)
                })
                .map(|msg| redact_ssh_secrets(&msg, secrets));
            let err_msg = format_system_ssh_exit_error(
                status,
                upstream.as_deref(),
                stderr_summary.as_deref(),
                &stdout_content,
            );
            eprintln!("[SSH Tunnel Error] {}", err_msg);
            return Err(err_msg);
        }

        // Try connecting to the local port to see if forwarding is active
        match TcpStream::connect(format!("127.0.0.1:{}", ssh_forward_port)) {
            Ok(_) => {
                eprintln!(
                    "[SSH Tunnel] Tunnel established successfully on port {}",
                    ssh_forward_port
                );
                return Ok(());
            }
            Err(_) => {
                // Not ready yet, wait a bit
                thread::sleep(Duration::from_millis(SSH_CONNECT_RETRY_MS));
            }
        }
    }

    // If we timed out, kill and reap the process so its stderr pipe closes and
    // any diagnostic lines emitted before timeout are drained.
    if let Ok(mut c) = child_arc.lock() {
        let _ = c.kill();
        let _ = c.wait();
    }
    drain_reader(stderr_done);
    let stderr_summary = {
        let lines = stderr_log.lock().unwrap();
        summarize_ssh_stderr(&lines, secrets)
    };
    let upstream = upstream_forward
        .and_then(|(port, after_seq)| {
            read_forward_error_since_within(port, after_seq, UPSTREAM_FORWARD_ERROR_WAIT)
        })
        .map(|msg| redact_ssh_secrets(&msg, secrets));
    let err_msg = format_system_ssh_timeout_error(upstream.as_deref(), stderr_summary.as_deref());
    eprintln!("[SSH Tunnel Error] {}", err_msg);
    Err(err_msg)
}

fn next_generation() -> u64 {
    NEXT_GENERATION.fetch_add(1, Ordering::Relaxed)
}

pub static TUNNELS: OnceLock<Mutex<HashMap<String, SshTunnel>>> = OnceLock::new();

pub fn get_tunnels() -> &'static Mutex<HashMap<String, SshTunnel>> {
    TUNNELS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn host_key_alias_arg(ssh_host: &str, ssh_port: u16) -> String {
    if ssh_port == DEFAULT_SSH_PORT {
        format!("HostKeyAlias={}", ssh_host)
    } else {
        format!("HostKeyAlias=[{}]:{}", ssh_host, ssh_port)
    }
}

fn free_local_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| {
        let err = format!("Failed to find free local port: {}", e);
        eprintln!("[SSH Tunnel Error] {}", err);
        err
    })?;
    listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|e| format!("Failed to find free local port: {}", e))
}

fn create_ssh_command() -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cmd = Command::new("ssh");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

impl SshTunnel {
    pub fn new(
        ssh_host: &str,
        ssh_port: u16,
        ssh_user: &str,
        ssh_password: Option<&str>,
        ssh_key_file: Option<&str>,
        ssh_key_passphrase: Option<&str>,
        ssh_allow_passphrase_prompt: bool,
        remote_host: &str,
        remote_port: u16,
    ) -> Result<Self, String> {
        Self::new_with_askpass(
            ssh_host,
            ssh_port,
            ssh_user,
            ssh_password,
            ssh_key_file,
            ssh_key_passphrase,
            ssh_allow_passphrase_prompt,
            remote_host,
            remote_port,
            None,
            None,
            None,
        )
    }

    /// Like [`Self::new`], but with an optional askpass bridge for interactive
    /// passphrase prompts and an optional `tcp_host:tcp_port` to dial instead
    /// of `ssh_host:ssh_port` (used when an HTTP/SOCKS proxy forward is in
    /// front of the bastion). Host-key checks still use the logical `ssh_host`.
    #[allow(clippy::too_many_arguments)]
    pub fn new_with_askpass(
        ssh_host: &str,
        ssh_port: u16,
        ssh_user: &str,
        ssh_password: Option<&str>,
        ssh_key_file: Option<&str>,
        ssh_key_passphrase: Option<&str>,
        ssh_allow_passphrase_prompt: bool,
        remote_host: &str,
        remote_port: u16,
        askpass_server: Option<crate::askpass::AskpassServer>,
        tcp_host: Option<&str>,
        tcp_port: Option<u16>,
    ) -> Result<Self, String> {
        Self::new_with_target(
            ssh_host,
            ssh_port,
            ssh_user,
            ssh_password,
            ssh_key_file,
            ssh_key_passphrase,
            ssh_allow_passphrase_prompt,
            ForwardTarget::Fixed {
                host: remote_host.to_string(),
                port: remote_port,
            },
            askpass_server,
            tcp_host,
            tcp_port,
        )
    }

    /// Like [`Self::new_with_askpass`], but forwards to `target`: one fixed
    /// destination (`ssh -L`), a remote Unix socket (`ssh -L <port>:<path>`),
    /// or a SOCKS5 proxy (`ssh -D`) for drivers that declare the `socks5_proxy`
    /// capability.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new_with_target(
        ssh_host: &str,
        ssh_port: u16,
        ssh_user: &str,
        ssh_password: Option<&str>,
        ssh_key_file: Option<&str>,
        ssh_key_passphrase: Option<&str>,
        ssh_allow_passphrase_prompt: bool,
        target: ForwardTarget,
        askpass_server: Option<crate::askpass::AskpassServer>,
        tcp_host: Option<&str>,
        tcp_port: Option<u16>,
    ) -> Result<Self, String> {
        if let ForwardTarget::Watched(watched) = &target {
            watched.validate()?;
        }
        // Variables in the key path resolve at use time so the saved profile
        // stays portable; askpass matches its prompt against the same expansion.
        let expanded_key_file = ssh_key_file.map(crate::path_vars::expand);
        let ssh_key_file = expanded_key_file.as_deref();
        let use_system_ssh = should_use_system_ssh(ssh_password, ssh_key_file);
        let connect_host = tcp_host.unwrap_or(ssh_host);
        let connect_port = tcp_port.unwrap_or(ssh_port);
        eprintln!(
            "[SSH Tunnel] New Request: Host={}, Port={}, Connect={}:{}, User={}, Destination={}, UseSystemSSH={}, AllowPrompt={}",
            ssh_host,
            ssh_port,
            connect_host,
            connect_port,
            ssh_user,
            target.log_description(),
            use_system_ssh,
            ssh_allow_passphrase_prompt
        );

        let local_port = free_local_port()?;
        let generation = next_generation();
        eprintln!("[SSH Tunnel] Assigned Local Port: {}", local_port);
        // A port can be reused: claim ownership for this generation and drop
        // any failure left behind by an earlier tunnel on it.
        register_forward_error_owner(local_port, generation);
        // When dialing through a local jump-host forward, snapshot the current
        // sequence instead of clearing the slot so concurrent leaf dials
        // sharing the parent hop do not erase each other's pending diagnostics.
        let upstream_forward = tcp_port
            .filter(|_| tcp_host == Some("127.0.0.1"))
            .map(|port| (port, current_forward_error_seq(port)));

        if use_system_ssh {
            match Self::new_system_ssh(
                ssh_host,
                ssh_port,
                ssh_user,
                ssh_password,
                ssh_key_file,
                ssh_key_passphrase,
                ssh_allow_passphrase_prompt,
                &target,
                local_port,
                generation,
                askpass_server,
                connect_host,
                connect_port,
                upstream_forward,
            ) {
                Ok(tunnel) => Ok(tunnel),
                Err(e) if should_fall_back_to_russh(&e, ssh_password, ssh_key_passphrase) => {
                    eprintln!(
                        "[SSH Tunnel] In-app askpass unavailable ({}); using russh for the supplied credentials",
                        e
                    );
                    let russh_generation = next_generation();
                    register_forward_error_owner(local_port, russh_generation);
                    Self::new_russh(
                        ssh_host,
                        ssh_port,
                        ssh_user,
                        ssh_password,
                        ssh_key_file,
                        ssh_key_passphrase,
                        target.clone(),
                        local_port,
                        russh_generation,
                        connect_host,
                        connect_port,
                    )
                    .map_err(|err| {
                        let err = attach_upstream_forward_error(err, upstream_forward);
                        eprintln!("[SSH Tunnel Error] Russh failed: {}", err);
                        err
                    })
                }
                Err(e) => {
                    eprintln!("[SSH Tunnel Error] System SSH failed: {}", e);
                    Err(e)
                }
            }
        } else {
            Self::new_russh(
                ssh_host,
                ssh_port,
                ssh_user,
                ssh_password,
                ssh_key_file,
                ssh_key_passphrase,
                target,
                local_port,
                generation,
                connect_host,
                connect_port,
            )
            .map_err(|e| {
                let e = attach_upstream_forward_error(e, upstream_forward);
                eprintln!("[SSH Tunnel Error] Russh failed: {}", e);
                e
            })
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn new_system_ssh(
        ssh_host: &str,
        ssh_port: u16,
        ssh_user: &str,
        ssh_password: Option<&str>,
        ssh_key_file: Option<&str>,
        ssh_key_passphrase: Option<&str>,
        ssh_allow_passphrase_prompt: bool,
        target: &ForwardTarget,
        local_port: u16,
        generation: u64,
        askpass_server: Option<crate::askpass::AskpassServer>,
        connect_host: &str,
        connect_port: u16,
        upstream_forward: Option<(u16, u64)>,
    ) -> Result<Self, String> {
        // A Docker target runs its watcher as the remote command, behind a
        // `-D` forward on a second port; the tunnel's own listener on
        // `local_port` dials the container's current address through it.
        let docker = match target {
            ForwardTarget::Watched(watched) => Some(watched.clone()),
            _ => None,
        };
        let docker_address = docker
            .as_ref()
            .map(|_| Arc::new(crate::ssh_docker::DockerAddress::new()));
        let ssh_forward_port = match docker {
            Some(_) => free_local_port()?,
            None => local_port,
        };

        let mut args = Vec::with_capacity(20);

        #[cfg(debug_assertions)]
        args.push("-v".to_string());

        if docker.is_none() {
            args.push("-N".to_string());
        }
        args.extend(forward_args(target, ssh_forward_port));
        args.extend(keepalive_args());

        let via_proxy_forward = connect_host != ssh_host || connect_port != ssh_port;
        let destination = if !ssh_user.trim().is_empty() {
            format!("{}@{}", ssh_user, ssh_host)
        } else {
            ssh_host.to_string()
        };

        if via_proxy_forward || connect_port != DEFAULT_SSH_PORT {
            args.push("-p".to_string());
            args.push(connect_port.to_string());
        }

        if via_proxy_forward {
            // Keep the logical bastion name as the SSH destination so ~/.ssh/config
            // Host blocks still match, while routing TCP to the local forward and
            // checking host keys under the logical bastion identity.
            args.push("-o".to_string());
            args.push(format!("Hostname={}", connect_host));
            args.push("-o".to_string());
            args.push("ProxyJump=none".to_string());
            args.push("-o".to_string());
            args.push("ProxyCommand=none".to_string());
            args.push("-o".to_string());
            args.push(host_key_alias_arg(ssh_host, ssh_port));
        }

        push_identity_args(&mut args, ssh_key_file);

        args.push("-o".to_string());
        args.push("StrictHostKeyChecking=accept-new".to_string());
        args.push("-o".to_string());
        args.push(
            batch_mode_arg(
                ssh_allow_passphrase_prompt,
                ssh_password,
                ssh_key_passphrase,
            )
            .to_string(),
        );

        args.push(destination);
        let watch_script = match &docker {
            Some(docker) => {
                args.push("sh".to_string());
                args.push("-s".to_string());
                Some(docker.watch_script()?)
            }
            None => None,
        };

        eprintln!("[SSH Tunnel] Executing: ssh {:?}", args);

        let mut command = create_ssh_command();
        command
            .args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if watch_script.is_some() {
            command.stdin(Stdio::piped());
        }

        let askpass_server = configure_askpass(
            &mut command,
            ssh_allow_passphrase_prompt,
            ssh_password,
            ssh_key_file,
            ssh_key_passphrase,
            askpass_server,
        )?;

        // Tracked from spawn: the tunnel is only cached once it is ready.
        let (starting, child_arc) =
            crate::tunnel_processes::Starting::spawn(&mut command, crate::tunnel_processes::kill)
                .map_err(|e| {
                let err = format!(
                    "Failed to launch system ssh: {}. Ensure 'ssh' is in PATH.",
                    e
                );
                eprintln!("[SSH Tunnel Error] {}", err);
                err
            })?;

        let (stdout, stderr, stdin) = {
            let mut child = child_arc.lock().unwrap();
            (child.stdout.take(), child.stderr.take(), child.stdin.take())
        };
        if let (Some(script), Some(mut stdin)) = (&watch_script, stdin) {
            use std::io::Write;
            // Dropping stdin afterwards ends the script input; `sh` keeps
            // running its last command, the `docker events` loop.
            if let Err(e) = stdin.write_all(script.as_bytes()) {
                if let Ok(mut c) = child_arc.lock() {
                    let _ = c.kill();
                }
                return Err(format!("Failed to start the remote watcher: {}", e));
            }
        }

        let stdout_log = Arc::new(Mutex::new(Vec::with_capacity(LOG_BUFFER_INITIAL_CAPACITY)));
        let stderr_log = Arc::new(Mutex::new(Vec::with_capacity(LOG_BUFFER_INITIAL_CAPACITY)));

        // Spawn threads to capture and log stdout/stderr in real-time
        let stdout_done = stdout.map(|stdout| {
            let log = stdout_log.clone();
            let docker_watch = docker.clone().zip(docker_address.clone());
            let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);
            thread::spawn(move || {
                for_each_lossy_line(stdout, |l| {
                    #[cfg(debug_assertions)]
                    eprintln!("[SSH System Out] {}", l);

                    // The watcher writes for the life of the tunnel, so its
                    // output is consumed here rather than kept in the log.
                    if let Some((docker, address)) = &docker_watch {
                        address.feed(docker, &l);
                        return;
                    }

                    push_captured_line(&log, l);
                });
                let _ = done_tx.send(());
            });
            done_rx
        });

        let stderr_done = stderr.map(|stderr| {
            let log = stderr_log.clone();
            let target_desc = target.log_description();
            let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);
            thread::spawn(move || {
                for_each_lossy_line(stderr, |l| {
                    #[cfg(debug_assertions)]
                    eprintln!("[SSH System Err] {}", l);
                    if let Some(forward_error) = parse_forward_error_line(&l, &target_desc) {
                        note_forward_error_for_generation(
                            local_port,
                            generation,
                            Some(forward_error),
                        );
                    }

                    push_captured_line(&log, l);
                });
                let _ = done_tx.send(());
            });
            done_rx
        });

        let secrets = collect_ssh_secrets(ssh_password, ssh_key_passphrase);
        wait_for_system_ssh_ready(
            &child_arc,
            ssh_forward_port,
            Duration::from_secs(SSH_TUNNEL_TIMEOUT_SECS),
            askpass_server.as_ref(),
            &stdout_log,
            &stderr_log,
            stdout_done,
            stderr_done,
            upstream_forward,
            &secrets,
        )?;

        if let Some(address) = docker_address {
            let started = address
                .wait_first(Duration::from_secs(WATCH_FIRST_REPORT_SECS))
                .and_then(|_| {
                    spawn_docker_listener(
                        local_port,
                        generation,
                        ssh_forward_port,
                        address,
                        child_arc.clone(),
                    )
                });
            if let Err(e) = started {
                if let Ok(mut c) = child_arc.lock() {
                    let _ = c.kill();
                }
                eprintln!("[SSH Tunnel Error] {}", e);
                return Err(e);
            }
        }

        starting.started();
        Ok(Self {
            local_port,
            socks5_credentials: None,
            generation,
            parent_hops: Vec::new(),
            backend: TunnelBackend::SystemSsh(child_arc),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn new_russh(
        ssh_host: &str,
        ssh_port: u16,
        ssh_user: &str,
        ssh_password: Option<&str>,
        ssh_key_file: Option<&str>,
        ssh_key_passphrase: Option<&str>,
        target: ForwardTarget,
        local_port: u16,
        generation: u64,
        connect_host: &str,
        connect_port: u16,
    ) -> Result<Self, String> {
        eprintln!(
            "[SSH Tunnel] Russh connecting to {}:{} (logical host {}:{})",
            connect_host, connect_port, ssh_host, ssh_port
        );
        let listener = TcpListener::bind(format!("127.0.0.1:{}", local_port)).map_err(|e| {
            let err = format!("Failed to bind local port {}: {}", local_port, e);
            eprintln!("[SSH Tunnel Error] {}", err);
            err
        })?;

        if let Err(e) = listener.set_nonblocking(true) {
            let err = format!("Failed to set listener nonblocking: {}", e);
            eprintln!("[SSH Tunnel Error] {}", err);
            return Err(err);
        }

        let running = Arc::new(AtomicBool::new(true));
        let running_clone = running.clone();
        let running_thread = running.clone();
        let ssh_host = ssh_host.to_string();
        let ssh_user = ssh_user.to_string();
        let ssh_password = ssh_password.map(|p| p.to_string());
        let ssh_key_file = ssh_key_file.map(|p| p.to_string());
        let ssh_key_passphrase = ssh_key_passphrase.map(|p| p.to_string());
        let connect_host = connect_host.to_string();
        let socks5_credentials =
            (target == ForwardTarget::Socks5).then(crate::ssh_socks5::Credentials::generate);
        let listener_credentials = socks5_credentials.clone().map(Arc::new);
        let docker_address = matches!(target, ForwardTarget::Watched(_))
            .then(|| Arc::new(crate::ssh_docker::DockerAddress::new()));
        let running_watcher = running.clone();

        let (ready_tx, ready_rx) = mpsc::channel();
        let ready_timeout = Duration::from_secs(match docker_address {
            Some(_) => SSH_TUNNEL_TIMEOUT_SECS + WATCH_FIRST_REPORT_SECS,
            None => SSH_TUNNEL_TIMEOUT_SECS,
        });

        thread::spawn(move || {
            let runtime = match Runtime::new() {
                Ok(rt) => rt,
                Err(e) => {
                    let err = format!("Failed to start Tokio runtime: {}", e);
                    eprintln!("[SSH Tunnel Error] {}", err);
                    let _ = ready_tx.send(Err(err));
                    return;
                }
            };

            let ready_tx_inner = ready_tx.clone();
            let result = runtime.block_on(async move {
                let config = Arc::new(tunnel_client_config());
                let addr = format!("{}:{}", connect_host, connect_port);

                let mut handle = client::connect(
                    config,
                    addr,
                    RusshClientHandler {
                        ssh_host: ssh_host.clone(),
                        ssh_port,
                    },
                )
                .await
                .map_err(|e| format!("Failed to connect to SSH server: {}", e))?;

                let authenticated = tokio::time::timeout(
                    Duration::from_secs(SSH_AUTH_TIMEOUT_SECS),
                    authenticate_handle(
                        &mut handle,
                        &ssh_user,
                        ssh_password.as_deref(),
                        ssh_key_file.as_deref(),
                        ssh_key_passphrase.as_deref(),
                    ),
                )
                .await
                .map_err(|_| {
                    format!(
                        "SSH authentication timed out after {} seconds",
                        SSH_AUTH_TIMEOUT_SECS
                    )
                })??;

                if !authenticated {
                    let err = "SSH authentication failed (authenticated=false)".to_string();
                    eprintln!("[SSH Tunnel Error] {}", err);
                    let _ = ready_tx_inner.send(Err(err.clone()));
                    return Err(err);
                }

                eprintln!("[SSH Tunnel] Authentication successful! Setting up tunnel listener...");

                let listener = tokio::net::TcpListener::from_std(listener)
                    .map_err(|e| format!("Failed to configure async listener: {}", e))?;

                // Channel opens only borrow the handle, so connections open
                // concurrently: a destination sshd is slow to reach must not
                // hold up the others sharing the tunnel.
                let handle = Arc::new(handle);

                if let (ForwardTarget::Watched(docker), Some(address)) = (&target, &docker_address)
                {
                    start_docker_watcher(&handle, docker, address.clone(), running_watcher).await?;
                    let address = address.clone();
                    let timeout = Duration::from_secs(WATCH_FIRST_REPORT_SECS);
                    tokio::task::spawn_blocking(move || address.wait_first(timeout))
                        .await
                        .map_err(|e| format!("Remote watcher failed: {}", e))??;
                }

                eprintln!("[SSH Tunnel] Tunnel is ready, sending success signal");
                if ready_tx_inner.send(Ok(())).is_err() {
                    // The caller timed out and returned: nobody owns this
                    // tunnel, so close the session instead of forwarding.
                    eprintln!("[SSH Tunnel] Caller gave up waiting, closing the tunnel");
                    return Ok(());
                }

                eprintln!("[SSH Tunnel] Starting tunnel forwarding loop");
                while running_clone.load(Ordering::Relaxed) {
                    // Once the SSH session is gone, every new channel fails, so
                    // stop forwarding and let `is_alive` report the tunnel dead.
                    if handle.is_closed() {
                        eprintln!("[SSH Tunnel] SSH session closed, stopping tunnel");
                        break;
                    }

                    let accept = tokio::time::timeout(
                        Duration::from_millis(SSH_ACCEPT_POLL_MS),
                        listener.accept(),
                    )
                    .await;

                    let (stream, _) = match accept {
                        Ok(Ok(result)) => result,
                        Ok(Err(e)) => {
                            eprintln!(
                                "[SSH Tunnel Error] Failed to accept local connection: {}",
                                e
                            );
                            continue;
                        }
                        Err(_) => continue,
                    };

                    let handle = handle.clone();
                    let target = target.clone();
                    let credentials = listener_credentials.clone();
                    let docker_address = docker_address.clone();
                    tokio::spawn(async move {
                        let mut stream = stream;
                        let socks5 = target == ForwardTarget::Socks5;
                        let (channel_result, target_desc) = match (target, credentials) {
                            (ForwardTarget::Fixed { host, port }, _) => {
                                let desc = format!("{}:{}", host, port);
                                let res = handle
                                    .channel_open_direct_tcpip(
                                        host.as_str(),
                                        u32::from(port),
                                        "127.0.0.1",
                                        0,
                                    )
                                    .await;
                                (res, desc)
                            }
                            (ForwardTarget::UnixSocket { path }, _) => {
                                let res =
                                    handle.channel_open_direct_streamlocal(path.as_str()).await;
                                (res, path)
                            }
                            (ForwardTarget::Watched(watch), _) => {
                                let (ip, port) =
                                    match docker_address.as_ref().and_then(|a| a.current()) {
                                        Some(Ok(address)) => address,
                                        Some(Err(e)) => {
                                            eprintln!("[SSH Tunnel Error] {}", e);
                                            note_forward_error_for_generation(
                                                local_port,
                                                generation,
                                                Some(e),
                                            );
                                            return;
                                        }
                                        None => return,
                                    };
                                let desc = format!("{} ({}:{})", watch.describe(), ip, port);
                                let res = handle
                                    .channel_open_direct_tcpip(
                                        ip.as_str(),
                                        u32::from(port),
                                        "127.0.0.1",
                                        0,
                                    )
                                    .await;
                                (res, desc)
                            }
                            (ForwardTarget::Socks5, None) => return,
                            (ForwardTarget::Socks5, Some(credentials)) => {
                                let request = tokio::time::timeout(
                                    Duration::from_secs(SSH_TUNNEL_TIMEOUT_SECS),
                                    crate::ssh_socks5::read_connect_request(
                                        &mut stream,
                                        &credentials,
                                    ),
                                )
                                .await
                                .unwrap_or_else(|_| {
                                    Err(crate::ssh_socks5::HandshakeError::Protocol(
                                        "handshake timed out".to_string(),
                                    ))
                                });
                                let (r_host, r_port) = match request {
                                    Ok(destination) => {
                                        log::debug!(
                                            "[SSH Tunnel] SOCKS5 CONNECT {}:{}",
                                            destination.0,
                                            destination.1
                                        );
                                        destination
                                    }
                                    Err(e) => {
                                        eprintln!("[SSH Tunnel Error] {}", e);
                                        return;
                                    }
                                };
                                let desc = format!("{}:{}", r_host, r_port);
                                let res = handle
                                    .channel_open_direct_tcpip(
                                        r_host.as_str(),
                                        u32::from(r_port),
                                        "127.0.0.1",
                                        0,
                                    )
                                    .await;
                                (res, desc)
                            }
                        };

                        let channel = match channel_result {
                            Ok(c) => {
                                note_forward_error_for_generation(local_port, generation, None);
                                c
                            }
                            Err(e) => {
                                eprintln!(
                                    "[SSH Tunnel Error] Failed to open SSH channel to {}: {}",
                                    target_desc, e
                                );
                                note_forward_error_for_generation(
                                    local_port,
                                    generation,
                                    Some(unreachable_target(&target_desc, e)),
                                );
                                if socks5 {
                                    let _ = crate::ssh_socks5::send_reply(
                                        &mut stream,
                                        crate::ssh_socks5::Reply::HostUnreachable,
                                    )
                                    .await;
                                }
                                return;
                            }
                        };
                        drop(handle);

                        if socks5 {
                            if let Err(e) = crate::ssh_socks5::send_reply(
                                &mut stream,
                                crate::ssh_socks5::Reply::Succeeded,
                            )
                            .await
                            {
                                eprintln!("[SSH Tunnel Error] SOCKS5 reply failed: {}", e);
                                return;
                            }
                        }

                        let mut channel_stream = channel.into_stream();
                        if let Err(e) = copy_bidirectional(&mut stream, &mut channel_stream).await {
                            eprintln!("[SSH Tunnel Error] Forwarding failed: {}", e);
                        }
                    });
                }

                Ok(())
            });

            // The forwarding loop has ended, whether stopped, closed or failed.
            running_thread.store(false, Ordering::Relaxed);

            if let Err(err) = result {
                let _ = ready_tx.send(Err(err));
            }
        });

        match ready_rx.recv_timeout(ready_timeout) {
            Ok(Ok(())) => Ok(Self {
                local_port,
                socks5_credentials,
                generation,
                parent_hops: Vec::new(),
                backend: TunnelBackend::Russh(running),
            }),
            Ok(Err(err)) => Err(err),
            Err(_) => {
                // Stops a watcher that is still starting up.
                running.store(false, Ordering::Relaxed);
                Err(format!(
                    "Timed out waiting for Russh tunnel to initialize ({}s)",
                    ready_timeout.as_secs()
                ))
            }
        }
    }

    /// Whether the tunnel can still forward connections.
    ///
    /// A cached tunnel goes stale when its SSH session ends (the bastion went
    /// away, the `ssh` process exited), so reuse has to check this rather than
    /// trust the map.
    pub fn is_alive(&self) -> bool {
        match &self.backend {
            TunnelBackend::Russh(running) => running.load(Ordering::Relaxed),
            TunnelBackend::SystemSsh(child) => is_child_running(child),
        }
    }

    pub fn stop(&self) {
        clear_forward_error_for_generation(self.local_port, self.generation);
        match &self.backend {
            TunnelBackend::Russh(running) => {
                running.store(false, Ordering::Relaxed);
            }
            TunnelBackend::SystemSsh(child) => {
                if let Ok(mut c) = child.lock() {
                    let _ = c.kill();
                }
                crate::tunnel_processes::untrack(child);
            }
        }
    }
}

#[cfg(test)]
impl SshTunnel {
    /// A russh tunnel with no session behind it, for cache tests.
    pub(crate) fn russh_for_test(
        local_port: u16,
        running: bool,
        socks5_credentials: Option<crate::ssh_socks5::Credentials>,
    ) -> Self {
        Self {
            local_port,
            socks5_credentials,
            generation: next_generation(),
            parent_hops: Vec::new(),
            backend: TunnelBackend::Russh(Arc::new(AtomicBool::new(running))),
        }
    }
}

/// Runs the Docker watcher on its own channel of the tunnel's session and
/// feeds its reports into `address`. When the watcher ends, the tunnel is
/// marked dead so the next connection opens a fresh one.
async fn start_docker_watcher(
    handle: &client::Handle<RusshClientHandler>,
    target: &crate::ssh_docker::WatchTarget,
    address: Arc<crate::ssh_docker::DockerAddress>,
    running: Arc<AtomicBool>,
) -> Result<(), String> {
    let script = target.watch_script()?;
    let failed = |e: russh::Error| format!("Failed to start the remote watcher: {}", e);
    let mut channel = handle.channel_open_session().await.map_err(failed)?;
    channel.exec(true, "sh -s").await.map_err(failed)?;
    channel.data(script.as_bytes()).await.map_err(failed)?;
    channel.eof().await.map_err(failed)?;

    let target = target.clone();
    tokio::spawn(async move {
        let mut lines = crate::ssh_docker::LineBuffer::default();
        while let Some(message) = channel.wait().await {
            match message {
                russh::ChannelMsg::Data { data } => {
                    lines.push(&data, |line| address.feed(&target, line));
                }
                russh::ChannelMsg::ExtendedData { data, .. } => {
                    eprintln!("[SSH Docker] {}", String::from_utf8_lossy(&data).trim_end());
                }
                russh::ChannelMsg::Close => break,
                _ => {}
            }
        }
        eprintln!("[SSH Docker] Watcher for {} ended", target.describe());
        running.store(false, Ordering::Relaxed);
    });
    Ok(())
}

/// The local listener of a system-ssh Docker tunnel: each connection asks the
/// `ssh -D` forward on `socks_port` for the container's current address.
/// Stops once the `ssh` process is gone.
fn spawn_docker_listener(
    local_port: u16,
    generation: u64,
    socks_port: u16,
    address: Arc<crate::ssh_docker::DockerAddress>,
    child: Arc<Mutex<Child>>,
) -> Result<(), String> {
    let listener = TcpListener::bind(("127.0.0.1", local_port))
        .and_then(|l| l.set_nonblocking(true).map(|_| l))
        .map_err(|e| format!("Failed to bind local port {}: {}", local_port, e))?;
    let runtime = Runtime::new().map_err(|e| format!("Failed to start Tokio runtime: {}", e))?;
    thread::spawn(move || {
        runtime.block_on(async move {
            let listener = match tokio::net::TcpListener::from_std(listener) {
                Ok(listener) => listener,
                Err(e) => {
                    eprintln!(
                        "[SSH Tunnel Error] Failed to configure async listener: {}",
                        e
                    );
                    return;
                }
            };
            while is_child_running(&child) {
                let accept = tokio::time::timeout(
                    Duration::from_millis(SSH_ACCEPT_POLL_MS),
                    listener.accept(),
                )
                .await;
                let Ok(Ok((mut stream, _))) = accept else {
                    continue;
                };
                let address = address.clone();
                tokio::spawn(async move {
                    let (ip, port) = match address.current() {
                        Some(Ok(address)) => address,
                        Some(Err(e)) => {
                            eprintln!("[SSH Tunnel Error] {}", e);
                            note_forward_error_for_generation(local_port, generation, Some(e));
                            return;
                        }
                        None => return,
                    };
                    let upstream = async {
                        let mut upstream =
                            tokio::net::TcpStream::connect(("127.0.0.1", socks_port)).await?;
                        crate::ssh_socks5::connect_without_auth(&mut upstream, &ip, port).await?;
                        Ok::<_, std::io::Error>(upstream)
                    };
                    match upstream.await {
                        Ok(mut upstream) => {
                            note_forward_error_for_generation(local_port, generation, None);
                            if let Err(e) = copy_bidirectional(&mut stream, &mut upstream).await {
                                eprintln!("[SSH Tunnel Error] Forwarding failed: {}", e);
                            }
                        }
                        Err(e) => {
                            eprintln!(
                                "[SSH Tunnel Error] Failed to reach the target at {}:{}: {}",
                                ip, port, e
                            );
                            let target = format!("{}:{}", ip, port);
                            note_forward_error_for_generation(
                                local_port,
                                generation,
                                Some(unreachable_target(&target, e)),
                            );
                        }
                    }
                });
            }
        });
    });
    Ok(())
}

/// Whether the `ssh` child process behind a system SSH tunnel is still running.
fn is_child_running(child: &Mutex<Child>) -> bool {
    match child.lock() {
        Ok(mut c) => matches!(c.try_wait(), Ok(None)),
        Err(_) => false,
    }
}

pub fn stop_all_tunnels() {
    if let Some(tunnels) = TUNNELS.get() {
        if let Ok(mut guard) = tunnels.lock() {
            for (_, tunnel) in guard.drain() {
                tunnel.stop();
            }
        }
    }
}

/// Test an SSH connection without creating a tunnel
pub fn test_ssh_connection(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    ssh_allow_passphrase_prompt: bool,
) -> Result<String, String> {
    test_ssh_connection_with_askpass(
        ssh_host,
        ssh_port,
        ssh_user,
        ssh_password,
        ssh_key_file,
        ssh_key_passphrase,
        ssh_allow_passphrase_prompt,
        None,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn test_ssh_connection_with_askpass(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    ssh_allow_passphrase_prompt: bool,
    askpass_server: Option<crate::askpass::AskpassServer>,
    tcp_host: Option<&str>,
    tcp_port: Option<u16>,
) -> Result<String, String> {
    ssh_exec_with_askpass(
        ssh_host,
        ssh_port,
        ssh_user,
        ssh_password,
        ssh_key_file,
        ssh_key_passphrase,
        ssh_allow_passphrase_prompt,
        askpass_server,
        tcp_host,
        tcp_port,
        None,
    )?;
    eprintln!("[SSH Test] Connection successful!");
    Ok(format!(
        "SSH connection to {}@{}:{} established successfully!",
        ssh_user, ssh_host, ssh_port
    ))
}

/// Logs in like [`test_ssh_connection_with_askpass`] and runs `command` on
/// the SSH host, returning its standard output.
#[allow(clippy::too_many_arguments)]
pub fn run_ssh_command_with_askpass(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    ssh_allow_passphrase_prompt: bool,
    askpass_server: Option<crate::askpass::AskpassServer>,
    tcp_host: Option<&str>,
    tcp_port: Option<u16>,
    command: &str,
) -> Result<String, String> {
    ssh_exec_with_askpass(
        ssh_host,
        ssh_port,
        ssh_user,
        ssh_password,
        ssh_key_file,
        ssh_key_passphrase,
        ssh_allow_passphrase_prompt,
        askpass_server,
        tcp_host,
        tcp_port,
        Some(command),
    )
}

/// One SSH login. With `command` it runs on the host and its stdout is
/// returned; without, the login itself is the check (system `ssh` runs
/// `exit`, russh only authenticates).
#[allow(clippy::too_many_arguments)]
fn ssh_exec_with_askpass(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    ssh_allow_passphrase_prompt: bool,
    askpass_server: Option<crate::askpass::AskpassServer>,
    tcp_host: Option<&str>,
    tcp_port: Option<u16>,
    command: Option<&str>,
) -> Result<String, String> {
    let expanded_key_file = ssh_key_file.map(crate::path_vars::expand);
    let ssh_key_file = expanded_key_file.as_deref();
    let use_system_ssh = should_use_system_ssh(ssh_password, ssh_key_file);
    let connect_host = tcp_host.unwrap_or(ssh_host);
    let connect_port = tcp_port.unwrap_or(ssh_port);
    let upstream_forward = tcp_port
        .filter(|_| tcp_host == Some("127.0.0.1"))
        .map(|port| (port, current_forward_error_seq(port)));
    eprintln!(
        "[SSH Test] Testing connection to {}:{} (Connect={}:{}) as {} (UseSystemSSH={}, AllowPrompt={})",
        ssh_host, ssh_port, connect_host, connect_port, ssh_user, use_system_ssh, ssh_allow_passphrase_prompt
    );

    let result = if use_system_ssh {
        match test_ssh_connection_system(
            ssh_host,
            ssh_port,
            ssh_user,
            ssh_password,
            ssh_key_file,
            ssh_key_passphrase,
            ssh_allow_passphrase_prompt,
            askpass_server,
            connect_host,
            connect_port,
            command,
        ) {
            Err(e) if should_fall_back_to_russh(&e, ssh_password, ssh_key_passphrase) => {
                eprintln!(
                    "[SSH Test] In-app askpass unavailable ({}); using russh for the supplied credentials",
                    e
                );
                test_ssh_connection_russh(
                    ssh_host,
                    ssh_port,
                    ssh_user,
                    ssh_password,
                    ssh_key_file,
                    ssh_key_passphrase,
                    connect_host,
                    connect_port,
                    command,
                )
            }
            other => other,
        }
    } else {
        test_ssh_connection_russh(
            ssh_host,
            ssh_port,
            ssh_user,
            ssh_password,
            ssh_key_file,
            ssh_key_passphrase,
            connect_host,
            connect_port,
            command,
        )
    };
    result.map_err(|err| attach_upstream_forward_error(err, upstream_forward))
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(not(test), allow(dead_code))]
fn build_test_ssh_system_args(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    ssh_allow_passphrase_prompt: bool,
    connect_host: &str,
    connect_port: u16,
) -> Vec<String> {
    build_ssh_exec_system_args(
        ssh_host,
        ssh_port,
        ssh_user,
        ssh_password,
        ssh_key_file,
        ssh_key_passphrase,
        ssh_allow_passphrase_prompt,
        connect_host,
        connect_port,
        "exit",
    )
}

#[allow(clippy::too_many_arguments)]
fn build_ssh_exec_system_args(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    ssh_allow_passphrase_prompt: bool,
    connect_host: &str,
    connect_port: u16,
    remote_command: &str,
) -> Vec<String> {
    let via_forward = connect_host != ssh_host || connect_port != ssh_port;
    let destination = format!("{}@{}", ssh_user, ssh_host);

    let mut args = Vec::with_capacity(24);
    args.extend([
        "-o".to_string(),
        batch_mode_arg(
            ssh_allow_passphrase_prompt,
            ssh_password,
            ssh_key_passphrase,
        )
        .to_string(),
        "-o".to_string(),
        "ConnectTimeout=10".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=accept-new".to_string(),
    ]);

    if via_forward || connect_port != DEFAULT_SSH_PORT {
        args.push("-p".to_string());
        args.push(connect_port.to_string());
    }

    if via_forward {
        args.push("-o".to_string());
        args.push(format!("Hostname={}", connect_host));
        args.push("-o".to_string());
        args.push("ProxyJump=none".to_string());
        args.push("-o".to_string());
        args.push("ProxyCommand=none".to_string());
        args.push("-o".to_string());
        args.push(host_key_alias_arg(ssh_host, ssh_port));
    }

    if let Some(key) = ssh_key_file.filter(|k| !k.trim().is_empty()) {
        args.push("-o".to_string());
        args.push("IdentitiesOnly=yes".to_string());
        args.push("-i".to_string());
        args.push(key.to_string());
    }

    args.push(destination);
    args.push(remote_command.to_string());
    args
}

/// Test SSH connection using system ssh command (supports ~/.ssh/config)
#[allow(clippy::too_many_arguments)]
fn test_ssh_connection_system(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    ssh_allow_passphrase_prompt: bool,
    askpass_server: Option<crate::askpass::AskpassServer>,
    connect_host: &str,
    connect_port: u16,
    remote_command: Option<&str>,
) -> Result<String, String> {
    eprintln!("[SSH Test] Using system SSH (supports ~/.ssh/config)");

    let args = build_ssh_exec_system_args(
        ssh_host,
        ssh_port,
        ssh_user,
        ssh_password,
        ssh_key_file,
        ssh_key_passphrase,
        ssh_allow_passphrase_prompt,
        connect_host,
        connect_port,
        remote_command.unwrap_or("exit"),
    );

    eprintln!("[SSH Test] Executing: ssh {:?}", args);

    let mut command = create_ssh_command();
    command.args(&args);

    // Keep the askpass server alive while ssh runs: prompts can arrive at any
    // point until the process exits.
    let _askpass_server = configure_askpass(
        &mut command,
        ssh_allow_passphrase_prompt,
        ssh_password,
        ssh_key_file,
        ssh_key_passphrase,
        askpass_server,
    )?;

    // A remote command (container or kubectl discovery) can stall on a live
    // login; bound it so the request and its jump hops are released.
    let output = match remote_command {
        Some(_) => crate::tunnel_processes::output_within(&mut command, REMOTE_COMMAND_TIMEOUT),
        None => command.output(),
    }
    .map_err(|e| match (e.kind(), remote_command) {
        (std::io::ErrorKind::TimedOut, Some(remote_command)) => format!(
            "'{}' timed out on the SSH host after {}s",
            remote_command,
            REMOTE_COMMAND_TIMEOUT.as_secs()
        ),
        _ => format!(
            "Failed to execute ssh command: {}. Ensure 'ssh' is in PATH.",
            e
        ),
    })?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        let secrets = collect_ssh_secrets(ssh_password, ssh_key_passphrase);
        let stderr = redact_ssh_secrets(&String::from_utf8_lossy(&output.stderr), &secrets);
        let err = match remote_command {
            // ssh exits with 255 for its own errors; any other code is the
            // remote command's.
            Some(remote_command) if output.status.code() != Some(255) => {
                format!(
                    "'{}' failed on the SSH host: {}",
                    remote_command,
                    stderr.trim()
                )
            }
            _ => format!("SSH connection failed: {}", stderr.trim()),
        };
        eprintln!("[SSH Test Error] {}", err);
        Err(err)
    }
}

/// Async helper for testing SSH connection
#[allow(clippy::too_many_arguments)]
async fn test_ssh_connection_russh_async(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    connect_host: &str,
    connect_port: u16,
    command: Option<&str>,
) -> Result<String, String> {
    let config = Arc::new(client::Config::default());
    let addr = format!("{}:{}", connect_host, connect_port);
    let mut handle = client::connect(
        config,
        addr,
        RusshClientHandler {
            ssh_host: ssh_host.to_string(),
            ssh_port,
        },
    )
    .await
    .map_err(|e| {
        format!(
            "Failed to connect to SSH server {}:{}: {}",
            ssh_host, ssh_port, e
        )
    })?;

    let authenticated = authenticate_handle(
        &mut handle,
        ssh_user,
        ssh_password,
        ssh_key_file,
        ssh_key_passphrase,
    )
    .await?;

    if !authenticated {
        let err = "SSH authentication failed".to_string();
        eprintln!("[SSH Test Error] {}", err);
        return Err(err);
    }

    match command {
        Some(command) => russh_exec(&handle, command).await,
        None => Ok(String::new()),
    }
}

/// Runs `command` on an authenticated session and returns its stdout.
async fn russh_exec(
    handle: &client::Handle<RusshClientHandler>,
    command: &str,
) -> Result<String, String> {
    let failed = |e: russh::Error| format!("Failed to run '{}' on the SSH host: {}", command, e);
    let mut channel = handle.channel_open_session().await.map_err(failed)?;
    channel.exec(true, command).await.map_err(failed)?;
    let (mut stdout, mut stderr, mut status) = (Vec::new(), Vec::new(), None);
    let collect = async {
        while let Some(message) = channel.wait().await {
            match message {
                russh::ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                russh::ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
                russh::ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                russh::ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(SSH_AUTH_TIMEOUT_SECS), collect)
        .await
        .map_err(|_| format!("'{}' timed out on the SSH host", command))?;
    match status {
        Some(0) | None => Ok(String::from_utf8_lossy(&stdout).into_owned()),
        Some(_) => Err(format!(
            "'{}' failed on the SSH host: {}",
            command,
            String::from_utf8_lossy(&stderr).trim()
        )),
    }
}

/// Test SSH connection using russh (for password authentication)
#[allow(clippy::too_many_arguments)]
fn test_ssh_connection_russh(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    connect_host: &str,
    connect_port: u16,
    command: Option<&str>,
) -> Result<String, String> {
    eprintln!("[SSH Test] Using russh for authentication");
    let command = command.map(str::to_string);

    // Convert parameters to owned strings for the thread
    let ssh_host = ssh_host.to_string();
    let ssh_user = ssh_user.to_string();
    let ssh_password = ssh_password.map(|s| s.to_string());
    let ssh_key_file = ssh_key_file.map(|s| s.to_string());
    let ssh_key_passphrase = ssh_key_passphrase.map(|s| s.to_string());
    let connect_host = connect_host.to_string();

    // Use std::thread::spawn to run in a completely separate OS thread
    // This avoids any Tokio runtime nesting issues
    std::thread::spawn(move || {
        let runtime =
            Runtime::new().map_err(|e| format!("Failed to start Tokio runtime: {}", e))?;
        runtime.block_on(test_ssh_connection_russh_async(
            &ssh_host,
            ssh_port,
            &ssh_user,
            ssh_password.as_deref(),
            ssh_key_file.as_deref(),
            ssh_key_passphrase.as_deref(),
            &connect_host,
            connect_port,
            command.as_deref(),
        ))
    })
    .join()
    .map_err(|e| format!("Thread panicked: {:?}", e))?
}

const ASKPASS_UNAVAILABLE_PREFIX: &str = "Could not start the in-app SSH prompt";

/// Offer only the selected private key. Without this, OpenSSH also tries
/// agent and default identities, and a passphrase-protected key is never the
/// one the server accepts.
fn push_identity_args(args: &mut Vec<String>, ssh_key_file: Option<&str>) {
    if let Some(key) = ssh_key_file.filter(|k| !k.trim().is_empty()) {
        args.push("-o".to_string());
        args.push("IdentitiesOnly=yes".to_string());
        args.push("-i".to_string());
        args.push(key.to_string());
    }
}

fn batch_mode_arg(
    allow_prompt: bool,
    ssh_password: Option<&str>,
    ssh_key_passphrase: Option<&str>,
) -> &'static str {
    if allow_prompt || has_injected_secret(ssh_password, ssh_key_passphrase) {
        "BatchMode=no"
    } else {
        "BatchMode=yes"
    }
}

fn has_injected_secret(ssh_password: Option<&str>, ssh_key_passphrase: Option<&str>) -> bool {
    !is_empty_or_whitespace(ssh_password) || !is_empty_or_whitespace(ssh_key_passphrase)
}

fn should_fall_back_to_russh(
    err: &str,
    ssh_password: Option<&str>,
    ssh_key_passphrase: Option<&str>,
) -> bool {
    err.starts_with(ASKPASS_UNAVAILABLE_PREFIX)
        && has_injected_secret(ssh_password, ssh_key_passphrase)
}

/// Wire ssh's askpass machinery to the in-app prompt bridge. Stored secrets are
/// returned for matching prompts even when the user did not opt into a modal.
/// A failure here is returned to the caller: forcing `SSH_ASKPASS_REQUIRE`
/// without `SSH_ASKPASS` makes macOS OpenSSH exec `/usr/X11R6/bin/ssh-askpass`,
/// which is not installed.
fn configure_askpass(
    command: &mut Command,
    ssh_allow_passphrase_prompt: bool,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
    askpass_server: Option<crate::askpass::AskpassServer>,
) -> Result<Option<crate::askpass::AskpassServer>, String> {
    let password = ssh_password.filter(|p| !p.trim().is_empty());
    let key_passphrase = ssh_key_passphrase.filter(|p| !p.trim().is_empty());
    let key_path = ssh_key_file.filter(|p| !p.trim().is_empty());
    if !ssh_allow_passphrase_prompt && password.is_none() && key_passphrase.is_none() {
        return Ok(None);
    }
    let options = crate::askpass::AskpassOptions {
        password: password.map(str::to_string),
        key_passphrase: key_passphrase.map(str::to_string),
        key_path: key_path.map(str::to_string),
        allow_ui: ssh_allow_passphrase_prompt,
    };
    let server = askpass_server
        .map(Ok)
        .unwrap_or_else(|| crate::askpass::start_frontend_server_with(options));
    match server {
        Ok(server) => {
            server.configure_command(command)?;
            eprintln!(
                "[SSH Tunnel] In-app askpass bridge active at {}",
                server.endpoint()
            );
            Ok(Some(server))
        }
        Err(e) => Err(format!(
            "{ASKPASS_UNAVAILABLE_PREFIX} ({e}). Tabularis supplies this prompt itself; \
             a system askpass program such as /usr/X11R6/bin/ssh-askpass is not required."
        )),
    }
}

/// Authenticate with the selected key when one is set, then with the account
/// password. Password auth also tries keyboard-interactive, which is what many
/// OpenSSH servers offer instead of the password method.
async fn authenticate_handle(
    handle: &mut client::Handle<RusshClientHandler>,
    ssh_user: &str,
    ssh_password: Option<&str>,
    ssh_key_file: Option<&str>,
    ssh_key_passphrase: Option<&str>,
) -> Result<bool, String> {
    let password = ssh_password.filter(|p| !p.trim().is_empty());
    let passphrase = ssh_key_passphrase.filter(|p| !p.trim().is_empty());

    if let Some(key_path) = ssh_key_file.filter(|p| !p.trim().is_empty()) {
        eprintln!("[SSH] Authenticating with key file: {}", key_path);
        match russh_keys::load_secret_key(Path::new(key_path), passphrase) {
            Ok(key) => {
                let ok = handle
                    .authenticate_publickey(ssh_user, Arc::new(key))
                    .await
                    .map_err(|e| format!("SSH key authentication failed: {}", e))?;
                if ok {
                    return Ok(true);
                }
                if password.is_none() {
                    return Ok(false);
                }
                eprintln!("[SSH] Selected key was rejected; trying account password");
            }
            Err(e) => {
                if password.is_none() {
                    return Err(format!("SSH key authentication failed: {}", e));
                }
                eprintln!(
                    "[SSH] Could not use selected key ({}); trying account password",
                    e
                );
            }
        }
    }

    if let Some(password) = password {
        eprintln!(
            "[SSH] Authenticating with password (length: {})",
            password.len()
        );
        return authenticate_password(handle, ssh_user, password).await;
    }

    let err = "No SSH credentials provided for russh".to_string();
    eprintln!("[SSH Tunnel Error] {}", err);
    Err(err)
}

async fn authenticate_password(
    handle: &mut client::Handle<RusshClientHandler>,
    ssh_user: &str,
    password: &str,
) -> Result<bool, String> {
    let ok = handle
        .authenticate_password(ssh_user, password)
        .await
        .map_err(|e| format!("SSH password authentication failed: {}", e))?;
    if ok {
        return Ok(true);
    }

    eprintln!("[SSH] Password method rejected; trying keyboard-interactive");
    use russh::client::KeyboardInteractiveAuthResponse;
    let mut pending = handle
        .authenticate_keyboard_interactive_start(ssh_user, None::<String>)
        .await
        .map_err(|e| format!("SSH password authentication failed: {}", e))?;
    for _ in 0..8 {
        match pending {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                if !prompts
                    .iter()
                    .any(|prompt| prompt.prompt.to_ascii_lowercase().contains("password"))
                {
                    return Ok(false);
                }
                let answers = prompts
                    .iter()
                    .map(|prompt| password_for_prompt(&prompt.prompt, password))
                    .collect();
                pending = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .map_err(|e| format!("SSH password authentication failed: {}", e))?;
            }
        }
    }
    Ok(false)
}

fn password_for_prompt(prompt: &str, password: &str) -> String {
    if prompt.to_ascii_lowercase().contains("password") {
        password.to_string()
    } else {
        String::new()
    }
}

/// `ssh` options that end the process once the server stops answering, so a
/// silently dropped connection shows up in `is_alive` and is reopened.
pub fn keepalive_args() -> [String; 4] {
    [
        "-o".to_string(),
        format!("ServerAliveInterval={SSH_KEEPALIVE_INTERVAL_SECS}"),
        "-o".to_string(),
        format!("ServerAliveCountMax={SSH_KEEPALIVE_MAX}"),
    ]
}

/// russh settings for a tunnel session; the keepalives match
/// [`keepalive_args`].
fn tunnel_client_config() -> client::Config {
    client::Config {
        keepalive_interval: Some(Duration::from_secs(SSH_KEEPALIVE_INTERVAL_SECS)),
        keepalive_max: SSH_KEEPALIVE_MAX,
        ..client::Config::default()
    }
}

/// `ssh` arguments that open the local listener for `target`.
pub fn forward_args(target: &ForwardTarget, local_port: u16) -> [String; 2] {
    match target {
        ForwardTarget::Fixed { host, port } => [
            "-L".to_string(),
            format!("127.0.0.1:{}:{}:{}", local_port, host, port),
        ],
        ForwardTarget::UnixSocket { path } => [
            "-L".to_string(),
            format!("127.0.0.1:{}:{}", local_port, path),
        ],
        // The tunnel's own listener sits in front of this dynamic forward
        // and picks the container's current address per connection.
        ForwardTarget::Socks5 | ForwardTarget::Watched(_) => {
            ["-D".to_string(), format!("127.0.0.1:{}", local_port)]
        }
    }
}

/// Cache key for a SOCKS5 (dynamic forward) tunnel. Distinct from
/// [`build_tunnel_key`], so a fixed and a dynamic tunnel through the same
/// bastion never share an entry.
pub fn build_socks5_tunnel_key(ssh_user: &str, ssh_host: &str, ssh_port: u16) -> String {
    format!("{}@{}:{}->socks5", ssh_user, ssh_host, ssh_port)
}

/// Build tunnel map key from SSH parameters.
/// This is a pure function that can be tested in isolation.
#[inline]
pub fn build_tunnel_key(
    ssh_user: &str,
    ssh_host: &str,
    ssh_port: u16,
    target: &ForwardTarget,
) -> String {
    match target {
        ForwardTarget::Fixed { host, port } => {
            format!("{}@{}:{}:{}->{}", ssh_user, ssh_host, ssh_port, host, port)
        }
        ForwardTarget::UnixSocket { path } => {
            format!("{}@{}:{}:socket->{}", ssh_user, ssh_host, ssh_port, path)
        }
        ForwardTarget::Socks5 => build_socks5_tunnel_key(ssh_user, ssh_host, ssh_port),
        ForwardTarget::Watched(target) => format!(
            "{}@{}:{}:{}",
            ssh_user,
            ssh_host,
            ssh_port,
            target.cache_key()
        ),
    }
}

/// Check if a string is empty or contains only whitespace.
#[inline]
fn is_empty_or_whitespace(s: Option<&str>) -> bool {
    s.map(|p| p.trim().is_empty()).unwrap_or(true)
}

/// System OpenSSH is used when a private key is selected, so `-i` and
/// `IdentitiesOnly` apply that key and a stored passphrase or password can be
/// supplied through the in-app askpass helper. Password-only auth stays on
/// russh, which can send the password without a prompt program.
#[inline]
pub fn should_use_system_ssh(ssh_password: Option<&str>, ssh_key_file: Option<&str>) -> bool {
    !is_empty_or_whitespace(ssh_key_file) || is_empty_or_whitespace(ssh_password)
}

#[cfg(test)]
mod docker_live_tests;

#[cfg(test)]
mod tests {
    use super::*;

    mod is_alive_tests {
        use super::*;

        fn russh_tunnel(running: bool) -> SshTunnel {
            SshTunnel::russh_for_test(0, running, None)
        }

        #[test]
        fn test_running_russh_tunnel_is_alive() {
            assert!(russh_tunnel(true).is_alive());
        }

        #[test]
        fn test_russh_tunnel_whose_loop_ended_is_dead() {
            assert!(!russh_tunnel(false).is_alive());
        }

        #[test]
        fn test_stopped_russh_tunnel_is_dead() {
            let tunnel = russh_tunnel(true);
            tunnel.stop();
            assert!(!tunnel.is_alive());
        }

        #[cfg(unix)]
        #[test]
        fn test_system_ssh_tunnel_follows_its_process() {
            let child = Command::new("sleep").arg("30").spawn().unwrap();
            let tunnel = SshTunnel {
                local_port: 0,
                socks5_credentials: None,
                generation: next_generation(),
                parent_hops: Vec::new(),
                backend: TunnelBackend::SystemSsh(Arc::new(Mutex::new(child))),
            };
            assert!(tunnel.is_alive());

            tunnel.stop();
            if let TunnelBackend::SystemSsh(child) = &tunnel.backend {
                child.lock().unwrap().wait().unwrap();
            }
            assert!(!tunnel.is_alive());
        }

        #[cfg(unix)]
        #[test]
        fn test_exited_child_is_not_running() {
            let mut child = Command::new("true").spawn().unwrap();
            child.wait().unwrap();
            assert!(!is_child_running(&Mutex::new(child)));
        }
    }

    mod build_tunnel_key_tests {
        use super::*;

        fn tcp(host: &str, port: u16) -> ForwardTarget {
            ForwardTarget::Fixed {
                host: host.to_string(),
                port,
            }
        }

        #[test]
        fn test_basic_key_format() {
            let key = build_tunnel_key("user", "host.example.com", 22, &tcp("db.internal", 3306));
            assert_eq!(key, "user@host.example.com:22:db.internal->3306");
        }

        #[test]
        fn test_non_standard_port() {
            let key = build_tunnel_key("admin", "jump.server", 2222, &tcp("localhost", 5432));
            assert_eq!(key, "admin@jump.server:2222:localhost->5432");
        }

        #[test]
        fn test_empty_user() {
            let key = build_tunnel_key("", "host", 22, &tcp("remote", 80));
            assert_eq!(key, "@host:22:remote->80");
        }

        #[test]
        fn test_unix_socket_destination() {
            let target = ForwardTarget::UnixSocket {
                path: "/var/run/mysqld/mysqld.sock".to_string(),
            };
            let key = build_tunnel_key("user", "host", 22, &target);
            assert_eq!(key, "user@host:22:socket->/var/run/mysqld/mysqld.sock");
        }

        #[test]
        fn test_socket_and_tcp_keys_differ() {
            let socket = ForwardTarget::UnixSocket {
                path: "/tmp/db.sock".to_string(),
            };
            assert_ne!(
                build_tunnel_key("user", "host", 22, &socket),
                build_tunnel_key("user", "host", 22, &tcp("/tmp/db.sock", 0))
            );
        }
    }

    mod forward_args_tests {
        use super::*;

        #[test]
        fn fixed_target_is_a_local_forward() {
            let target = ForwardTarget::Fixed {
                host: "db.internal".to_string(),
                port: 5432,
            };
            assert_eq!(
                forward_args(&target, 40000),
                ["-L", "127.0.0.1:40000:db.internal:5432"]
            );
        }

        #[test]
        fn unix_socket_target_is_a_streamlocal_forward() {
            let target = ForwardTarget::UnixSocket {
                path: "/var/run/postgresql/.s.PGSQL.5432".to_string(),
            };
            assert_eq!(
                forward_args(&target, 15000),
                ["-L", "127.0.0.1:15000:/var/run/postgresql/.s.PGSQL.5432"]
            );
        }

        #[test]
        fn socks5_target_is_a_dynamic_forward() {
            assert_eq!(
                forward_args(&ForwardTarget::Socks5, 40000),
                ["-D", "127.0.0.1:40000"]
            );
        }

        #[test]
        fn keepalives_end_a_session_after_45_silent_seconds() {
            assert_eq!(
                keepalive_args(),
                [
                    "-o",
                    "ServerAliveInterval=15",
                    "-o",
                    "ServerAliveCountMax=3"
                ]
            );
            let config = tunnel_client_config();
            assert_eq!(config.keepalive_interval, Some(Duration::from_secs(15)));
            assert_eq!(config.keepalive_max, 3);
        }

        #[test]
        fn socks5_key_differs_from_any_fixed_key() {
            let socks5 = build_socks5_tunnel_key("user", "jump", 22);
            assert_eq!(socks5, "user@jump:22->socks5");
            assert_ne!(
                socks5,
                build_tunnel_key(
                    "user",
                    "jump",
                    22,
                    &ForwardTarget::Fixed {
                        host: "localhost".to_string(),
                        port: 27017,
                    },
                )
            );
        }
    }

    mod should_use_system_ssh_tests {
        use super::*;

        #[test]
        fn test_none_password_uses_system() {
            assert!(should_use_system_ssh(None, None));
        }

        #[test]
        fn test_empty_password_uses_system() {
            assert!(should_use_system_ssh(Some(""), None));
        }

        #[test]
        fn test_whitespace_password_uses_system() {
            assert!(should_use_system_ssh(Some("   "), Some("  ")));
        }

        #[test]
        fn test_valid_password_uses_russh() {
            assert!(!should_use_system_ssh(Some("secret"), None));
        }

        #[test]
        fn test_password_with_spaces_uses_russh() {
            assert!(!should_use_system_ssh(Some("my password"), None));
        }

        #[test]
        fn test_selected_key_uses_system_ssh_even_with_password() {
            assert!(should_use_system_ssh(
                Some("secret"),
                Some("/tmp/id_ed25519")
            ));
        }
    }

    mod ssh_command_args_tests {
        use super::*;

        #[test]
        fn test_selected_key_is_forced() {
            let mut args = Vec::new();
            push_identity_args(&mut args, Some("/tmp/id_ed25519"));
            assert_eq!(
                args,
                vec!["-o", "IdentitiesOnly=yes", "-i", "/tmp/id_ed25519"]
            );
        }

        #[test]
        fn test_stored_passphrase_disables_batch_mode() {
            assert_eq!(batch_mode_arg(false, None, Some("secret")), "BatchMode=no");
            assert_eq!(batch_mode_arg(false, None, None), "BatchMode=yes");
        }
    }

    mod is_empty_or_whitespace_tests {
        use super::*;

        #[test]
        fn test_none_is_empty() {
            assert!(is_empty_or_whitespace(None));
        }

        #[test]
        fn test_empty_string_is_empty() {
            assert!(is_empty_or_whitespace(Some("")));
        }

        #[test]
        fn test_whitespace_is_empty() {
            assert!(is_empty_or_whitespace(Some("  \t\n  ")));
        }

        #[test]
        fn test_content_is_not_empty() {
            assert!(!is_empty_or_whitespace(Some("content")));
        }

        #[test]
        fn test_content_with_whitespace_is_not_empty() {
            assert!(!is_empty_or_whitespace(Some("  content  ")));
        }
    }

    mod password_for_prompt_tests {
        use super::*;

        #[test]
        fn test_password_prompt_returns_password() {
            assert_eq!(
                password_for_prompt("user@host's password: ", "account-secret"),
                "account-secret"
            );
        }

        #[test]
        fn test_verification_code_is_not_answered() {
            assert_eq!(
                password_for_prompt("Verification code:", "account-secret"),
                ""
            );
        }
    }

    mod test_ssh_system_args_tests {
        use super::*;

        #[test]
        fn test_direct_connection_omits_host_key_alias() {
            let args = build_test_ssh_system_args(
                "bastion.internal",
                22,
                "deploy",
                None,
                None,
                None,
                false,
                "bastion.internal",
                22,
            );
            assert!(!args.iter().any(|a| a.starts_with("HostKeyAlias=")));
            assert!(args.contains(&"deploy@bastion.internal".to_string()));
        }

        #[test]
        fn test_forwarded_jump_hop_dials_local_port_with_host_key_alias() {
            let args = build_test_ssh_system_args(
                "db-bastion.internal",
                22,
                "deploy",
                None,
                Some("/home/u/.ssh/id_ed25519"),
                None,
                false,
                "127.0.0.1",
                54321,
            );
            assert!(args.contains(&"-p".to_string()));
            assert!(args.contains(&"54321".to_string()));
            assert!(args.contains(&"Hostname=127.0.0.1".to_string()));
            assert!(args.contains(&"ProxyJump=none".to_string()));
            assert!(args.contains(&"ProxyCommand=none".to_string()));
            assert!(args.contains(&"HostKeyAlias=db-bastion.internal".to_string()));
            assert!(args.contains(&"deploy@db-bastion.internal".to_string()));
        }

        #[test]
        fn test_forwarded_jump_hop_preserves_non_default_port_in_host_key_alias() {
            let args = build_test_ssh_system_args(
                "db-bastion.internal",
                2222,
                "deploy",
                None,
                Some("/home/u/.ssh/id_ed25519"),
                None,
                false,
                "127.0.0.1",
                54321,
            );
            assert!(args.contains(&"-p".to_string()));
            assert!(args.contains(&"54321".to_string()));
            assert!(args.contains(&"Hostname=127.0.0.1".to_string()));
            assert!(args.contains(&"HostKeyAlias=[db-bastion.internal]:2222".to_string()));
            assert!(args.contains(&"deploy@db-bastion.internal".to_string()));
        }
    }

    mod stderr_surfacing_tests {
        use super::*;

        #[test]
        fn parse_forward_error_line_extracts_open_failed_and_connect_to_reasons() {
            assert_eq!(
                parse_forward_error_line(
                    "channel 2: open failed: connect failed: Connection refused",
                    "bastion2:22",
                ),
                Some(
                    "The SSH host could not connect to bastion2:22: connect failed: Connection refused"
                        .to_string()
                )
            );
            assert_eq!(
                parse_forward_error_line(
                    "connect_to bastion2 port 22: failed.\r",
                    "bastion2:22",
                ),
                Some(
                    "The SSH host could not connect to bastion2:22: connect_to bastion2 port 22: failed."
                        .to_string()
                )
            );
            assert_eq!(
                parse_forward_error_line("debug1: Connection established.", "bastion2:22"),
                None
            );
        }

        #[test]
        fn summarize_ssh_stderr_prefers_non_debug_lines_and_strips_banner() {
            let lines = vec![
                "OpenSSH_9.6p1, LibreSSL 3.3.6".to_string(),
                "debug1: Reading configuration data /etc/ssh/ssh_config".to_string(),
                "debug2: fd 3 setting O_NONBLOCK".to_string(),
                "channel 2: open failed: connect failed: Connection refused".to_string(),
                "debug1: channel 2: free: direct-tcpip".to_string(),
            ];
            assert_eq!(
                summarize_ssh_stderr(&lines, &[]),
                Some("channel 2: open failed: connect failed: Connection refused".to_string())
            );
        }

        #[test]
        fn summarize_ssh_stderr_falls_back_to_tail_debug_lines_when_no_errors() {
            let lines: Vec<String> = (1..=8)
                .map(|i| format!("debug1: handshake step {i}"))
                .collect();
            assert_eq!(
                summarize_ssh_stderr(&lines, &[]),
                Some(
                    [
                        "debug1: handshake step 4",
                        "debug1: handshake step 5",
                        "debug1: handshake step 6",
                        "debug1: handshake step 7",
                        "debug1: handshake step 8",
                    ]
                    .join("\n")
                )
            );
        }

        #[test]
        fn summarize_ssh_stderr_redacts_secrets_and_passphrases() {
            let lines = vec![
                "ssh: failed with pass and passphrase-123 and acct-secret and RED".to_string(),
            ];
            let summary =
                summarize_ssh_stderr(&lines, &["pass", "passphrase-123", "acct-secret", "RED"])
                    .unwrap();
            assert!(!summary.contains("passphrase-123"));
            assert!(!summary.contains("acct-secret"));
            assert!(!summary.contains("pass"));
            assert_eq!(
                summary,
                "ssh: failed with [REDACTED] and [REDACTED] and [REDACTED] and [REDACTED]"
            );
        }

        #[test]
        fn redact_ssh_secrets_masks_overlapping_spans_at_different_offsets() {
            assert_eq!(
                redact_ssh_secrets("err: abcPRIVATE!", &["abc", "cPRIVATE"]),
                "err: [REDACTED]!"
            );
            assert_eq!(redact_ssh_secrets("ababa", &["aba"]), "[REDACTED]");
        }

        #[test]
        fn summarize_ssh_stderr_redacts_boundary_whitespace_secrets_before_trim() {
            let lines_trailing = vec!["notice: key-secret ".to_string()];
            let summary_trailing = summarize_ssh_stderr(&lines_trailing, &["key-secret "]).unwrap();
            assert_eq!(summary_trailing, "notice: [REDACTED]");
            assert!(!summary_trailing.contains("key-secret"));

            let lines_leading = vec![" key-secret: denied".to_string()];
            let summary_leading = summarize_ssh_stderr(&lines_leading, &[" key-secret"]).unwrap();
            assert_eq!(summary_leading, "[REDACTED]: denied");
            assert!(!summary_leading.contains("key-secret"));

            let lines_exact = vec!["notice: key-secret".to_string()];
            assert_eq!(
                summarize_ssh_stderr(&lines_exact, &["key-secret"]).unwrap(),
                "notice: [REDACTED]"
            );
        }

        #[test]
        fn concurrent_dial_start_preserves_pending_parent_hop_error() {
            let parent_port = free_local_port().unwrap();
            let parent_gen = next_generation();
            register_forward_error_owner(parent_port, parent_gen);

            // Dial A starts before any error is recorded.
            let dial_a_seq = current_forward_error_seq(parent_port);

            // Parent hop records A's forwarding failure.
            let reason_a = unreachable_target("bastion2:22", "connect failed: Connection refused");
            note_forward_error_for_generation(parent_port, parent_gen, Some(reason_a.clone()));

            // Dial B starts through the same parent port before A reads its failure.
            let dial_b_seq = current_forward_error_seq(parent_port);

            // A still receives its recorded reason; B does not treat A's earlier failure as its own.
            assert_eq!(
                read_forward_error_since(parent_port, dial_a_seq),
                Some(reason_a)
            );
            assert_eq!(read_forward_error_since(parent_port, dial_b_seq), None);

            clear_forward_error_for_generation(parent_port, parent_gen);
        }

        #[test]
        fn stopping_old_tunnel_generation_does_not_clear_reused_port_error() {
            let shared_port = free_local_port().unwrap();
            let old_tunnel = SshTunnel::russh_for_test(shared_port, false, None);
            register_forward_error_owner(shared_port, old_tunnel.generation);

            // A newer tunnel reuses the released local port and records an error.
            let new_tunnel = SshTunnel::russh_for_test(shared_port, true, None);
            register_forward_error_owner(shared_port, new_tunnel.generation);
            let new_reason = unreachable_target("db.internal:5432", "Connection refused");
            note_forward_error_for_generation(
                shared_port,
                new_tunnel.generation,
                Some(new_reason.clone()),
            );

            // Stopping the old cached tunnel (or a late write from it) must not affect the new one.
            old_tunnel.stop();
            note_forward_error_for_generation(
                shared_port,
                old_tunnel.generation,
                Some("stale error from old tunnel".to_string()),
            );
            assert_eq!(read_forward_error_since(shared_port, 0), Some(new_reason));

            // Stopping the owning generation cleans up its slot.
            new_tunnel.stop();
            assert_eq!(read_forward_error_since(shared_port, 0), None);
        }

        #[test]
        fn summarize_ssh_stderr_returns_none_for_empty_or_whitespace() {
            let lines = vec!["".to_string(), "   \r\n  ".to_string()];
            assert_eq!(summarize_ssh_stderr(&lines, &[]), None);
        }

        #[test]
        fn summarize_ssh_stderr_truncates_utf8_tail_preserving_fatal_error() {
            let lines = vec!["é".repeat(MAX_STDERR_SUMMARY_BYTES)];
            let summary = summarize_ssh_stderr(&lines, &[]).unwrap();
            assert!(summary.starts_with("..."));
            assert!(summary.len() <= MAX_STDERR_SUMMARY_BYTES + 3);

            let mut banner_plus_fatal: Vec<String> = (1..=9)
                .map(|i| format!("Notice {i}: {}", "x".repeat(170)))
                .collect();
            banner_plus_fatal.push("Permission denied (publickey).".to_string());
            let tail_summary = summarize_ssh_stderr(&banner_plus_fatal, &[]).unwrap();
            assert!(tail_summary.starts_with("..."));
            assert!(tail_summary.ends_with("Permission denied (publickey)."));
        }

        #[test]
        fn lossy_line_reader_continues_past_non_utf8_bytes() {
            let raw = b"Latin-1 banner: \xe9\xe8\nPermission denied (publickey).\nchannel 2: open failed: connect failed: Connection refused\n";
            let mut captured = Vec::new();
            for_each_lossy_line(&raw[..], |line| captured.push(line));
            assert_eq!(captured.len(), 3);
            assert!(captured[0].starts_with("Latin-1 banner:"));
            assert_eq!(captured[1], "Permission denied (publickey).");
            assert_eq!(
                parse_forward_error_line(&captured[2], "bastion2:22"),
                Some(
                    "The SSH host could not connect to bastion2:22: connect failed: Connection refused"
                        .to_string()
                )
            );
        }

        #[test]
        fn format_timeout_error_includes_upstream_and_stderr_when_present() {
            assert_eq!(
                format_system_ssh_timeout_error(None, None),
                SSH_TUNNEL_TIMEOUT_MESSAGE
            );
            assert_eq!(
                format_system_ssh_timeout_error(
                    Some("The SSH host could not connect to bastion2:22: connect failed: Connection refused"),
                    Some("kex_exchange_identification: Connection closed by remote host"),
                ),
                "The SSH host could not connect to bastion2:22: connect failed: Connection refused\n\
                 Timed out waiting for SSH tunnel to establish connection.\n\
                 SSH stderr: kex_exchange_identification: Connection closed by remote host"
            );
        }

        #[cfg(unix)]
        struct CapturedChild {
            child: Arc<Mutex<Child>>,
            stdout_log: Arc<Mutex<Vec<String>>>,
            stderr_log: Arc<Mutex<Vec<String>>>,
            stdout_done: Option<mpsc::Receiver<()>>,
            stderr_done: Option<mpsc::Receiver<()>>,
        }

        #[cfg(unix)]
        fn spawn_sh_with_readers(script: &str) -> CapturedChild {
            let mut child = Command::new("sh")
                .arg("-c")
                .arg(script)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            let stdout_log = Arc::new(Mutex::new(Vec::new()));
            let stderr_log = Arc::new(Mutex::new(Vec::new()));

            let stdout_done = stdout.map(|out| {
                let log = stdout_log.clone();
                let (tx, rx) = mpsc::sync_channel::<()>(1);
                thread::spawn(move || {
                    for_each_lossy_line(out, |line| push_captured_line(&log, line));
                    let _ = tx.send(());
                });
                rx
            });
            let stderr_done = stderr.map(|err| {
                let log = stderr_log.clone();
                let (tx, rx) = mpsc::sync_channel::<()>(1);
                thread::spawn(move || {
                    for_each_lossy_line(err, |line| push_captured_line(&log, line));
                    let _ = tx.send(());
                });
                rx
            });

            CapturedChild {
                child: Arc::new(Mutex::new(child)),
                stdout_log,
                stderr_log,
                stdout_done,
                stderr_done,
            }
        }

        #[cfg(unix)]
        #[test]
        fn timeout_surfaces_captured_stderr_and_redacts_passphrase() {
            let unused_port = free_local_port().unwrap();
            let captured = spawn_sh_with_readers(
                "echo 'debug1: Connecting to bastion2 port 22.' >&2; \
                 echo 'channel 2: open failed: connect failed: Connection refused (key-passphrase-secret)' >&2; \
                 sleep 30",
            );

            let err = wait_for_system_ssh_ready(
                &captured.child,
                unused_port,
                Duration::from_millis(150),
                None,
                &captured.stdout_log,
                &captured.stderr_log,
                captured.stdout_done,
                captured.stderr_done,
                None,
                &["key-passphrase-secret"],
            )
            .unwrap_err();

            assert!(err.contains(SSH_TUNNEL_TIMEOUT_MESSAGE), "err was: {err}");
            assert!(
                err.contains("connect failed: Connection refused"),
                "err was: {err}"
            );
            assert!(
                !err.contains("key-passphrase-secret"),
                "secret leaked in: {err}"
            );
            assert!(err.contains("[REDACTED]"), "err was: {err}");
            assert!(!err.contains("debug1:"), "debug noise in: {err}");
        }

        #[cfg(unix)]
        #[test]
        fn timeout_surfaces_upstream_bastion_forward_error() {
            let unused_port = free_local_port().unwrap();
            let parent_hop_port = free_local_port().unwrap();
            let parent_gen = next_generation();
            register_forward_error_owner(parent_hop_port, parent_gen);
            let start_seq = current_forward_error_seq(parent_hop_port);
            note_forward_error_for_generation(
                parent_hop_port,
                parent_gen,
                Some(unreachable_target(
                    "bastion2:22",
                    "connect failed: Name or service not known",
                )),
            );
            let captured = spawn_sh_with_readers("sleep 30");

            let err = wait_for_system_ssh_ready(
                &captured.child,
                unused_port,
                Duration::from_millis(150),
                None,
                &captured.stdout_log,
                &captured.stderr_log,
                captured.stdout_done,
                captured.stderr_done,
                Some((parent_hop_port, start_seq)),
                &[],
            )
            .unwrap_err();
            clear_forward_error_for_generation(parent_hop_port, parent_gen);

            assert!(
                err.contains(
                    "The SSH host could not connect to bastion2:22: connect failed: Name or service not known"
                ),
                "err was: {err}"
            );
            assert!(err.contains(SSH_TUNNEL_TIMEOUT_MESSAGE), "err was: {err}");
        }

        #[cfg(unix)]
        #[test]
        fn premature_exit_surfaces_upstream_forward_error_and_drains_stderr() {
            let unused_port = free_local_port().unwrap();
            let parent_hop_port = free_local_port().unwrap();
            let parent_gen = next_generation();
            register_forward_error_owner(parent_hop_port, parent_gen);
            let start_seq = current_forward_error_seq(parent_hop_port);
            note_forward_error_for_generation(
                parent_hop_port,
                parent_gen,
                Some(unreachable_target(
                    "bastion2:22",
                    "connect failed: Connection refused",
                )),
            );
            let captured = spawn_sh_with_readers(
                "echo 'kex_exchange_identification: Connection closed by remote host (my-secret-pw)' >&2; exit 255",
            );

            let err = wait_for_system_ssh_ready(
                &captured.child,
                unused_port,
                Duration::from_secs(2),
                None,
                &captured.stdout_log,
                &captured.stderr_log,
                captured.stdout_done,
                captured.stderr_done,
                Some((parent_hop_port, start_seq)),
                &["my-secret-pw"],
            )
            .unwrap_err();
            clear_forward_error_for_generation(parent_hop_port, parent_gen);

            assert!(
                err.contains(
                    "The SSH host could not connect to bastion2:22: connect failed: Connection refused"
                ),
                "err was: {err}"
            );
            assert!(
                err.contains("kex_exchange_identification: Connection closed by remote host"),
                "err was: {err}"
            );
            assert!(!err.contains("my-secret-pw"), "secret leaked in: {err}");
            assert!(err.contains("[REDACTED]"), "err was: {err}");
        }
    }
}
