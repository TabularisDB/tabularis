use super::stderr::*;
use super::*;

#[cfg(unix)]
fn exit_status_with_code(code: i32) -> std::process::ExitStatus {
    use std::os::unix::process::ExitStatusExt;
    std::process::ExitStatus::from_raw(code << 8)
}

#[cfg(windows)]
fn exit_status_with_code(code: i32) -> std::process::ExitStatus {
    use std::os::windows::process::ExitStatusExt;
    std::process::ExitStatus::from_raw(code as u32)
}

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
        parse_forward_error_line("connect_to bastion2 port 22: failed.\r", "bastion2:22"),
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
    let lines =
        vec!["ssh: failed with pass and passphrase-123 and acct-secret and RED".to_string()];
    let summary =
        summarize_ssh_stderr(&lines, &["pass", "passphrase-123", "acct-secret", "RED"]).unwrap();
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
    note_forward_error_for_generation(parent_port, parent_gen, reason_a.clone());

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

#[cfg(unix)]
#[test]
fn sibling_dial_success_preserves_pending_forward_error_and_later_snapshot_skips_it() {
    use std::io::{Read, Write};

    // Minimal SOCKS5 server: fails the first CONNECT, succeeds on the second.
    let socks_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let socks_port = socks_listener.local_addr().unwrap().port();
    let socks_server = thread::spawn(move || {
        for succeed in [false, true] {
            let (mut sock, _) = socks_listener.accept().unwrap();
            let mut greeting = [0u8; 3];
            sock.read_exact(&mut greeting).unwrap();
            sock.write_all(&[0x05, 0x00]).unwrap();

            let mut req_head = [0u8; 5];
            sock.read_exact(&mut req_head).unwrap();
            let host_len = usize::from(req_head[4]);
            let mut tail = vec![0u8; host_len + 2];
            sock.read_exact(&mut tail).unwrap();

            if succeed {
                sock.write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .unwrap();
                sock.write_all(b"pong").unwrap();
            } else {
                sock.write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .unwrap();
            }
        }
    });

    let local_port = free_local_port().unwrap();
    let generation = next_generation();
    let child = Command::new("sleep").arg("30").spawn().unwrap();
    let child_arc = Arc::new(Mutex::new(child));
    let address = Arc::new(crate::ssh_docker::DockerAddress::new());
    let target = crate::ssh_docker::WatchTarget::Docker(crate::ssh_docker::DockerTarget {
        container: Some("db".to_string()),
        compose_project: None,
        compose_service: None,
        network: None,
        port: 5432,
    });
    address.feed(&target, "ok true bridge=127.0.0.1");

    spawn_docker_listener(
        local_port,
        generation,
        socks_port,
        address,
        child_arc.clone(),
    )
    .unwrap();

    // Dial A snapshots sequence before failing on the first SOCKS5 CONNECT.
    let dial_a_seq = current_forward_error_seq(local_port);
    let mut failed_stream = TcpStream::connect(("127.0.0.1", local_port)).unwrap();
    let mut buf = Vec::new();
    let _ = failed_stream.read_to_end(&mut buf);
    drop(failed_stream);

    // Wait for the failed dial's error to be recorded.
    let recorded_a =
        read_forward_error_since_within(local_port, dial_a_seq, Duration::from_secs(2))
            .expect("failed dial should record a forward error");
    assert!(
        recorded_a.contains("127.0.0.1:5432"),
        "unexpected error: {recorded_a}"
    );

    // A concurrent sibling dial succeeds through the same listener.
    let mut sibling_stream = TcpStream::connect(("127.0.0.1", local_port)).unwrap();
    let mut reply = String::new();
    sibling_stream.read_to_string(&mut reply).unwrap();
    assert_eq!(reply, "pong");

    // Sibling success must NOT erase A's pending error.
    assert_eq!(
        read_forward_error_since(local_port, dial_a_seq),
        Some(recorded_a)
    );

    // A later probe snapshotting after A's error does not see the older error.
    let later_probe_seq = current_forward_error_seq(local_port);
    assert_eq!(read_forward_error_since(local_port, later_probe_seq), None);

    clear_forward_error_for_generation(local_port, generation);
    if let Ok(mut c) = child_arc.lock() {
        let _ = c.kill();
        let _ = c.wait();
    }
    socks_server.join().unwrap();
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
    note_forward_error_for_generation(shared_port, new_tunnel.generation, new_reason.clone());

    // Stopping the old cached tunnel (or a late write from it) must not affect the new one.
    old_tunnel.stop();
    note_forward_error_for_generation(
        shared_port,
        old_tunnel.generation,
        "stale error from old tunnel".to_string(),
    );
    assert_eq!(read_forward_error_since(shared_port, 0), Some(new_reason));

    // Stopping the owning generation cleans up its slot.
    new_tunnel.stop();
    assert_eq!(read_forward_error_since(shared_port, 0), None);
}

#[test]
fn failed_russh_bind_does_not_replace_live_tunnel_forward_error_owner() {
    let bound_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let bound_port = bound_listener.local_addr().unwrap().port();
    let live_gen = next_generation();
    register_forward_error_owner(bound_port, live_gen);

    // A contender attempting to bind the already-owned port must fail without
    // replacing the live tunnel's owner slot.
    let contender_gen = next_generation();
    let err = SshTunnel::new_russh(
        "127.0.0.1",
        22,
        "user",
        Some("pw"),
        None,
        None,
        ForwardTarget::Fixed {
            host: "db.internal".to_string(),
            port: 5432,
        },
        bound_port,
        contender_gen,
        "127.0.0.1",
        22,
    )
    .err()
    .expect("binding an already-bound port must fail");
    assert!(
        err.contains("Failed to bind local port"),
        "unexpected err: {err}"
    );

    let live_reason = unreachable_target("db.internal:5432", "Connection refused");
    note_forward_error_for_generation(bound_port, live_gen, live_reason.clone());
    assert_eq!(read_forward_error_since(bound_port, 0), Some(live_reason));

    clear_forward_error_for_generation(bound_port, live_gen);
    drop(bound_listener);
}

#[cfg(unix)]
#[test]
fn failed_docker_listener_bind_does_not_replace_live_tunnel_forward_error_owner() {
    let bound_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let bound_port = bound_listener.local_addr().unwrap().port();
    let live_gen = next_generation();
    register_forward_error_owner(bound_port, live_gen);

    let contender_gen = next_generation();
    let child = Command::new("true").spawn().unwrap();
    let child_arc = Arc::new(Mutex::new(child));
    let address = Arc::new(crate::ssh_docker::DockerAddress::new());
    let err = spawn_docker_listener(bound_port, contender_gen, 1, address, child_arc.clone())
        .expect_err("binding an already-bound port must fail");
    let _ = child_arc.lock().unwrap().wait();
    assert!(
        err.contains("Failed to bind local port"),
        "unexpected err: {err}"
    );

    let live_reason = unreachable_target("container:5432", "Connection refused");
    note_forward_error_for_generation(bound_port, live_gen, live_reason.clone());
    assert_eq!(read_forward_error_since(bound_port, 0), Some(live_reason));

    clear_forward_error_for_generation(bound_port, live_gen);
    drop(bound_listener);
}

#[test]
fn unregistered_generation_cannot_create_or_overwrite_forward_error_slot() {
    let port = free_local_port().unwrap();
    let unregistered_gen = next_generation();

    note_forward_error_for_generation(port, unregistered_gen, "late stderr after stop".to_string());
    assert_eq!(read_forward_error_since(port, 0), None);
}

#[test]
fn reserved_local_ports_do_not_collide_while_in_flight() {
    let first = reserve_local_port().unwrap();
    let second = reserve_local_port().unwrap();
    assert_ne!(first.port(), second.port());

    let first_port = first.port();
    assert!(RESERVED_PORTS.lock().unwrap().contains(&first_port));
    drop(first);
    assert!(!RESERVED_PORTS.lock().unwrap().contains(&first_port));
    drop(second);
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
    for_each_lossy_line(&raw[..], |line, truncated| {
        assert!(!truncated);
        captured.push(line);
    });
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
fn lossy_line_reader_bounds_overlong_line_and_recovers_after_newline() {
    let mut raw = vec![b'a'; MAX_CAPTURED_LINE_BYTES + 4096];
    raw.push(b'\n');
    raw.extend_from_slice(b"Permission denied (publickey).\r\n");

    let mut captured = Vec::new();
    for_each_lossy_line(&raw[..], |line, truncated| captured.push((line, truncated)));
    assert_eq!(captured.len(), 2);
    assert_eq!(captured[0].0.len(), MAX_CAPTURED_LINE_BYTES);
    assert!(captured[0].0.bytes().all(|b| b == b'a'));
    assert!(captured[0].1);
    assert_eq!(
        captured[1],
        ("Permission denied (publickey).".to_string(), false)
    );
}

#[test]
fn lossy_line_reader_bounds_overlong_line_without_newline_at_eof() {
    let raw = vec![b'x'; MAX_CAPTURED_LINE_BYTES * 3 + 17];
    let mut captured = Vec::new();
    for_each_lossy_line(&raw[..], |line, truncated| captured.push((line, truncated)));
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].0.len(), MAX_CAPTURED_LINE_BYTES);
    assert!(captured[0].0.bytes().all(|b| b == b'x'));
    assert!(captured[0].1);
}

#[test]
fn lossy_line_reader_strips_crlf_across_chunks_and_preserves_midline_cr() {
    struct ChunkedReader<'a> {
        chunks: &'a [&'a [u8]],
        idx: usize,
    }
    impl std::io::Read for ChunkedReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.idx >= self.chunks.len() {
                return Ok(0);
            }
            let chunk = self.chunks[self.idx];
            self.idx += 1;
            let n = chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&chunk[..n]);
            Ok(n)
        }
    }

    let reader = ChunkedReader {
        chunks: &[b"abc\r", b"\n", b"1234\r5678\n", b"tail"],
        idx: 0,
    };
    let mut captured = Vec::new();
    for_each_lossy_line_with_limit(reader, 5, |line, truncated| {
        captured.push((line, truncated));
    });
    assert_eq!(
        captured,
        vec![
            ("abc".to_string(), false),
            ("1234\r".to_string(), true),
            ("tail".to_string(), false),
        ]
    );
}

#[test]
fn lossy_line_reader_keeps_exact_limit_line_when_crlf_is_split_across_reads() {
    struct ChunkedReader<'a> {
        chunks: &'a [&'a [u8]],
        idx: usize,
    }
    impl std::io::Read for ChunkedReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.idx >= self.chunks.len() {
                return Ok(0);
            }
            let chunk = self.chunks[self.idx];
            self.idx += 1;
            let n = chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&chunk[..n]);
            Ok(n)
        }
    }

    // Exact-limit line with split CRLF is kept; trailing CR followed by data or
    // EOF is still reported as truncated.
    let reader = ChunkedReader {
        chunks: &[
            b"12345\r", b"\n", b"abcde\r", b"x\n", b"fghij\r", b"\r\n", b"klmno\r",
        ],
        idx: 0,
    };
    let mut captured = Vec::new();
    for_each_lossy_line_with_limit(reader, 5, |line, truncated| {
        captured.push((line, truncated));
    });
    assert_eq!(
        captured,
        vec![
            ("12345".to_string(), false),
            ("abcde".to_string(), true),
            ("fghij".to_string(), true),
            ("klmno".to_string(), true),
        ]
    );
}

#[test]
fn truncated_stderr_line_crossing_limit_drops_secret_prefix_and_redacts_complete_lines() {
    let secret = "secret-token-98765";
    let mut raw = Vec::new();
    // Overlong line where "secret-t" sits at the end of the 8 KiB window.
    raw.extend(std::iter::repeat_n(b'a', MAX_CAPTURED_LINE_BYTES - 8));
    raw.extend_from_slice(secret.as_bytes());
    raw.push(b'\n');
    // Overlong forward-error line with secret crossing the 8 KiB boundary.
    let fwd_prefix = b"channel 2: open failed: ";
    raw.extend_from_slice(fwd_prefix);
    raw.extend(std::iter::repeat_n(
        b'b',
        MAX_CAPTURED_LINE_BYTES - fwd_prefix.len() - 8,
    ));
    raw.extend_from_slice(secret.as_bytes());
    raw.push(b'\n');
    // Normal complete line containing the secret.
    raw.extend_from_slice(format!("fatal: auth failed for {secret}\n").as_bytes());

    let log = Mutex::new(Vec::new());
    let mut forward_errors = Vec::new();
    capture_lossy_lines(&raw[..], &log, |line| {
        if let Some(err) = parse_forward_error_line(line, "bastion2:22") {
            forward_errors.push(err);
        }
    });

    assert!(
        forward_errors.is_empty(),
        "truncated forward error must not be parsed: {forward_errors:?}"
    );
    let lines = log.lock().unwrap();
    let summary = summarize_ssh_stderr(&lines, &[secret]).unwrap();
    assert!(!summary.contains(secret), "full secret leaked: {summary}");
    assert!(
        !summary.contains("secret-t"),
        "secret prefix leaked: {summary}"
    );
    assert_eq!(summary, "fatal: auth failed for [REDACTED]");
}

#[test]
fn truncated_stdout_line_crossing_limit_drops_secret_prefix_and_redacts_complete_lines() {
    let secret = "stdout-secret-4321";
    let mut raw = Vec::new();
    // Secret crosses MAX_CAPTURED_LINE_BYTES (8-byte prefix "stdout-s" inside the window).
    raw.extend(std::iter::repeat_n(b'x', MAX_CAPTURED_LINE_BYTES - 8));
    raw.extend_from_slice(secret.as_bytes());
    raw.push(b'\n');
    // Also test an overlong line with no trailing newline at EOF.
    raw.extend_from_slice(format!("info: token {secret}\n").as_bytes());
    raw.extend(std::iter::repeat_n(b'y', MAX_CAPTURED_LINE_BYTES - 8));
    raw.extend_from_slice(secret.as_bytes());

    let log = Mutex::new(Vec::new());
    capture_lossy_lines(&raw[..], &log, |_| {});

    let stdout_raw = log.lock().unwrap().join("\n");
    let stdout_content = redact_ssh_secrets(&stdout_raw, &[secret]);
    assert!(
        !stdout_content.contains(secret),
        "full secret leaked: {stdout_content}"
    );
    assert!(
        !stdout_content.contains("stdout-s"),
        "secret prefix leaked: {stdout_content}"
    );
    assert_eq!(stdout_content, "info: token [REDACTED]");
}

#[test]
fn format_timeout_error_includes_upstream_and_stderr_when_present() {
    assert_eq!(
        format_system_ssh_timeout_error(None, None),
        SSH_TUNNEL_TIMEOUT_MESSAGE
    );
    assert_eq!(
        format_system_ssh_timeout_error(
            Some(
                "The SSH host could not connect to bastion2:22: connect failed: Connection refused"
            ),
            Some("kex_exchange_identification: Connection closed by remote host"),
        ),
        "The SSH host could not connect to bastion2:22: connect failed: Connection refused\n\
         Timed out waiting for SSH tunnel to establish connection.\n\
         SSH stderr: kex_exchange_identification: Connection closed by remote host"
    );
}

#[test]
fn format_exit_error_includes_optional_upstream_stderr_and_stdout() {
    let status = exit_status_with_code(255);

    assert_eq!(
        format_system_ssh_exit_error(status, None, None, ""),
        format!("SSH process exited prematurely with status: {status}.\nStderr: \nStdout: ")
    );
    assert_eq!(
        format_system_ssh_exit_error(
            status,
            Some("   "),
            Some("Permission denied (publickey)."),
            "partial stdout",
        ),
        format!(
            "SSH process exited prematurely with status: {status}.\n\
             Stderr: Permission denied (publickey).\n\
             Stdout: partial stdout"
        )
    );
    assert_eq!(
        format_system_ssh_exit_error(
            status,
            Some("  The SSH host could not connect to bastion2:22: Connection refused  "),
            Some("kex_exchange_identification: Connection closed by remote host"),
            "",
        ),
        format!(
            "The SSH host could not connect to bastion2:22: Connection refused\n\
             SSH process exited prematurely with status: {status}.\n\
             Stderr: kex_exchange_identification: Connection closed by remote host\n\
             Stdout: "
        )
    );
}

#[test]
fn push_captured_line_caps_buffer_at_256_lines_evicting_oldest() {
    let log = Mutex::new(Vec::new());
    for i in 0..(MAX_CAPTURED_LOG_LINES + 5) {
        push_captured_line(&log, format!("line-{i}"));
    }
    let lines = log.lock().unwrap();
    assert_eq!(lines.len(), MAX_CAPTURED_LOG_LINES);
    assert_eq!(lines.first().map(String::as_str), Some("line-5"));
    assert_eq!(
        lines.last().map(String::as_str),
        Some(format!("line-{}", MAX_CAPTURED_LOG_LINES + 4).as_str())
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
            capture_lossy_lines(out, &log, |_| {});
            let _ = tx.send(());
        });
        rx
    });
    let stderr_done = stderr.map(|err| {
        let log = stderr_log.clone();
        let (tx, rx) = mpsc::sync_channel::<()>(1);
        thread::spawn(move || {
            capture_lossy_lines(err, &log, |_| {});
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
        unreachable_target("bastion2:22", "connect failed: Name or service not known"),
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
        unreachable_target("bastion2:22", "connect failed: Connection refused"),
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

#[cfg(unix)]
#[test]
fn premature_exit_drops_truncated_stdout_and_stderr_secret_prefixes() {
    let unused_port = free_local_port().unwrap();
    let pad = MAX_CAPTURED_LINE_BYTES - 8;
    let script = format!(
        "printf '%{pad}ssecret-token-98765\\n' '' >&2; \
         echo 'stderr complete secret-token-98765' >&2; \
         printf '%{pad}ssecret-token-98765\\n' ''; \
         echo 'stdout complete secret-token-98765'; \
         exit 255"
    );
    let captured = spawn_sh_with_readers(&script);

    let err = wait_for_system_ssh_ready(
        &captured.child,
        unused_port,
        Duration::from_secs(2),
        None,
        &captured.stdout_log,
        &captured.stderr_log,
        captured.stdout_done,
        captured.stderr_done,
        None,
        &["secret-token-98765"],
    )
    .unwrap_err();

    assert!(
        !err.contains("secret-token-98765"),
        "full secret leaked: {err}"
    );
    assert!(!err.contains("secret-t"), "secret prefix leaked: {err}");
    assert!(
        err.contains("stderr complete [REDACTED]"),
        "missing redacted stderr line: {err}"
    );
    assert!(
        err.contains("stdout complete [REDACTED]"),
        "missing redacted stdout line: {err}"
    );
}
