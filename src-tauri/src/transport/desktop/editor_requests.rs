//! Passes queries sent by the `open_in_editor` MCP tool to the main window.

use crate::editor_requests::{self, ClaimedRequest, EditorRequestOutcome, REQUEST_SUFFIX};
use crate::paths::get_app_config_dir;
use notify::{Event, EventKind, RecursiveMode, Watcher};
use std::sync::mpsc;
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow};

/// Tells the frontend to call [`claim_editor_requests`].
pub const EDITOR_REQUESTS_EVENT: &str = "tabularis://editor-requests";
const MAIN_WINDOW: &str = "main";

/// Kept by the app, so that [`stop`] can end it.
struct EditorHeartbeat(crate::heartbeat::HeartbeatTask);

pub fn spawn<R: Runtime>(app: AppHandle<R>) {
    crate::async_rt::spawn_blocking(move || {
        if let Err(error) = watch(&app) {
            log::warn!("Editor request watcher disabled: {error}");
        }
    });
}

fn watch<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let dir = editor_requests::requests_dir_in(&get_app_config_dir());
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let (sender, receiver) = mpsc::channel::<notify::Result<Event>>();
    let mut watcher = notify::recommended_watcher(sender).map_err(|error| error.to_string())?;
    watcher
        .watch(&dir, RecursiveMode::NonRecursive)
        .map_err(|error| error.to_string())?;

    // Tells the MCP side that requests are being watched.
    app.manage(EditorHeartbeat(crate::heartbeat::spawn_in(dir)));

    // A request written before the watch began raises no event. The window also
    // collects once it listens, so one of the two finds it.
    announce(app);
    for event in receiver {
        match event {
            Ok(event) if announces_request(&event) => announce(app),
            Ok(_) => {}
            Err(error) => log::warn!("Editor request watcher error: {error}"),
        }
    }
    Ok(())
}

fn announce<R: Runtime>(app: &AppHandle<R>) {
    if app.get_webview_window(MAIN_WINDOW).is_none() {
        refuse_waiting_requests();
    } else if let Err(error) = app.emit_to(MAIN_WINDOW, EDITOR_REQUESTS_EVENT, ()) {
        log::warn!("Failed to emit {EDITOR_REQUESTS_EVENT}: {error}");
    }
}

/// Only the main window opens requests; the app can outlive it while another
/// window is open.
fn refuse_waiting_requests() {
    let base = get_app_config_dir();
    let waiting = editor_requests::claim_requests_in(&base, editor_requests::REQUEST_TTL);
    for claimed in waiting.unwrap_or_default() {
        let outcome = EditorRequestOutcome {
            id: claimed.request.id,
            error: Some("The main Tabularis window is closed. Restart the app".to_string()),
        };
        if let Err(error) = editor_requests::write_outcome_in(&base, &outcome) {
            log::warn!("Failed to refuse an editor request: {error}");
        }
    }
}

/// The app is quitting: the next request must start it again at once instead
/// of waiting for the heartbeat to go stale. The exit itself can take a while
/// (a backup on close), so the task must not write the file again.
pub fn stop<R: Runtime>(app: &AppHandle<R>) {
    if let Some(heartbeat) = app.try_state::<EditorHeartbeat>() {
        heartbeat.0.stop();
    }
    let dir = editor_requests::requests_dir_in(&get_app_config_dir());
    if let Err(error) = crate::heartbeat::clear_in(&dir) {
        log::warn!("Failed to clear the editor heartbeat: {error}");
    }
}

fn announces_request(event: &Event) -> bool {
    matches!(event.kind, EventKind::Create(_) | EventKind::Modify(_))
        && event.paths.iter().any(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(REQUEST_SUFFIX))
        })
}

/// Hands the waiting requests to the main window, once, and brings it forward.
#[tauri::command]
pub fn claim_editor_requests<R: Runtime>(
    window: WebviewWindow<R>,
) -> Result<Vec<ClaimedRequest>, String> {
    if window.label() != MAIN_WINDOW {
        return Ok(Vec::new());
    }
    let requests =
        editor_requests::claim_requests_in(&get_app_config_dir(), editor_requests::REQUEST_TTL)?;
    if !requests.is_empty() {
        if let Some(main) = window.app_handle().get_webview_window(MAIN_WINDOW) {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
        }
    }
    Ok(requests)
}

/// Reports to the waiting MCP client whether the query was opened.
#[tauri::command]
pub fn complete_editor_request(id: String, error: Option<String>) -> Result<(), String> {
    editor_requests::write_outcome_in(&get_app_config_dir(), &EditorRequestOutcome { id, error })
}
