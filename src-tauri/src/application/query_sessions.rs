//! Database tab sessions are namespaced independently of authenticated browser sessions.
use crate::drivers::driver_trait::DatabaseDriver;
use crate::runtime::RuntimeContext;
use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use uuid::Uuid;

tokio::task_local! {
    static CURRENT_GRANT_EPOCH: Option<u64>;
}

/// Run `future` with the admitted tenant grant epoch bound to the task so any
/// pinned tab/transaction sessions opened during the request carry that epoch
/// and include it in their driver session key.
pub async fn scope_grant_epoch<F, T>(epoch: Option<u64>, future: F) -> T
where
    F: Future<Output = T>,
{
    CURRENT_GRANT_EPOCH.scope(epoch, future).await
}

fn current_grant_epoch() -> Option<u64> {
    CURRENT_GRANT_EPOCH.try_with(|epoch| *epoch).ok().flatten()
}

struct Session {
    owner: Option<Uuid>,
    connection_id: String,
    grant_epoch: Option<u64>,
    /// Window scope the run started in, when one was active.
    /// Rollback filters a `web:` key to that window. Desktop stays shared.
    caller_key: Option<String>,
    tab_id: String,
    driver: Arc<dyn DatabaseDriver>,
    active_runs: usize,
    saw_transaction: bool,
    in_transaction: bool,
    overlapping_runs: bool,
    last_run: u64,
    /// DDL ran inside a transaction that is still open, so `schema-changed`
    /// has not gone out yet (see `schema_changes::settle`).
    pending_schema_change: bool,
}

/// Decrements the session's active-run count when the request ends, including
/// when the request is cancelled before it can report.
pub struct SessionRun {
    key: String,
}

fn connection_runs() -> &'static Mutex<HashMap<(Option<Uuid>, String), usize>> {
    static RUNS: OnceLock<Mutex<HashMap<(Option<Uuid>, String), usize>>> = OnceLock::new();
    RUNS.get_or_init(Default::default)
}

/// Counts a query that has no tab session, so expiry can see it.
pub struct ConnectionRun {
    owner: Option<Uuid>,
    connection_id: String,
}

pub fn begin_connection_run(owner: Option<Uuid>, connection_id: &str) -> ConnectionRun {
    let key = (owner, connection_id.to_string());
    let mut runs = connection_runs()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    *runs.entry(key).or_insert(0) += 1;
    ConnectionRun {
        owner,
        connection_id: connection_id.to_string(),
    }
}

impl Drop for ConnectionRun {
    fn drop(&mut self) {
        let key = (self.owner, self.connection_id.clone());
        let mut runs = connection_runs()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let Some(count) = runs.get_mut(&key) else {
            return;
        };
        *count = count.saturating_sub(1);
        if *count == 0 {
            runs.remove(&key);
        }
    }
}

fn sessions() -> &'static Mutex<HashMap<String, Session>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Session>>> = OnceLock::new();
    SESSIONS.get_or_init(Default::default)
}

pub fn key(owner: Option<Uuid>, connection_id: &str, tab_id: &str) -> String {
    match current_grant_epoch() {
        Some(epoch) => serde_json::to_string(&(owner, connection_id, tab_id, epoch))
            .expect("session key is serializable"),
        None => serde_json::to_string(&(owner, connection_id, tab_id))
            .expect("session key is serializable"),
    }
}

pub fn register(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
    driver: Arc<dyn DatabaseDriver>,
) -> SessionRun {
    static NEXT_RUN: AtomicU64 = AtomicU64::new(1);
    let grant_epoch = current_grant_epoch();
    let key = key(owner, connection_id, tab_id);
    let caller_key =
        crate::application::read_only::current_caller().map(|caller| caller.key().to_string());
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let session = sessions.entry(key.clone()).or_insert_with(|| Session {
        owner,
        connection_id: connection_id.to_string(),
        grant_epoch,
        caller_key: caller_key.clone(),
        tab_id: tab_id.to_string(),
        driver,
        active_runs: 0,
        saw_transaction: false,
        in_transaction: false,
        overlapping_runs: false,
        last_run: 0,
        pending_schema_change: false,
    });
    // A session created by another window keeps that window's key. Overwriting
    // it would point roll back at the new window and leave the window that
    // still holds the grant unable to reach the transaction. The browser keeps
    // its window id for the page session, so a reload of that window still matches.
    if session.caller_key.is_none() {
        session.caller_key = caller_key;
    }
    session.overlapping_runs |= session.active_runs > 0;
    session.active_runs += 1;
    session.last_run = NEXT_RUN.fetch_add(1, Ordering::Relaxed);
    SessionRun { key }
}

impl SessionRun {
    pub fn key(&self) -> &str {
        &self.key
    }
}

impl Drop for SessionRun {
    fn drop(&mut self) {
        let mut sessions = sessions().lock().unwrap_or_else(|error| error.into_inner());
        let Some(session) = sessions.get_mut(&self.key) else {
            return;
        };
        session.active_runs = session.active_runs.saturating_sub(1);
        if session.active_runs == 0 {
            session.overlapping_runs = false;
        }
        if session.active_runs == 0 && !session.saw_transaction && !session.in_transaction {
            sessions.remove(&self.key);
        }
    }
}

/// Records a finished run on its tab and says whether `schema-changed` is due.
///
/// A run without a tab session, or one whose session is gone, cannot be inside
/// a transaction we track, so its change is announced at once.
pub fn settle_schema_change(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: Option<&str>,
    ran_ddl: bool,
    in_transaction: bool,
) -> bool {
    settle_schema_run(
        owner,
        connection_id,
        tab_id,
        super::schema_changes::Run::changed(ran_ddl),
        in_transaction,
    )
}

/// [`settle_schema_change`] for a run that may have ended a transaction, which
/// releases what the tab held even when a new transaction is already open.
pub(super) fn settle_schema_run(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: Option<&str>,
    run: super::schema_changes::Run,
    in_transaction: bool,
) -> bool {
    let Some(tab_id) = tab_id else {
        return run.changed || run.changed_before_boundary;
    };
    let key = key(owner, connection_id, tab_id);
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let Some(session) = sessions.get_mut(&key) else {
        return run.changed || run.changed_before_boundary;
    };
    let settled =
        super::schema_changes::settle_run(session.pending_schema_change, run, in_transaction);
    session.pending_schema_change = settled.pending;
    settled.emit
}

pub fn report(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: Option<&str>,
    in_transaction: bool,
) {
    let Some(tab_id) = tab_id else { return };
    let key = key(owner, connection_id, tab_id);
    if let Some(session) = sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_mut(&key)
    {
        // Concurrent requests can report in a different order from execution.
        // Keep the hold for expiry to recheck against the driver after both end.
        session.in_transaction =
            in_transaction || (session.overlapping_runs && session.in_transaction);
        session.saw_transaction |= in_transaction;
    }
    emit_state(runtime, owner, tab_id, in_transaction);
}

fn emit_state(runtime: &RuntimeContext, owner: Option<Uuid>, tab_id: &str, in_transaction: bool) {
    let payload = serde_json::json!({"session_id": tab_id, "in_transaction": in_transaction});
    let _ = match owner {
        Some(owner) => runtime
            .events
            .emit_to(owner, "session-transaction-state", payload),
        None => runtime.events.emit("session-transaction-state", payload),
    };
}

pub async fn release(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
) -> Result<(), String> {
    let key = key(owner, connection_id, tab_id);
    let session = sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&key);
    if let Some(session) = session {
        session.driver.release_session(&key).await;
    }
    emit_state(runtime, owner, tab_id, false);
    Ok(())
}

fn take_matching(owner: Option<Uuid>, connection_id: Option<&str>) -> Vec<(String, Session)> {
    take_matching_filtered(owner, connection_id, None)
}

fn take_matching_filtered(
    owner: Option<Uuid>,
    connection_id: Option<&str>,
    caller_key: Option<&str>,
) -> Vec<(String, Session)> {
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let keys: Vec<_> = sessions
        .iter()
        .filter(|(_, session)| {
            session.owner == owner
                && connection_id.is_none_or(|id| session.connection_id == id)
                && caller_key.is_none_or(|key| session.caller_key.as_deref() == Some(key))
        })
        .map(|(key, _)| key.clone())
        .collect();
    keys.into_iter()
        .filter_map(|key| sessions.remove(&key).map(|session| (key, session)))
        .collect()
}

/// Tab sessions taken out of the registry by [`take_connection`], to be
/// released by [`release_taken`]. A tab session registered after the take is
/// not among them.
pub struct TakenTabSessions(Vec<(String, Session)>);

/// Take the tab sessions of `owners` on `connection_id` out of the registry
/// without releasing them. Synchronous, so it can run under another lock.
pub fn take_connection(owners: &[Option<Uuid>], connection_id: &str) -> TakenTabSessions {
    TakenTabSessions(
        owners
            .iter()
            .flat_map(|owner| take_matching(*owner, Some(connection_id)))
            .collect(),
    )
}

/// Release tab sessions taken by [`take_connection`]. Returns how many there were.
pub fn release_taken(runtime: &RuntimeContext, taken: TakenTabSessions) -> usize {
    let count = taken.0.len();
    for (key, session) in taken.0 {
        emit_state(runtime, session.owner, &session.tab_id, false);
        tokio::spawn(async move {
            session.driver.release_session(&key).await;
        });
    }
    count
}

#[cfg(test)]
pub(crate) fn is_registered(owner: Option<Uuid>, connection_id: &str, tab_id: &str) -> bool {
    sessions()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains_key(&key(owner, connection_id, tab_id))
}

fn connection_run_active(owner: Option<Uuid>, connection_id: &str) -> bool {
    connection_runs()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&(owner, connection_id.to_string()))
        .is_some_and(|count| *count > 0)
}

/// A query is in flight, or the last report left a transaction open.
pub fn connection_busy(owner: Option<Uuid>, connection_id: &str) -> bool {
    let session_busy = sessions()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .values()
        .any(|session| {
            session.owner == owner
                && session.connection_id == connection_id
                && (session.active_runs > 0 || session.in_transaction)
        });
    session_busy || connection_run_active(owner, connection_id)
}

pub fn connection_has_active_run(owner: Option<Uuid>, connection_id: &str) -> bool {
    let session_busy = sessions()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .values()
        .any(|session| {
            session.owner == owner
                && session.connection_id == connection_id
                && session.active_runs > 0
        });
    session_busy || connection_run_active(owner, connection_id)
}

/// Refresh idle transactions that keep a write grant alive. The plugin may
/// have rolled one back since the last query response, for example on idle expiry.
pub async fn refresh_held_transactions(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
) {
    let idle_transactions: Vec<_> = sessions()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .filter(|(_, session)| {
            session.owner == owner
                && session.connection_id == connection_id
                && session.active_runs == 0
                && session.in_transaction
        })
        .map(|(key, session)| (key.clone(), session.last_run, session.driver.clone()))
        .collect();
    for (key, last_run, driver) in idle_transactions {
        if driver.session_in_transaction(&key).await == Some(false) {
            clear_idle_transaction(runtime, &key, last_run);
        }
    }
}

fn clear_idle_transaction(runtime: &RuntimeContext, key: &str, last_run: u64) {
    let (owner, tab_id) = {
        let mut sessions = sessions().lock().unwrap_or_else(|error| error.into_inner());
        let Some(session) = sessions.get_mut(key) else {
            return;
        };
        if session.last_run != last_run || session.active_runs != 0 || !session.in_transaction {
            return;
        }
        session.in_transaction = false;
        session.pending_schema_change = false;
        (session.owner, session.tab_id.clone())
    };
    emit_state(runtime, owner, &tab_id, false);
}

/// Roll back pinned sessions for one window and connection.
///
/// The driver's `release_session` rolls the pinned transaction back. Drivers
/// without a pinned session no-op.
pub struct DetachedSessions {
    owner: Option<Uuid>,
    items: Vec<(String, Session)>,
}

impl DetachedSessions {
    pub async fn rollback(self, runtime: &RuntimeContext) {
        for (key, session) in self.items {
            emit_state(runtime, self.owner, &session.tab_id, false);
            session.driver.release_session(&key).await;
        }
    }
}

/// Remove matching sessions now, so the caller can hold another lock across
/// the decision and the selection. [`DetachedSessions::rollback`] does the I/O.
pub fn detach_matching(
    owner: Option<Uuid>,
    connection_id: &str,
    caller_key: Option<&str>,
) -> DetachedSessions {
    // Web windows share an authenticated session id. Roll back only the window
    // that asked. Desktop windows share `owner == None` and stay together.
    let items = if caller_key.is_some_and(|key| key.starts_with("web:")) {
        take_matching_filtered(owner, Some(connection_id), caller_key)
    } else {
        take_matching(owner, Some(connection_id))
    };
    DetachedSessions { owner, items }
}

pub async fn rollback_connection(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    caller_key: Option<&str>,
) {
    detach_matching(owner, connection_id, caller_key)
        .rollback(runtime)
        .await;
}

/// Returns how many tab sessions were released.
pub async fn release_connection(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
) -> usize {
    release_taken(runtime, take_connection(&[owner], connection_id))
}

pub fn clear_owner(owner: Uuid) {
    for (key, session) in take_matching(Some(owner), None) {
        tokio::spawn(async move {
            session.driver.release_session(&key).await;
        });
    }
}

#[cfg(test)]
mod tests;

/// Release all browser and desktop tab sessions before a machine lifecycle
/// operation returns. Existing database operations may finish first.
pub async fn release_provisioned_connection(runtime: &RuntimeContext, connection_id: &str) {
    let removed = {
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        let keys: Vec<_> = sessions
            .iter()
            .filter(|(_, s)| s.connection_id == connection_id)
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|k| sessions.remove(&k).map(|s| (k, s)))
            .collect::<Vec<_>>()
    };
    for (key, session) in removed {
        session.driver.release_session(&key).await;
        emit_state(runtime, session.owner, &session.tab_id, false);
    }
}

/// Release pinned tab/transaction sessions for `session_ids` on `connection_id`
/// that were admitted under a grant epoch strictly older than `committed_epoch`.
/// Awaits `driver.release_session` acknowledgement for each affected session.
/// Sessions opened under `>= committed_epoch` (e.g. retained DB after narrowing)
/// are left untouched.
pub async fn release_tenant_connection_older_than(
    runtime: &RuntimeContext,
    session_ids: &[Uuid],
    connection_id: &str,
    committed_epoch: u64,
) {
    if session_ids.is_empty() {
        return;
    }
    let removed = {
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        let keys: Vec<_> = sessions
            .iter()
            .filter(|(_, s)| {
                s.connection_id == connection_id
                    && s.owner.is_some_and(|owner| session_ids.contains(&owner))
                    && s.grant_epoch.unwrap_or(0) < committed_epoch
            })
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|k| sessions.remove(&k).map(|s| (k, s)))
            .collect::<Vec<_>>()
    };
    for (key, session) in removed {
        session.driver.release_session(&key).await;
        emit_state(runtime, session.owner, &session.tab_id, false);
    }
}
