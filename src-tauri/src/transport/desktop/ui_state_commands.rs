//! Desktop entry points for the shared UI state store.

use crate::application::ui_state::{execute, UiStateCommand, UiStateExpectation};
use crate::runtime::RuntimeContext;
use serde_json::Value;
#[cfg(feature = "desktop")]
use tauri::{AppHandle, Manager, Runtime};

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn get_ui_state<R: Runtime>(
    app: AppHandle<R>,
    keys: Option<Vec<String>>,
) -> Result<Value, String> {
    execute(&app.state::<RuntimeContext>(), UiStateCommand::Get { keys }).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn set_ui_state<R: Runtime>(
    app: AppHandle<R>,
    key: String,
    value: Value,
    expected: Option<UiStateExpectation>,
) -> Result<Value, String> {
    execute(
        &app.state::<RuntimeContext>(),
        UiStateCommand::Set {
            key,
            value,
            expected,
        },
    )
    .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn delete_ui_state<R: Runtime>(app: AppHandle<R>, key: String) -> Result<(), String> {
    execute(
        &app.state::<RuntimeContext>(),
        UiStateCommand::Delete { key },
    )
    .await?;
    Ok(())
}
