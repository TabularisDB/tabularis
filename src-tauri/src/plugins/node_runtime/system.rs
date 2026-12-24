//! Node.js copies that are already installed on this computer.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use semver::Version;
use tokio::process::Command;

/// Longest wait for one executable to report its version. A version manager may
/// put a script there that waits for an answer.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// Executables asked for their version, so a long PATH cannot delay startup.
const MAX_CANDIDATES: usize = 4;
const PROBE_SCRIPT: &str = "process.versions.node + ' ' + process.arch";

/// Where Node.js installers put it, beyond the PATH the app inherited: a desktop
/// app is not started by a shell and gets a minimal one, on macOS in particular.
#[cfg(unix)]
const EXTRA_SEARCH_DIRS: &[&str] = &["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"];
#[cfg(windows)]
const EXTRA_SEARCH_DIRS: &[&str] = &[r"C:\Program Files\nodejs"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct SystemNode {
    pub path: PathBuf,
    pub version: Version,
    /// `process.arch`, for example `x64` or `arm64`.
    pub arch: String,
}

pub(super) fn search_path() -> OsString {
    crate::ssm_tunnel::extend_path(
        &std::env::var_os("PATH").unwrap_or_default(),
        EXTRA_SEARCH_DIRS,
    )
}

/// Every working `node` on `search_path`, in its order.
pub(super) async fn installed(search_path: &OsStr) -> Vec<SystemNode> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    let Ok(found) = which::which_in_all("node", Some(search_path), Path::new("")) else {
        return Vec::new();
    };
    for path in found {
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    }
    candidates.truncate(MAX_CANDIDATES);
    futures::future::join_all(candidates.iter().map(|path| probe(path)))
        .await
        .into_iter()
        .zip(&candidates)
        .filter_map(|(result, path)| {
            result
                .inspect_err(|error| log::info!("Ignoring Node.js at {path:?}: {error}"))
                .ok()
        })
        .collect()
}

/// Runs `path` to learn its version and architecture.
pub(super) async fn probe(path: &Path) -> Result<SystemNode, String> {
    let output = tokio::time::timeout(PROBE_TIMEOUT, run(path))
        .await
        .map_err(|_| format!("no answer in {} seconds", PROBE_TIMEOUT.as_secs()))?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let reason = stderr.trim();
        return Err(if reason.is_empty() {
            output.status.to_string()
        } else {
            reason.chars().take(500).collect()
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_probe(&stdout)
        .map(|(version, arch)| SystemNode {
            path: path.to_path_buf(),
            version,
            arch,
        })
        .ok_or_else(|| format!("unexpected answer {:?}", stdout.trim()))
}

/// Reads the last line: a wrapper script may print something first.
fn parse_probe(stdout: &str) -> Option<(Version, String)> {
    let (version, arch) = stdout.trim().lines().last()?.trim().split_once(' ')?;
    Some((Version::parse(version).ok()?, arch.to_string()))
}

async fn run(path: &Path) -> std::io::Result<std::process::Output> {
    let mut attempts = 0;
    loop {
        let mut command = Command::new(path);
        command
            .args(["-p", PROBE_SCRIPT])
            .stdin(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        match command.output().await {
            // A process started by another thread can hold a just-written
            // executable open for a moment.
            Err(error) if is_busy(&error) && attempts < 10 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            result => return result,
        }
    }
}

#[cfg(unix)]
fn is_busy(error: &std::io::Error) -> bool {
    error.raw_os_error() == Some(libc::ETXTBSY)
}

#[cfg(not(unix))]
fn is_busy(_error: &std::io::Error) -> bool {
    false
}

#[cfg(test)]
#[path = "system_tests.rs"]
mod tests;
