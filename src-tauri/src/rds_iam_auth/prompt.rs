//! Interactive MFA/TOTP prompt bridge between backend connect flows and the
//! frontend `IamMfaGate` modal. Mirrors `crate::askpass`.

use crate::runtime::events::RuntimeEvents;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use uuid::Uuid;

/// Event emitted to the frontend when an AWS RDS IAM connection needs an MFA code.
pub const REQUEST_EVENT: &str = "iam-mfa://request";
/// Event emitted to the frontend when a pending MFA prompt timed out or was cancelled.
pub const DISMISS_EVENT: &str = "iam-mfa://dismiss";

pub const DESKTOP_MFA_PROMPT_TIMEOUT: Duration = Duration::from_secs(300);
pub const WEB_MFA_PROMPT_TIMEOUT: Duration = Duration::from_secs(120);

pub const MFA_CANCELLED_ERROR: &str = "MFA authentication cancelled";

static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

struct PendingMfaPrompt {
    session_id: Option<Uuid>,
    sender: SyncSender<Option<String>>,
}

fn pending_prompts() -> &'static Mutex<HashMap<u64, PendingMfaPrompt>> {
    static PENDING: OnceLock<Mutex<HashMap<u64, PendingMfaPrompt>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct IamMfaRequestPayload {
    id: u64,
    connection_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    aws_profile: Option<String>,
}

fn emit(
    events: &Arc<dyn RuntimeEvents>,
    session_id: Option<Uuid>,
    event: &str,
    payload: serde_json::Value,
) -> Result<(), String> {
    match session_id {
        Some(session_id) => events.emit_to(session_id, event, payload),
        None => events.emit(event, payload),
    }
}

/// Emits an MFA prompt event to the initiating frontend session and blocks
/// until the user submits a code, cancels, or `timeout` elapses.
pub fn request_mfa_code(
    events: Arc<dyn RuntimeEvents>,
    session_id: Option<Uuid>,
    connection_name: &str,
    aws_profile: Option<&str>,
    timeout: Duration,
) -> Result<String, String> {
    let id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = sync_channel(1);
    pending_prompts()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            id,
            PendingMfaPrompt {
                session_id,
                sender: tx,
            },
        );

    let payload = IamMfaRequestPayload {
        id,
        connection_name: connection_name.to_string(),
        aws_profile: aws_profile
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(String::from),
    };
    let payload = serde_json::to_value(payload).unwrap_or(serde_json::Value::Null);
    if let Err(error) = emit(&events, session_id, REQUEST_EVENT, payload) {
        pending_prompts()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        return Err(format!("Failed to prompt for MFA code: {error}"));
    }

    match rx.recv_timeout(timeout) {
        Ok(response) => {
            // Broadcast dismissal so any other open desktop windows remove this
            // prompt from their queues after one window submits or cancels.
            let _ = emit(&events, session_id, DISMISS_EVENT, serde_json::json!(id));
            match response {
                Some(code) => {
                    let trimmed = code.trim().to_string();
                    if trimmed.is_empty() {
                        Err("MFA code cannot be empty".to_string())
                    } else {
                        Ok(trimmed)
                    }
                }
                None => Err(MFA_CANCELLED_ERROR.to_string()),
            }
        }
        Err(_) => {
            if pending_prompts()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id)
                .is_some()
            {
                let _ = emit(&events, session_id, DISMISS_EVENT, serde_json::json!(id));
            }
            Err("Timed out waiting for MFA code".to_string())
        }
    }
}

/// Desktop response entry point (`session_id = None`).
pub fn respond_mfa_prompt(id: u64, code: Option<String>) -> Result<(), String> {
    respond_mfa_prompt_for_session(None, id, code)
}

/// Delivers the user's MFA response (or `None` on cancel) to the waiting
/// connect/test task, enforcing session ownership on the web transport.
pub fn respond_mfa_prompt_for_session(
    session_id: Option<Uuid>,
    id: u64,
    code: Option<String>,
) -> Result<(), String> {
    let mut pending = pending_prompts().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = pending.get(&id) else {
        return Err("MFA prompt is no longer pending".to_string());
    };
    if entry.session_id != session_id {
        return Err("MFA prompt belongs to another session".to_string());
    }
    let entry = pending.remove(&id).expect("pending MFA prompt disappeared");
    drop(pending);
    entry
        .sender
        .send(code)
        .map_err(|_| "MFA prompt is no longer accepting responses".to_string())
}
