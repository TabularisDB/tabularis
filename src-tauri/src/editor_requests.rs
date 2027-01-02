//! Requests from the MCP subprocess to open a query in the desktop editor.
//!
//! The subprocess has no UI, so it hands the query over through files, like
//! the approval gate in `ai_approval`:
//!   - MCP writes `{id}.request.json` and polls for `{id}.outcome.json`
//!   - the desktop app claims the request, opens the tab, then writes the outcome
//!
//! Storage: `<config_dir>/editor_requests/`.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::persistence::write_private_file;

#[cfg(test)]
mod tests;

const DIR_NAME: &str = "editor_requests";
pub const REQUEST_SUFFIX: &str = ".request.json";
const OUTCOME_SUFFIX: &str = ".outcome.json";
/// Kept free at the end of `REQUEST_TTL` for the answer.
const ANSWER_MARGIN: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(100);

/// How long the MCP side waits, and how old a request may be when claimed. A
/// request nobody waits for any more must not open, or run, later on.
pub const REQUEST_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EditorRequest {
    pub id: String,
    pub connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<String>,
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Already decided by the MCP side: the editor runs the query only if set.
    pub run: bool,
    /// Run with the driver's read-only protection.
    pub read_only: bool,
}

/// A request handed to the editor, with the time left to open it. The rest of
/// `REQUEST_TTL` is for the answer to reach the MCP side before it gives up.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedRequest {
    #[serde(flatten)]
    pub request: EditorRequest,
    pub remaining_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EditorRequestOutcome {
    pub id: String,
    /// Why the query could not be opened; absent when it was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum WaitOutcome {
    Opened,
    Failed(String),
    TimedOut,
    HostUnavailable,
}

pub fn requests_dir_in(base: &Path) -> PathBuf {
    base.join(DIR_NAME)
}

fn file_in(base: &Path, id: &str, suffix: &str) -> PathBuf {
    requests_dir_in(base).join(format!("{id}{suffix}"))
}

/// Writes through a rename, so a reader never sees half a file.
fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let content = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    let temporary = path.with_extension("tmp");
    write_private_file(&temporary, content)?;
    fs::rename(&temporary, path).map_err(|error| error.to_string())
}

pub fn write_request_in(base: &Path, request: &EditorRequest) -> Result<(), String> {
    fs::create_dir_all(requests_dir_in(base)).map_err(|error| error.to_string())?;
    write_json(&file_in(base, &request.id, REQUEST_SUFFIX), request)
}

/// Takes every waiting request, each handed out once, and deletes files older
/// than `max_age`.
pub fn claim_requests_in(base: &Path, max_age: Duration) -> Result<Vec<ClaimedRequest>, String> {
    let entries = match fs::read_dir(requests_dir_in(base)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };
    let now = SystemTime::now();
    let mut claimed = Vec::new();
    for path in entries.flatten().map(|entry| entry.path()) {
        let Ok(modified) = fs::metadata(&path).and_then(|metadata| metadata.modified()) else {
            continue;
        };
        if now.duration_since(modified).is_ok_and(|age| age > max_age) {
            let _ = fs::remove_file(&path);
            continue;
        }
        let is_request = path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(REQUEST_SUFFIX));
        if !is_request {
            continue;
        }
        // Only one caller can win the rename.
        let taken = path.with_extension("claimed");
        if fs::rename(&path, &taken).is_err() {
            continue;
        }
        let content = fs::read(&taken);
        let _ = fs::remove_file(&taken);
        match content.map(|bytes| serde_json::from_slice::<EditorRequest>(&bytes)) {
            Ok(Ok(request)) => claimed.push((modified, request)),
            _ => log::warn!("Ignoring an unreadable editor request"),
        }
    }
    claimed.sort_by_key(|(modified, _)| *modified);
    Ok(claimed
        .into_iter()
        .map(|(modified, request)| {
            let age = now.duration_since(modified).unwrap_or_default();
            let remaining = max_age.saturating_sub(age).saturating_sub(ANSWER_MARGIN);
            ClaimedRequest {
                request,
                remaining_ms: remaining.as_millis() as u64,
            }
        })
        .collect())
}

pub fn write_outcome_in(base: &Path, outcome: &EditorRequestOutcome) -> Result<(), String> {
    // The id comes back from the webview and becomes a file name.
    uuid::Uuid::parse_str(&outcome.id).map_err(|_| "Invalid editor request id".to_string())?;
    write_json(&file_in(base, &outcome.id, OUTCOME_SUFFIX), outcome)
}

/// Liveness of the desktop app alone. The shared heartbeat of the config
/// directory is also written by `tabularis web`, which cannot open a tab.
pub fn app_is_alive_in(base: &Path) -> bool {
    crate::heartbeat::is_alive_in(&requests_dir_in(base))
}

/// Waits for the app to answer. Withdraws the request when it gives up, so it
/// cannot open afterwards. A request the app has already taken cannot be
/// withdrawn: the app answers it, or drops it before `timeout`.
pub async fn wait_for_outcome_in<F: Fn() -> bool>(
    base: &Path,
    id: &str,
    timeout: Duration,
    is_alive: F,
) -> WaitOutcome {
    let outcome_path = file_in(base, id, OUTCOME_SUFFIX);
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Ok(content) = fs::read(&outcome_path) {
            let _ = fs::remove_file(&outcome_path);
            return match serde_json::from_slice::<EditorRequestOutcome>(&content) {
                Ok(EditorRequestOutcome { error: None, .. }) => WaitOutcome::Opened,
                Ok(EditorRequestOutcome {
                    error: Some(error), ..
                }) => WaitOutcome::Failed(error),
                Err(error) => WaitOutcome::Failed(error.to_string()),
            };
        }
        let request_path = file_in(base, id, REQUEST_SUFFIX);
        // Whoever removes the file has the request: this, or the app's claim.
        if !is_alive() && fs::remove_file(&request_path).is_ok() {
            return WaitOutcome::HostUnavailable;
        }
        if std::time::Instant::now() >= deadline {
            let _ = fs::remove_file(&request_path);
            return WaitOutcome::TimedOut;
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}
