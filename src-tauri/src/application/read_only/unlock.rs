//! A per-window, in-memory exception to a saved read-only connection.
//!
//! The saved connection is never rewritten. MCP and any other caller that does
//! not enter [`scope`] keep using the protected session. An unlocked window
//! copies the parameters with `read_only` cleared, which the pool manager
//! keys separately. At expiry the host releases pinned driver sessions and
//! closes the writable pools it owns.

use crate::application::query_sessions;
use crate::runtime::RuntimeContext;
use serde::Serialize;
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(test)]
use std::time::UNIX_EPOCH;
use std::time::{Duration, SystemTime};
use tokio::sync::Notify;
use uuid::Uuid;

pub const ALLOWED_MINUTES: [u64; 3] = [1, 5, 15];

tokio::task_local! {
    static CALLER: Caller;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Caller {
    key: String,
    owner: Option<Uuid>,
}

impl Caller {
    pub fn desktop(window_label: impl Into<String>) -> Self {
        Self {
            key: format!("desktop:{}", window_label.into()),
            owner: None,
        }
    }

    pub fn web(session_id: Uuid, window_id: impl Into<String>) -> Self {
        Self {
            key: format!("web:{session_id}:{}", window_id.into()),
            owner: Some(session_id),
        }
    }

    pub fn key(&self) -> &str {
        &self.key
    }
}

pub async fn scope<F: Future>(caller: Caller, future: F) -> F::Output {
    CALLER.scope(caller, future).await
}

pub fn current_caller() -> Option<Caller> {
    CALLER.try_with(Clone::clone).ok()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct WriteUnlockStatus {
    pub active: bool,
    pub held_for_transaction: bool,
    pub remaining_seconds: u64,
}

impl WriteUnlockStatus {
    fn inactive() -> Self {
        Self {
            active: false,
            held_for_transaction: false,
            remaining_seconds: 0,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum WriteUnlockCommand {
    Grant { minutes: u64 },
    Lock { rollback: bool },
    Status,
}

struct Grant {
    deadline: SystemTime,
    held: bool,
    owner: Option<Uuid>,
    driver: String,
    wake: Arc<Notify>,
}

fn grants() -> &'static Mutex<HashMap<(String, String), Grant>> {
    static GRANTS: OnceLock<Mutex<HashMap<(String, String), Grant>>> = OnceLock::new();
    GRANTS.get_or_init(Default::default)
}

fn now() -> SystemTime {
    #[cfg(test)]
    if let Some(fixed) = test_clock()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        return *fixed;
    }
    SystemTime::now()
}

#[cfg(test)]
fn test_clock() -> &'static Mutex<Option<SystemTime>> {
    static CLOCK: OnceLock<Mutex<Option<SystemTime>>> = OnceLock::new();
    CLOCK.get_or_init(Default::default)
}

#[cfg(test)]
pub fn set_now_for_test(instant: Option<SystemTime>) {
    *test_clock().lock().unwrap_or_else(|e| e.into_inner()) = instant;
}

/// Whether the current window may use a writable copy of this connection.
///
/// An expired grant stays in force while a query or an open transaction is
/// still using the writable session, so expiry does not commit or abandon it.
pub fn is_allowed(runtime: &RuntimeContext, connection_id: &str) -> bool {
    let Some(caller) = current_caller() else {
        return false;
    };
    let (allowed, cleanup) = evaluate(&caller, connection_id, false, false);
    if let Some(cleanup) = cleanup {
        spawn_cleanup(runtime.clone(), cleanup);
    }
    allowed
}

pub fn apply_active_unlock(
    runtime: &RuntimeContext,
    connection_id: &str,
    params: &mut crate::models::ConnectionParams,
) {
    // Startup scripts were already stripped while the saved policy was active.
    // Clearing the flag only selects the separate writable pool.
    if params.read_only && is_allowed(runtime, connection_id) {
        params.read_only = false;
    }
}

pub async fn execute(
    runtime: &RuntimeContext,
    connection_id: &str,
    command: WriteUnlockCommand,
) -> Result<WriteUnlockStatus, String> {
    let Some(caller) = current_caller() else {
        return Err("Temporary writes are only available from an open window.".into());
    };
    match command {
        WriteUnlockCommand::Grant { minutes } => {
            grant(runtime, &caller, connection_id, minutes).await
        }
        WriteUnlockCommand::Lock { rollback } => {
            Ok(lock(runtime, &caller, connection_id, rollback).await?)
        }
        WriteUnlockCommand::Status => {
            Ok(refresh(runtime, &caller, connection_id, false, false).await)
        }
    }
}

async fn grant(
    runtime: &RuntimeContext,
    caller: &Caller,
    connection_id: &str,
    minutes: u64,
) -> Result<WriteUnlockStatus, String> {
    if !ALLOWED_MINUTES.contains(&minutes) {
        return Err("Choose 1, 5 or 15 minutes.".into());
    }
    let saved =
        crate::application::connections::load_connections(&runtime.paths.connections_file())?
            .into_iter()
            .find(|connection| connection.id == connection_id)
            .ok_or_else(|| "Connection not found".to_string())?;
    if !saved.params.read_only {
        return Err("This connection is not read-only.".into());
    }
    let driver = crate::drivers::registry::get_driver(&saved.params.driver)
        .await
        .ok_or_else(|| format!("Unsupported driver: {}", saved.params.driver))?;
    if driver.manifest().capabilities.readonly {
        return Err("This driver is read-only and cannot be unlocked.".into());
    }
    let deadline = now() + Duration::from_secs(minutes * 60);
    let wake = Arc::new(Notify::new());
    grants()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(
            (caller.key.clone(), connection_id.to_string()),
            Grant {
                deadline,
                held: false,
                owner: caller.owner,
                driver: saved.params.driver.clone(),
                wake,
            },
        );
    schedule_expiry(runtime.clone(), caller.clone(), connection_id.to_string());
    Ok(status_of(caller, connection_id))
}

async fn lock(
    runtime: &RuntimeContext,
    caller: &Caller,
    connection_id: &str,
    rollback: bool,
) -> Result<WriteUnlockStatus, String> {
    if rollback && query_sessions::connection_has_active_run(caller.owner, connection_id) {
        return Err("A query is still running on this connection. Stop it before locking.".into());
    }
    Ok(refresh(runtime, caller, connection_id, true, rollback).await)
}

async fn refresh(
    runtime: &RuntimeContext,
    caller: &Caller,
    connection_id: &str,
    lock_requested: bool,
    rollback: bool,
) -> WriteUnlockStatus {
    let (allowed, cleanup) = evaluate(caller, connection_id, lock_requested, rollback);
    if let Some(cleanup) = cleanup {
        finish_cleanup(runtime.clone(), cleanup).await;
    }
    if allowed {
        status_of(caller, connection_id)
    } else {
        WriteUnlockStatus::inactive()
    }
}

fn evaluate(
    caller: &Caller,
    connection_id: &str,
    lock_requested: bool,
    rollback: bool,
) -> (bool, Option<CleanupPlan>) {
    let mut grants = grants().lock().unwrap_or_else(|error| error.into_inner());
    let key = (caller.key.clone(), connection_id.to_string());
    let Some(grant) = grants.get_mut(&key) else {
        return (false, None);
    };
    if lock_requested {
        // A lock asked during a query must still take effect once that query ends,
        // instead of falling back to the original deadline.
        grant.deadline = now();
        grant.wake.notify_one();
    }
    let expired = grant.deadline <= now();
    if !expired && !lock_requested {
        return (true, None);
    }
    let busy = query_sessions::connection_busy(grant.owner, connection_id);
    if busy && !rollback {
        grant.held = true;
        return (true, None);
    }
    let plan = CleanupPlan {
        owner: grant.owner,
        caller_key: caller.key.clone(),
        connection_id: connection_id.to_string(),
        driver: grant.driver.clone(),
        rollback,
    };
    grants.remove(&key);
    (false, Some(plan))
}

struct CleanupPlan {
    owner: Option<Uuid>,
    caller_key: String,
    connection_id: String,
    driver: String,
    rollback: bool,
}

fn status_of(caller: &Caller, connection_id: &str) -> WriteUnlockStatus {
    let grants = grants().lock().unwrap_or_else(|error| error.into_inner());
    let Some(grant) = grants.get(&(caller.key.clone(), connection_id.to_string())) else {
        return WriteUnlockStatus::inactive();
    };
    let remaining = grant
        .deadline
        .duration_since(now())
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    WriteUnlockStatus {
        active: true,
        held_for_transaction: grant.held,
        remaining_seconds: remaining,
    }
}

fn spawn_cleanup(runtime: RuntimeContext, plan: CleanupPlan) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            finish_cleanup(runtime, plan).await;
        });
    }
}

async fn finish_cleanup(runtime: RuntimeContext, plan: CleanupPlan) {
    if plan.rollback {
        // Web windows share an owner. The caller key limits the rollback to
        // the window that asked. Desktop windows stay shared.
        query_sessions::rollback_connection(
            &runtime,
            plan.owner,
            &plan.connection_id,
            Some(&plan.caller_key),
        )
        .await;
    }
    // Last grant: release every remaining pinned session before the pool
    // closes. Hold the grant map across the selection so a grant created in
    // this gap cannot have its new transaction included.
    let detached = {
        let grants = grants().lock().unwrap_or_else(|error| error.into_inner());
        if grants.keys().any(|(_, id)| id == &plan.connection_id) {
            None
        } else {
            Some(query_sessions::detach_matching(
                &runtime,
                plan.owner,
                &plan.connection_id,
                None,
            ))
        }
    };
    let Some(detached) = detached else {
        return;
    };
    detached.rollback().await;
    // A new grant can start while that rollback is awaited.
    if grants_for_connection(&plan.connection_id) {
        return;
    }
    crate::pool_manager::close_writable_pools_for_connection_id(&plan.driver, &plan.connection_id)
        .await;
}

fn schedule_expiry(runtime: RuntimeContext, caller: Caller, connection_id: String) {
    // Unit tests move a fake clock and drive expiry through status calls.
    if cfg!(test) {
        return;
    }
    tokio::spawn(async move {
        watch_expiry(runtime, caller, connection_id).await;
    });
}

async fn watch_expiry(runtime: RuntimeContext, caller: Caller, connection_id: String) {
    loop {
        let (overdue, wake, deadline) = {
            let grants = grants().lock().unwrap_or_else(|error| error.into_inner());
            let Some(grant) = grants.get(&(caller.key.clone(), connection_id.clone())) else {
                break;
            };
            (
                grant.held || grant.deadline <= SystemTime::now(),
                grant.wake.clone(),
                grant.deadline,
            )
        };
        if !overdue {
            let wait = deadline
                .duration_since(SystemTime::now())
                .unwrap_or(Duration::ZERO);
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = wake.notified() => {}
            }
            continue;
        }
        query_sessions::refresh_held_transactions(&runtime, caller.owner, &connection_id).await;
        let (allowed, cleanup) = evaluate(&caller, &connection_id, false, false);
        if let Some(cleanup) = cleanup {
            finish_cleanup(runtime.clone(), cleanup).await;
        }
        if !allowed {
            break;
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
            _ = wake.notified() => {}
        }
    }
}

/// Drop every grant owned by a desktop window. Other windows keep theirs.
pub async fn revoke_desktop_window(runtime: &RuntimeContext, window_label: &str) {
    let caller = Caller::desktop(window_label);
    let plans = {
        let mut grants = grants().lock().unwrap_or_else(|error| error.into_inner());
        let keys: Vec<_> = grants
            .keys()
            .filter(|(key, _)| key == &caller.key)
            .cloned()
            .collect();
        keys.into_iter()
            .filter_map(|key| {
                grants.remove(&key).map(|grant| CleanupPlan {
                    owner: grant.owner,
                    caller_key: key.0.clone(),
                    connection_id: key.1,
                    driver: grant.driver,
                    rollback: false,
                })
            })
            .collect::<Vec<_>>()
    };
    for plan in plans {
        finish_cleanup(runtime.clone(), plan).await;
    }
}

fn grants_for_connection(connection_id: &str) -> bool {
    grants()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .keys()
        .any(|(_, id)| id == connection_id)
}

#[cfg(test)]
pub fn clear_grants_for_test() {
    grants()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clear();
    set_now_for_test(None);
}

/// Wall-clock instant used by tests that move the grant deadline.
#[cfg(test)]
pub fn unix(seconds: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(seconds)
}
