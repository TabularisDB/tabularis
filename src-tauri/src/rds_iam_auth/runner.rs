//! Runs `aws rds generate-db-auth-token` safely without a shell.
//!
//! Mirrors `ssm_tunnel.rs` for desktop PATH augmentation and process-tree
//! cleanup, and detaches the child's controlling terminal (`setsid` on Unix) so
//! AWS CLI's `getpass` MFA prompt reads reliably from our piped `stdin`.

use std::ffi::{OsStr, OsString};
use std::io::{ErrorKind, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const AWS_PROGRAM: &str = "aws";
const POLL_INTERVAL_MS: u64 = 50;

#[cfg(unix)]
const EXTRA_SEARCH_DIRS: &[&str] = &[
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/local/bin",
];

#[cfg(windows)]
const EXTRA_SEARCH_DIRS: &[&str] = &[r"C:\Program Files\Amazon\AWSCLIV2"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenCommandParams {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub region: Option<String>,
    pub profile: Option<String>,
}

fn normalize(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(String::from)
}

/// Builds the argument vector for `aws rds generate-db-auth-token`.
pub fn build_generate_token_args(params: &TokenCommandParams) -> Result<Vec<String>, String> {
    let host = params.host.trim();
    if host.is_empty() {
        return Err(
            "AWS RDS IAM token generation requires a database host (the RDS endpoint).".to_string(),
        );
    }
    let username = params.username.trim();
    if username.is_empty() {
        return Err(
            "AWS RDS IAM token generation requires a database username.".to_string(),
        );
    }
    if params.port == 0 {
        return Err("AWS RDS IAM token generation requires a valid port.".to_string());
    }

    let mut args = vec![
        "rds".to_string(),
        "generate-db-auth-token".to_string(),
        "--hostname".to_string(),
        host.to_string(),
        "--port".to_string(),
        params.port.to_string(),
        "--username".to_string(),
        username.to_string(),
    ];

    if let Some(region) = normalize(params.region.as_deref()) {
        args.push("--region".to_string());
        args.push(region);
    }
    if let Some(profile) = normalize(params.profile.as_deref()) {
        args.push("--profile".to_string());
        args.push(profile);
    }

    Ok(args)
}

fn extend_path(inherited: &OsStr, extra: &[&str]) -> OsString {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(inherited).collect();
    for candidate in extra {
        let candidate = PathBuf::from(candidate);
        if !dirs.contains(&candidate) && candidate.is_dir() {
            dirs.push(candidate);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| inherited.to_os_string())
}

fn search_path() -> OsString {
    extend_path(
        &std::env::var_os("PATH").unwrap_or_default(),
        EXTRA_SEARCH_DIRS,
    )
}

fn aws_program() -> OsString {
    let path = search_path();
    match std::env::current_dir() {
        Ok(cwd) => which::which_in(AWS_PROGRAM, Some(&path), cwd)
            .map(OsString::from)
            .unwrap_or_else(|_| AWS_PROGRAM.into()),
        Err(_) => AWS_PROGRAM.into(),
    }
}

fn configure_child_isolation(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // `setsid` both detaches `/dev/tty` (so Python `getpass` inside AWS CLI
        // falls back to reading the MFA code from stdin) and starts a new
        // process group whose PGID equals the child PID for clean timeout kills.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

fn stop_process_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        unsafe {
            libc::kill(-(child.id() as i32), libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_millis(300);
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        unsafe {
            libc::kill(-(child.id() as i32), libc::SIGKILL);
        }
        let _ = child.wait();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let _ = child.wait();
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Maps common AWS CLI errors to actionable recovery hints.
pub fn classify_failure(stderr: &str) -> Option<&'static str> {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("must specify a region") || lower.contains("you must specify a region") {
        return Some(
            "No AWS region was found. Set AWS Region in the connection's SSL/IAM settings or configure a default region for this AWS profile.",
        );
    }
    if lower.contains("could not be found") && lower.contains("config profile") {
        return Some(
            "The specified AWS profile was not found in ~/.aws/config or ~/.aws/credentials.",
        );
    }
    if lower.contains("invalid mfa")
        || lower.contains("multifactorauthentication failed")
        || lower.contains("enter mfa code")
    {
        return Some(
            "AWS MFA authentication failed. Enable \"Prompt for MFA code\" if this profile requires MFA, or verify that your OTP code is current.",
        );
    }
    if lower.contains("token has expired")
        || lower.contains("expiredtoken")
        || lower.contains("sso session associated with this profile has expired")
    {
        return Some(
            "Your AWS credentials have expired. Refresh your AWS session (e.g. `aws sso login`) and try again.",
        );
    }
    if lower.contains("unable to locate credentials") || lower.contains("no credentials") {
        return Some(
            "No AWS credentials were found. Set an AWS Profile or configure credentials with `aws configure`.",
        );
    }
    None
}

fn describe_failure(context: &str, stderr: &str) -> String {
    let trimmed = stderr.trim();
    match (classify_failure(trimmed), trimmed.is_empty()) {
        (Some(hint), false) => format!("{context}\n\n{hint}\n\nAWS output:\n{trimmed}"),
        (Some(hint), true) => format!("{context}\n\n{hint}"),
        (None, false) => format!("{context}\n\nAWS output:\n{trimmed}"),
        (None, true) => context.to_string(),
    }
}

/// Runs `aws rds generate-db-auth-token` and returns the trimmed auth token.
pub fn generate_rds_auth_token(
    params: &TokenCommandParams,
    mfa_code: Option<&str>,
    timeout: Duration,
) -> Result<String, String> {
    let args = build_generate_token_args(params)?;
    let mut command = Command::new(aws_program());
    command.env("PATH", search_path()).args(&args);
    run_token_command(command, mfa_code, timeout, |error| {
        format!(
            "Failed to launch the AWS CLI: {}. Install AWS CLI v2. A desktop app does not inherit your shell profile's PATH, so an AWS CLI installed in a custom location must be linked into one of: {}.",
            error,
            EXTRA_SEARCH_DIRS.join(", ")
        )
    })
}

/// Executes a configured token-producing command with optional MFA code via
/// stdin, bounded by `timeout`. Never logs stdout or the MFA code.
pub(crate) fn run_token_command(
    mut command: Command,
    mfa_code: Option<&str>,
    timeout: Duration,
    format_spawn_error: impl FnOnce(&std::io::Error) -> String,
) -> Result<String, String> {
    configure_child_isolation(&mut command);
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if mfa_code.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });

    let mut child = command.spawn().map_err(|e| format_spawn_error(&e))?;

    // Drain stdout and stderr concurrently so large outputs can never deadlock
    // on full OS pipe buffers.
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = thread::spawn(move || {
        let mut buf = String::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_string(&mut buf);
        }
        buf
    });
    let stderr_handle = thread::spawn(move || {
        let mut buf = String::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_string(&mut buf);
        }
        buf
    });

    // Write the MFA code to stdin and immediately drop the pipe so EOF is sent.
    // Ignore BrokenPipe: if AWS CLI already has a cached STS session in
    // `~/.aws/cli/cache`, it exits immediately without reading stdin.
    if let Some(code) = mfa_code {
        if let Some(mut stdin) = child.stdin.take() {
            let line = format!("{}\n", code.trim());
            if let Err(err) = stdin.write_all(line.as_bytes()) {
                if err.kind() != ErrorKind::BrokenPipe {
                    log::warn!("RDS IAM auth: failed to write MFA code to stdin: {err}");
                }
            }
            let _ = stdin.flush();
        }
    }

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if start.elapsed() >= timeout {
                    stop_process_tree(&mut child);
                    let stderr = stderr_handle.join().unwrap_or_default();
                    let _ = stdout_handle.join();
                    return Err(describe_failure(
                        &format!(
                            "Generating the AWS RDS auth token timed out after {}s.",
                            timeout.as_secs()
                        ),
                        &stderr,
                    ));
                }
                thread::sleep(Duration::from_millis(POLL_INTERVAL_MS));
            }
            Err(error) => {
                stop_process_tree(&mut child);
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(format!("Failed while waiting for AWS CLI: {error}"));
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();

    if !status.success() {
        return Err(describe_failure(
            &format!(
                "AWS CLI failed to generate an RDS auth token (exit status {status})."
            ),
            &stderr,
        ));
    }

    let token = stdout.trim_end_matches(['\r', '\n']).to_string();
    if token.is_empty() {
        return Err(describe_failure(
            "AWS CLI exited successfully but produced an empty RDS auth token.",
            &stderr,
        ));
    }

    Ok(token)
}
