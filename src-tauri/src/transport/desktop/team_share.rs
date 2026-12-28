//! Desktop commands of the team share: thin wrappers over
//! [`crate::team_share`], run off the async workers because they may wait on a
//! slow shared folder or derive the master key (64 MiB of Argon2).

use std::sync::Arc;

use tauri::{AppHandle, Manager, Runtime};
use zeroize::Zeroizing;

use crate::runtime::{state::ApplicationState, RuntimeContext};
use crate::team_share::{self, TeamShareStatus};

async fn blocking<R, T, F>(app: &AppHandle<R>, work: F) -> Result<T, String>
where
    R: Runtime,
    T: Send + 'static,
    F: FnOnce(&RuntimeContext, &ApplicationState) -> Result<T, String> + Send + 'static,
{
    let runtime = app.state::<RuntimeContext>().inner().clone();
    let state = app.state::<Arc<ApplicationState>>().inner().clone();
    tokio::task::spawn_blocking(move || work(&runtime, &state))
        .await
        .map_err(|e| format!("Team share task failed: {e}"))?
}

#[tauri::command]
pub async fn get_team_share_status<R: Runtime>(
    app: AppHandle<R>,
) -> Result<TeamShareStatus, String> {
    blocking(&app, |runtime, _| Ok(team_share::status(runtime))).await
}

#[tauri::command]
pub async fn setup_team_share<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    master_password: String,
) -> Result<TeamShareStatus, String> {
    let master_password = Zeroizing::new(master_password);
    blocking(&app, move |runtime, _| {
        team_share::setup(runtime, &path, &master_password)
    })
    .await
}

#[tauri::command]
pub async fn unlock_team_share<R: Runtime>(
    app: AppHandle<R>,
    master_password: String,
) -> Result<TeamShareStatus, String> {
    let master_password = Zeroizing::new(master_password);
    blocking(&app, move |runtime, _| {
        team_share::unlock(runtime, &master_password)
    })
    .await
}

#[tauri::command]
pub async fn lock_team_share<R: Runtime>(app: AppHandle<R>) -> Result<TeamShareStatus, String> {
    blocking(&app, |runtime, _| Ok(team_share::lock(runtime))).await
}

#[tauri::command]
pub async fn sync_team_share<R: Runtime>(app: AppHandle<R>) -> Result<TeamShareStatus, String> {
    blocking(&app, |runtime, _| team_share::sync(runtime)).await
}

#[tauri::command]
pub async fn disable_team_share<R: Runtime>(
    app: AppHandle<R>,
    keep_connections: bool,
) -> Result<TeamShareStatus, String> {
    blocking(&app, move |runtime, state| {
        team_share::disable(runtime, &state.credential_cache, keep_connections)
    })
    .await
}

#[tauri::command]
pub async fn set_connections_shared<R: Runtime>(
    app: AppHandle<R>,
    connection_ids: Vec<String>,
    shared: bool,
) -> Result<TeamShareStatus, String> {
    blocking(&app, move |runtime, state| {
        team_share::set_connections_shared(runtime, &state.credential_cache, connection_ids, shared)
    })
    .await
}
