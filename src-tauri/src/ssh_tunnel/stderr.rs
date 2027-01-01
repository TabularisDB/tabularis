use std::io::{BufRead, BufReader};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

pub(super) const SSH_TUNNEL_TIMEOUT_MESSAGE: &str =
    "Timed out waiting for SSH tunnel to establish connection.";
pub(super) const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(200);
pub(super) const UPSTREAM_FORWARD_ERROR_WAIT: Duration = Duration::from_millis(100);
pub(super) const MAX_CAPTURED_LOG_LINES: usize = 256;
pub(super) const MAX_CAPTURED_LINE_BYTES: usize = 8 * 1024;
pub(super) const MAX_STDERR_SUMMARY_LINES: usize = 10;
pub(super) const MAX_STDERR_DEBUG_FALLBACK_LINES: usize = 5;
pub(super) const MAX_STDERR_SUMMARY_BYTES: usize = 1024;

pub(super) fn unreachable_target(target: &str, error: impl std::fmt::Display) -> String {
    format!("The SSH host could not connect to {}: {}", target, error)
}

pub(super) fn parse_forward_error_line(line: &str, target_desc: &str) -> Option<String> {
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

pub(super) fn collect_ssh_secrets<'a>(
    ssh_password: Option<&'a str>,
    ssh_key_passphrase: Option<&'a str>,
) -> Vec<&'a str> {
    [ssh_password, ssh_key_passphrase]
        .into_iter()
        .flatten()
        .filter(|s| !s.trim().is_empty())
        .collect()
}

pub(super) fn redact_ssh_secrets(text: &str, secrets: &[&str]) -> String {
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
pub(super) fn truncate_utf8_tail(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    format!("...{}", &text[start..])
}

/// Reads lines lossily until EOF or I/O error with a bounded per-line buffer so
/// neither non-UTF-8 bytes nor a child writing without newlines can terminate
/// capture or grow memory unboundedly. The boolean argument is `true` when the
/// line exceeded the per-line byte limit (or was cut short by a read error).
pub(super) fn for_each_lossy_line<R: std::io::Read, F: FnMut(String, bool)>(reader: R, on_line: F) {
    for_each_lossy_line_with_limit(reader, MAX_CAPTURED_LINE_BYTES, on_line);
}

pub(super) fn for_each_lossy_line_with_limit<R: std::io::Read, F: FnMut(String, bool)>(
    reader: R,
    max_line_bytes: usize,
    mut on_line: F,
) {
    let mut buf_reader = BufReader::new(reader);
    let mut line = Vec::new();
    let mut skipping = false;
    // Set when a read ends right after `max_line_bytes` content bytes plus a
    // lone `\r`, until the next byte confirms whether it completes a `\r\n`.
    let mut pending_cr = false;

    loop {
        let chunk = match buf_reader.fill_buf() {
            Ok([]) => {
                if !line.is_empty() || skipping || pending_cr {
                    on_line(
                        String::from_utf8_lossy(&line).into_owned(),
                        skipping || pending_cr,
                    );
                }
                break;
            }
            Ok(chunk) => chunk,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                if !line.is_empty() || skipping || pending_cr {
                    on_line(String::from_utf8_lossy(&line).into_owned(), true);
                }
                break;
            }
        };

        if pending_cr {
            pending_cr = false;
            if chunk[0] == b'\n' {
                buf_reader.consume(1);
                on_line(String::from_utf8_lossy(&line).into_owned(), false);
                line.clear();
                continue;
            }
            // The deferred `\r` was a content byte past `max_line_bytes`.
            skipping = true;
        }

        if let Some(newline_pos) = chunk.iter().position(|&b| b == b'\n') {
            let content_end = if newline_pos > 0 && chunk[newline_pos - 1] == b'\r' {
                newline_pos - 1
            } else {
                newline_pos
            };
            let mut truncated = skipping;
            if !skipping {
                let remaining = max_line_bytes.saturating_sub(line.len());
                let take = content_end.min(remaining);
                line.extend_from_slice(&chunk[..take]);
                if take < content_end {
                    truncated = true;
                } else if newline_pos == 0 && line.last() == Some(&b'\r') {
                    line.pop();
                }
            }
            buf_reader.consume(newline_pos + 1);
            on_line(String::from_utf8_lossy(&line).into_owned(), truncated);
            line.clear();
            skipping = false;
        } else {
            let chunk_len = chunk.len();
            if !skipping {
                let remaining = max_line_bytes.saturating_sub(line.len());
                let take = chunk_len.min(remaining);
                line.extend_from_slice(&chunk[..take]);
                if take < chunk_len {
                    if chunk_len - take == 1 && chunk[take] == b'\r' {
                        pending_cr = true;
                    } else {
                        skipping = true;
                    }
                }
            }
            buf_reader.consume(chunk_len);
        }
    }
}

/// Captures complete lines into `log` and passes them to `on_complete_line`,
/// dropping any line that was truncated at `MAX_CAPTURED_LINE_BYTES` (or cut
/// short by a read error) so a secret crossing the boundary can never escape
/// downstream redaction as a partial prefix.
pub(super) fn capture_lossy_lines<R: std::io::Read, F: FnMut(&str)>(
    reader: R,
    log: &Mutex<Vec<String>>,
    mut on_complete_line: F,
) {
    for_each_lossy_line(reader, |line, truncated| {
        if truncated {
            return;
        }
        on_complete_line(&line);
        push_captured_line(log, line);
    });
}

fn is_ssh_debug_line(line: &str) -> bool {
    line.starts_with("debug1:") || line.starts_with("debug2:") || line.starts_with("debug3:")
}

fn is_ssh_banner_line(line: &str) -> bool {
    line.starts_with("OpenSSH_")
}

pub(super) fn summarize_ssh_stderr(lines: &[String], secrets: &[&str]) -> Option<String> {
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

pub(super) fn format_system_ssh_timeout_error(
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

pub(super) fn format_system_ssh_exit_error(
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

pub(super) fn push_captured_line(log: &Mutex<Vec<String>>, line: String) {
    if let Ok(mut g) = log.lock() {
        if g.len() >= MAX_CAPTURED_LOG_LINES {
            g.remove(0);
        }
        g.push(line);
    }
}

pub(super) fn drain_reader(done: Option<mpsc::Receiver<()>>) {
    if let Some(rx) = done {
        let _ = rx.recv_timeout(STDERR_DRAIN_TIMEOUT);
    }
}
