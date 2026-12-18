//! Desktop entry points for local foreign key relationships; the behaviour
//! lives in [`crate::application::local_relationships`], shared with the web RPC.

use crate::application::productivity::{self, ProductivityCommand};
use crate::local_relationships::LocalRelationshipInput;
use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime};

async fn execute<R: Runtime>(
    app: &AppHandle<R>,
    command: ProductivityCommand,
) -> Result<Value, String> {
    let runtime = app.state::<crate::runtime::RuntimeContext>();
    productivity::execute(runtime.paths.config_dir(), command).await
}

#[tauri::command]
pub async fn get_local_relationships<R: Runtime>(
    app: AppHandle<R>,
    connection_id: String,
) -> Result<Value, String> {
    execute(
        &app,
        ProductivityCommand::GetLocalRelationships { connection_id },
    )
    .await
}

#[tauri::command]
pub async fn create_local_relationship<R: Runtime>(
    app: AppHandle<R>,
    connection_id: String,
    relationship: LocalRelationshipInput,
) -> Result<Value, String> {
    execute(
        &app,
        ProductivityCommand::CreateLocalRelationship {
            connection_id,
            relationship,
        },
    )
    .await
}

#[tauri::command]
pub async fn update_local_relationship<R: Runtime>(
    app: AppHandle<R>,
    connection_id: String,
    id: String,
    relationship: LocalRelationshipInput,
) -> Result<Value, String> {
    execute(
        &app,
        ProductivityCommand::UpdateLocalRelationship {
            connection_id,
            id,
            relationship,
        },
    )
    .await
}

#[tauri::command]
pub async fn delete_local_relationship<R: Runtime>(
    app: AppHandle<R>,
    connection_id: String,
    id: String,
) -> Result<Value, String> {
    execute(
        &app,
        ProductivityCommand::DeleteLocalRelationship { connection_id, id },
    )
    .await
}

