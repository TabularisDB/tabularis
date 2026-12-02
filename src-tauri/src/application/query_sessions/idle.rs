//! Rolls back Manual commit transactions left idle, and tells the editor.
//!
//! The host owns this timeout, as DBeaver does, because only the host can
//! tell the editor: a driver's own idle sweep stays as a backstop and is
//! silent.

use super::{emit, emit_state, sessions, set_state, TabState};
use crate::drivers::driver_trait::DatabaseDriver;
use crate::runtime::RuntimeContext;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;

/// A Manual commit transaction left without a run for this long is rolled
/// back, so an abandoned tab does not hold its locks. DBeaver's default for
/// "End idle transactions", and the sweep the PostgreSQL drivers already run.
pub const MANUAL_COMMIT_IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);

const CHECK_INTERVAL: Duration = Duration::from_secs(30);

/// The sessions a sweep looks at: every one in production, those of one
/// owner in tests, which share the session table.
type SweepScope = Option<Option<Uuid>>;

/// A Manual commit transaction past the timeout, with no run in flight.
struct IdleTransaction {
    key: String,
    owner: Option<Uuid>,
    connection_id: String,
    tab_id: String,
    driver: Arc<dyn DatabaseDriver>,
}

/// Start the periodic check the first time a Manual commit transaction
/// opens. It lives as long as the process, like the sessions it watches.
pub(super) fn start_sweep(runtime: &RuntimeContext) {
    static STARTED: OnceLock<()> = OnceLock::new();
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    STARTED.get_or_init(|| {
        let runtime = runtime.clone();
        handle.spawn(async move {
            let mut interval = tokio::time::interval(CHECK_INTERVAL);
            loop {
                interval.tick().await;
                roll_back_idle(&runtime, Instant::now(), MANUAL_COMMIT_IDLE_TIMEOUT, None).await;
            }
        });
    });
}

/// Roll back every Manual commit transaction idle past `timeout`. Returns
/// the tabs rolled back.
pub(super) async fn roll_back_idle(
    runtime: &RuntimeContext,
    now: Instant,
    timeout: Duration,
    scope: SweepScope,
) -> Vec<String> {
    let idle = idle_transactions(now, timeout, scope);
    for transaction in &idle {
        roll_back(runtime, transaction, timeout).await;
    }
    if !idle.is_empty() {
        log::info!(
            "Rolled back {} manual commit transaction(s) idle for {} minutes",
            idle.len(),
            timeout.as_secs() / 60
        );
    }
    idle.into_iter().map(|idle| idle.tab_id).collect()
}

fn idle_transactions(now: Instant, timeout: Duration, scope: SweepScope) -> Vec<IdleTransaction> {
    let sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .iter()
        .filter(|(_, s)| {
            scope.is_none_or(|owner| s.owner == owner)
                && s.manual_commit
                && s.in_transaction
                && s.active_runs == 0
                && now.saturating_duration_since(s.last_activity) >= timeout
        })
        .map(|(key, s)| IdleTransaction {
            key: key.clone(),
            owner: s.owner,
            connection_id: s.connection_id.clone(),
            tab_id: s.tab_id.clone(),
            driver: s.driver.clone(),
        })
        .collect()
}

/// A rollback that fails still ends the session, through `release_session`,
/// which closes a connection it cannot reset.
async fn roll_back(runtime: &RuntimeContext, idle: &IdleTransaction, timeout: Duration) {
    if let Err(error) = idle.driver.rollback_session(&idle.key).await {
        log::warn!("Rolling back an idle transaction failed: {error}");
        idle.driver.release_session(&idle.key).await;
    }
    set_state(&idle.key, false);
    let state = TabState::closed(&idle.connection_id, &idle.tab_id);
    emit_state(runtime, idle.owner, state);
    let ended = serde_json::json!({
        "session_id": idle.tab_id,
        "connection_id": idle.connection_id,
        "reason": "idle",
        "idle_minutes": timeout.as_secs() / 60,
    });
    emit(runtime, idle.owner, "session-transaction-ended", ended);
}
