//! Rolls back Manual commit transactions left idle, and tells the editor.
//!
//! The host owns this timeout, as DBeaver does, because only the host can
//! tell the editor: a driver's own idle sweep stays as a backstop and is
//! silent.

use super::operation::{self, Outcome, SessionOperation};
use super::{emit, finish_and_publish, sessions, PendingChange, Session};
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
    let claimed = claim_idle(now, timeout, scope);
    let mut rolled_back = Vec::with_capacity(claimed.len());
    for (rollback, driver) in claimed {
        rolled_back.push(rollback.tab_id.clone());
        roll_back(runtime, rollback, driver, timeout).await;
    }
    if !rolled_back.is_empty() {
        log::info!(
            "Rolled back {} manual commit transaction(s) idle for {} minutes",
            rolled_back.len(),
            timeout.as_secs() / 60
        );
    }
    rolled_back
}

/// Claim the idle transactions under the session lock: each claim holds its
/// session, so a run that starts before the rollback ends is refused instead
/// of being rolled back with it.
fn claim_idle(
    now: Instant,
    timeout: Duration,
    scope: SweepScope,
) -> Vec<(SessionOperation, Arc<dyn DatabaseDriver>)> {
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .iter_mut()
        .filter(|(_, session)| is_idle(session, now, timeout, scope))
        .map(|(key, session)| {
            let driver = session.driver.clone();
            (operation::start_idle_rollback(key, session), driver)
        })
        .collect()
}

fn is_idle(session: &Session, now: Instant, timeout: Duration, scope: SweepScope) -> bool {
    scope.is_none_or(|owner| session.owner == owner)
        && session.manual_commit
        && session.in_transaction
        && session.active_runs == 0
        && !session.idle_rollback
        && now.saturating_duration_since(session.last_activity) >= timeout
}

/// A rollback that fails still ends the session, through `release_session`,
/// which closes a connection it cannot reset.
async fn roll_back(
    runtime: &RuntimeContext,
    rollback: SessionOperation,
    driver: Arc<dyn DatabaseDriver>,
    timeout: Duration,
) {
    if let Err(error) = driver.rollback_session(rollback.key()).await {
        log::warn!("Rolling back an idle transaction failed: {error}");
        driver.release_session(rollback.key()).await;
    }
    let owner = rollback.owner;
    let ended = serde_json::json!({
        "session_id": rollback.tab_id,
        "connection_id": rollback.connection_id,
        "reason": "idle",
        "idle_minutes": timeout.as_secs() / 60,
    });
    let closed = Outcome {
        in_transaction: Some(false),
        change: PendingChange::default(),
    };
    // Published under the session lock, so a run that starts once the claim
    // is released reports after this closed state, never before it.
    finish_and_publish(runtime, rollback, closed, |_| {
        emit(runtime, owner, "session-transaction-ended", ended);
    });
}
