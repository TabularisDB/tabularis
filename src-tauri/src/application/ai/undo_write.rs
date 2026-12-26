//! Undoes a committed write of an AI agent from AI Activity (issue #1845).
//!
//! The caller sends only the id of the audit entry. The connection and the
//! rows come from the recovery file, and the undo runs with the access the
//! user has now, not with what the agent had then. The MCP read-only mode
//! does not apply: it restricts agents, and this is the user's own write.

use uuid::Uuid;

use crate::ai_activity::{AiActivityEvent, EventFilter};
use crate::ai_undo::{self, NoUndo, Recovery, Server};
use crate::application::write_undo::restore::{restore, UndoError, UndoOutcome};
use crate::config::DEFAULT_AI_AUDIT_MAX_ENTRIES;
use crate::models::ConnectionParams;
use crate::runtime::{state::ApplicationState, RuntimeContext};

/// The tool name of an undo in the activity log.
const TOOL: &str = "undo_write";

pub(super) async fn undo(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    web_session_id: Option<Uuid>,
    event_id: String,
) -> Result<UndoOutcome, String> {
    let config_dir = runtime.paths.config_dir().to_path_buf();
    let wanted = event_id.clone();
    let found = tokio::task::spawn_blocking(move || {
        let event = crate::ai_activity::read_events_in(&config_dir, &EventFilter::default())?
            .into_iter()
            .find(|event| event.id == wanted)
            .ok_or_else(|| "This activity entry no longer exists.".to_string())?;
        if let Some(reason) = ai_undo::blocked_in(&config_dir, &wanted) {
            return Ok((event, Err(reason)));
        }
        let recovery = ai_undo::read_in(&config_dir, &wanted)?;
        Ok::<_, String>((event, Ok(recovery)))
    })
    .await
    .map_err(|error| error.to_string())??;
    let (event, recovery) = match found {
        (event, Ok(recovery)) => (event, recovery),
        (_, Err(reason)) => return Ok(UndoOutcome::Refused { reason }),
    };

    let connection_id = recovery.connection_id.clone();
    if !may_use(state, web_session_id, &connection_id) {
        return Err("Open this connection first, then undo the write.".to_string());
    }
    let saved = saved_params(runtime, &connection_id).await?;

    // Applies a temporary write unlock of the caller's window, so it has to
    // happen before the work moves to a task of its own.
    let (driver, params, admitted) = crate::application::queries::driver_and_params(
        runtime,
        web_session_id,
        &connection_id,
        // The connection can have another default database by now.
        Some(recovery.captured.table.database.clone()),
    )
    .await?;
    // Read again: an edit in between would pair the old address with `params`
    // that lead to the new one.
    let saved_after = saved_params(runtime, &connection_id).await?;
    if [saved, saved_after]
        .iter()
        .any(|saved| Server::of(saved, &params) != recovery.server)
    {
        return Ok(UndoOutcome::Refused {
            reason: NoUndo::ConnectionChanged,
        });
    }
    crate::application::read_only::validate_kind(
        &params,
        &driver.manifest().capabilities,
        "write",
    )?;

    // A closed window or an expired web request must not stop it halfway.
    let config_dir = runtime.paths.config_dir().to_path_buf();
    tokio::spawn(async move {
        let _admitted = admitted;
        if let Err(reason) = ai_undo::claim_in(&config_dir, &event_id) {
            return Ok(UndoOutcome::Refused { reason });
        }
        let started = std::time::Instant::now();
        let outcome = restore(driver.as_ref(), &params, &recovery.captured).await;
        let settled = match &outcome {
            Ok(UndoOutcome::Undone { .. }) => ai_undo::finish_in(&config_dir, &event_id),
            // Stays claimed: a second undo could restore the rows twice.
            Err(error) if error.uncertain => Ok(()),
            _ => ai_undo::release_in(&config_dir, &event_id),
        };
        if let Err(error) = settled {
            log::warn!("Could not update the undo state of {event_id}: {error}");
        }
        let entry = audit_entry(&event, &recovery, &outcome, started.elapsed());
        let max_entries = crate::config::get_cached_config()
            .ai_audit_max_entries
            .unwrap_or(DEFAULT_AI_AUDIT_MAX_ENTRIES) as usize;
        let logged = crate::ai_activity::append_and_rotate_in(&config_dir, &entry, max_entries);
        if let Err(error) = logged {
            log::warn!("Could not log the undo of {event_id}: {error}");
            if matches!(outcome, Ok(UndoOutcome::Undone { .. })) {
                return Err(format!(
                    "The rows were restored, but the undo could not be added to the activity log: {error}"
                ));
            }
        }
        outcome.map_err(|error| {
            if error.uncertain {
                format!(
                    "The database did not confirm the undo, so the rows may or may not be restored. Check the table. ({})",
                    error.message
                )
            } else {
                error.message
            }
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

/// The settings of a connection as they are saved now.
async fn saved_params(
    runtime: &RuntimeContext,
    connection_id: &str,
) -> Result<ConnectionParams, String> {
    let connections_file = runtime.paths.connections_file();
    let connection_id = connection_id.to_string();
    tokio::task::spawn_blocking(move || {
        crate::application::connections::load_connections(&connections_file)
    })
    .await
    .map_err(|error| error.to_string())??
    .into_iter()
    .find(|connection| connection.id == connection_id)
    .map(|connection| connection.params)
    .ok_or_else(|| "The connection of this write no longer exists.".to_string())
}

/// On the web, only a session that has the connection open may write to it.
fn may_use(state: &ApplicationState, web_session_id: Option<Uuid>, connection_id: &str) -> bool {
    let Some(session_id) = web_session_id else {
        return true;
    };
    state
        .web_active_connections
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&session_id)
        .is_some_and(|connections| connections.contains(connection_id))
}

/// The undo's own entry, in the session and under the approval of the write
/// it belongs to. It holds counts and never row values: the log is exported.
fn audit_entry(
    write: &AiActivityEvent,
    recovery: &Recovery,
    outcome: &Result<UndoOutcome, UndoError>,
    duration: std::time::Duration,
) -> AiActivityEvent {
    let (rows, error) = match outcome {
        Ok(UndoOutcome::Undone { rows }) => (Some(*rows), None),
        Ok(UndoOutcome::Conflict { total, .. }) => (
            None,
            Some(format!(
                "Nothing was restored: {total} rows changed after the write"
            )),
        ),
        Ok(UndoOutcome::Refused { reason }) => (
            None,
            Some(format!("Nothing was restored: {}", reason.as_str())),
        ),
        // The database's own message can quote a saved value. Only the dialog
        // shows it.
        Err(error) if error.uncertain => (
            None,
            Some("The database did not confirm the undo".to_string()),
        ),
        Err(_) => (
            None,
            Some("The undo failed and nothing was restored".to_string()),
        ),
    };
    AiActivityEvent {
        id: crate::ai_activity::new_uuid(),
        session_id: write.session_id.clone(),
        timestamp: crate::ai_activity::now_iso8601(),
        tool: TOOL.to_string(),
        connection_id: Some(recovery.connection_id.clone()),
        connection_name: write.connection_name.clone(),
        database: write.database.clone(),
        query: None,
        query_kind: Some("write".to_string()),
        duration_ms: duration.as_millis() as u64,
        status: if error.is_none() { "success" } else { "error" }.to_string(),
        rows,
        error,
        client_hint: None,
        approval_id: write.approval_id.clone(),
        preview_sql: None,
        preview_stale: None,
        undo: None,
        undo_of: Some(write.id.clone()),
    }
}

#[cfg(test)]
mod tests;
