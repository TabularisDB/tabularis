//! Ping and reconnect I/O shared by both transports, and the health loop of
//! `tabularis web`.
//!
//! The desktop loop lives in `transport/desktop/health_check.rs`. The web loop
//! below runs the same lifecycle (`connection_lifecycle`) over the browser
//! sessions that hold each connection, and sends its events to those sessions
//! only.

use crate::application::connection_lifecycle::{
    auto_reconnect_for_tick, outcome_from_ping_error, plan_tick, ConnectionLifecycle,
    ConnectionLifecycleEvent, HealthTracker, PingOutcome, TickPing, CONNECTION_LIFECYCLE_EVENT,
    POOL_CLOSE_TIMEOUT, RECONNECT_TIMEOUT,
};
use crate::application::tunnels::{discard_ssh_tunnel, ssh_tunnel_lease, TunnelLease};
use crate::health_check::{DEFAULT_PING_INTERVAL, PING_TIMEOUT};
use crate::models::ConnectionParams;
use crate::runtime::state::ApplicationState;
use crate::runtime::RuntimeContext;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use uuid::Uuid;

pub const CONNECTION_HEALTH_FAILED_EVENT: &str = "connection-health-failed";

const NO_HOLDER: &str = "No session holds the connection";

/// How often a disabled web loop (interval 0) looks at the setting again.
const DISABLED_RECHECK: Duration = Duration::from_secs(30);

pub(crate) fn is_builtin_driver(driver: &str) -> bool {
    matches!(driver, "mysql" | "sqlite")
}

/// Ping a connection through its existing pool, without opening one.
pub(crate) async fn ping_resolved(params: &ConnectionParams, connection_id: &str) -> PingOutcome {
    if is_builtin_driver(&params.driver)
        && !crate::pool_manager::has_pool(params, Some(connection_id)).await
    {
        return PingOutcome::Error("No active connection pool".into());
    }

    let Some(driver) = crate::drivers::registry::get_driver(&params.driver).await else {
        return PingOutcome::Error(format!("Driver not found: {}", params.driver));
    };

    match tokio::time::timeout(PING_TIMEOUT, driver.ping(params)).await {
        Ok(Ok(())) => PingOutcome::Ok,
        Ok(Err(err)) => outcome_from_ping_error(&params.driver, params.database.primary(), &err),
        Err(_) => PingOutcome::TimedOut,
    }
}

/// Open a fresh pool for a built-in driver and ping through it. Plugin drivers
/// own their connections, so for them this is one more `ping`.
pub(crate) async fn reconnect(
    params: &ConnectionParams,
    connection_id: &str,
) -> Result<(), String> {
    let id = Some(connection_id);
    match params.driver.as_str() {
        "mysql" => drop(crate::pool_manager::get_mysql_pool_with_id(params, id).await?),
        "sqlite" => drop(crate::pool_manager::get_sqlite_pool_with_id(params, id).await?),
        _ => {}
    }
    let driver = crate::drivers::registry::get_driver(&params.driver)
        .await
        .ok_or_else(|| format!("Driver not found: {}", params.driver))?;
    driver.ping(params).await
}

/// Run the web health loop until the task is aborted. The interval and the
/// auto-reconnect setting are read from the config file, so a change in the
/// Web UI settings applies from the next tick without a restart.
pub fn spawn_headless(
    runtime: RuntimeContext,
    state: Arc<ApplicationState>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tracker: Option<(u64, HealthTracker)> = None;
        loop {
            let interval_secs = ping_interval_secs(&runtime);
            if interval_secs == 0 {
                tracker = None;
                tokio::time::sleep(DISABLED_RECHECK).await;
                continue;
            }
            let period = Duration::from_secs(interval_secs);
            if tracker.as_ref().map(|(secs, _)| *secs) != Some(interval_secs) {
                log::info!("Health check: web ping loop every {interval_secs}s");
                tracker = Some((interval_secs, HealthTracker::new(period)));
            }
            if let Some((_, tracker)) = tracker.as_mut() {
                if tracker.begin_tick(SystemTime::now()) {
                    log::info!("Health check: resumed after a long gap, re-checking connections");
                }
                let active = crate::health_check::active_connections().await;
                check_connections(&runtime, &state, tracker, active).await;
                tracker.end_tick(SystemTime::now());
            }
            tokio::time::sleep(period).await;
        }
    })
}

fn ping_interval_secs(runtime: &RuntimeContext) -> u64 {
    u64::from(
        crate::application::persistence::load_config(runtime)
            .ping_interval
            .unwrap_or(DEFAULT_PING_INTERVAL),
    )
}

/// One web tick over `connection_ids`: ping each, then recover or drop the
/// ones that failed, the same way the desktop loop does.
pub(crate) async fn check_connections(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    tracker: &mut HealthTracker,
    connection_ids: Vec<String>,
) {
    // Logout and session expiry drop the session but leave its connections
    // registered. One that no session holds is not checked: with auto-reconnect
    // on, recovering it would reopen its pools only to close them again. The
    // holder check and the removal are one registry operation, so a session that
    // reopens the connection meanwhile keeps it registered.
    let mut held = Vec::with_capacity(connection_ids.len());
    for connection_id in connection_ids {
        if crate::health_check::unregister_connection_if(&connection_id, || {
            owners(state, &connection_id).is_empty()
        })
        .await
        {
            tracker.forget(&connection_id);
        } else {
            held.push(connection_id);
        }
    }
    if held.is_empty() {
        return;
    }
    // Taken before any ping starts: a hold recorded after it was opened after
    // the pings, possibly on a pool that replaced the one that failed.
    let pinged = PingMark::now();
    let results = futures::future::join_all(held.into_iter().map(|id| async move {
        let (lease, outcome) = ping_saved(runtime, state, &id).await;
        (id, lease, outcome)
    }))
    .await;
    let tick: Vec<TickPing> = results
        .into_iter()
        .map(|(connection_id, lease, outcome)| TickPing {
            // A missing database answered. Only a dead link counts toward
            // tearing the whole connection down.
            verdict: tracker.record(&connection_id, !outcome.is_link_failure()),
            connection_id,
            lease,
            outcome,
        })
        .collect();

    let auto_reconnect = auto_reconnect_for_tick(&tick, || {
        crate::application::persistence::load_config(runtime)
            .auto_reconnect
            .unwrap_or(false)
    });
    let plan = plan_tick(tick, auto_reconnect, tracker);
    for discard in &plan.discards {
        if discard_ssh_tunnel(&discard.lease) {
            log::warn!(
                "Health check: discarding half-open SSH tunnel (generation {}), {} connections affected",
                discard.lease.generation,
                discard.recover.len()
            );
        }
    }
    for gone in plan.missing {
        note_missing_database(runtime, state, &gone.connection_id, &gone.database).await;
    }
    for failed in plan.failed {
        if failed.recover {
            recover_connection(runtime, state, &failed.connection_id, pinged).await;
        } else {
            log::error!(
                "Health check: connection {} failed, disconnecting",
                failed.connection_id
            );
            handle_connection_failure(
                runtime,
                state,
                &failed.connection_id,
                pinged,
                &failed.error,
            )
            .await;
        }
    }
}

/// Prune the database, or end the session when it was the only one, once for
/// each browser session that holds the connection, as a query of that session
/// that hit the missing database would. Each holder is told with
/// `database-dropped`, and the pools close when the last holder lets go.
async fn note_missing_database(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    connection_id: &str,
    database: &str,
) {
    log::warn!(
        "Health check: database {database} on {connection_id} is gone; pruning or ending the session"
    );
    for owner in owners(state, connection_id) {
        crate::application::missing_database::note_missing_database(
            runtime,
            state,
            Some(owner),
            connection_id,
            database,
        )
        .await;
    }
}

/// Browser sessions that hold `connection_id` open.
fn owners(state: &ApplicationState, connection_id: &str) -> Vec<Uuid> {
    state
        .web_active_connections
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .filter(|(_, connections)| connections.contains(connection_id))
        .map(|(session_id, _)| *session_id)
        .collect()
}

/// The hold generations at the start of a tick's pings: every hold recorded
/// afterwards has a generation of at least this value
/// (`hold_generation_mark`). A failed ping only speaks for the pools of the
/// holds that existed when it started.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PingMark(u64);

impl PingMark {
    fn now() -> Self {
        Self(crate::application::connections::hold_generation_mark())
    }
}

/// Whether a session holds `connection_id` through a hold recorded after
/// `pinged`, that is, it opened the connection again after the failed ping
/// started. Its pool may have replaced the one that failed, so the failure must
/// not clean it up. Takes the same locks in the same order as `take_holds`.
fn reopened_since(state: &ApplicationState, connection_id: &str, pinged: PingMark) -> bool {
    let sessions = state
        .web_active_connections
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let generations = state
        .web_hold_generations
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    sessions
        .iter()
        .filter(|(_, connections)| connections.contains(connection_id))
        .any(|(session_id, _)| {
            generations
                .get(&(*session_id, connection_id.to_string()))
                .is_some_and(|generation| *generation >= pinged.0)
        })
}

/// One session's hold of a connection: the session and the generation its
/// hold got when it opened the connection (`web_hold_generations`). A later
/// open by the same session is a different hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Hold {
    session: Uuid,
    generation: u64,
}

/// Remove `connection_id` from every session and return the holds taken.
fn take_holds(state: &ApplicationState, connection_id: &str) -> Vec<Hold> {
    let mut sessions = state
        .web_active_connections
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let generations = state
        .web_hold_generations
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let mut holds = Vec::new();
    sessions.retain(|session_id, connections| {
        if connections.remove(connection_id) {
            holds.push(Hold {
                session: *session_id,
                generation: generations
                    .get(&(*session_id, connection_id.to_string()))
                    .copied()
                    .unwrap_or(0),
            });
        }
        !connections.is_empty()
    });
    holds
}

/// Whether `hold` is still the session's latest hold of `connection_id` in
/// `generations` (`web_hold_generations`), that is, the session has not opened
/// the connection again since the hold was taken (whether or not it still
/// holds the reopened one).
fn is_latest_hold(
    generations: &std::collections::HashMap<(Uuid, String), u64>,
    connection_id: &str,
    hold: Hold,
) -> bool {
    generations
        .get(&(hold.session, connection_id.to_string()))
        .copied()
        .unwrap_or(0)
        == hold.generation
}

/// What belongs to one lifetime of a connection's pools: the tab sessions and
/// routine debuggers of the sessions that held it. Taken in the same step as
/// the pools leave the registry, so anything opened afterwards, which can only
/// use a new pool, is never part of it.
struct BoundToPools {
    tab_sessions: crate::application::query_sessions::TakenTabSessions,
    debuggers: crate::application::routine_debug::TakenDebuggers,
}

impl BoundToPools {
    fn take(sessions: &[Uuid], connection_id: &str) -> Self {
        let owners: Vec<Option<Uuid>> = sessions.iter().copied().map(Some).collect();
        let tab_sessions =
            crate::application::query_sessions::take_connection(&owners, connection_id);
        let mut debuggers = crate::application::routine_debug::TakenDebuggers::default();
        for owner in &owners {
            debuggers.merge(crate::application::routine_debug::take(
                *owner,
                Some(connection_id),
            ));
        }
        Self {
            tab_sessions,
            debuggers,
        }
    }

    /// Release what was taken. Returns how many tab sessions were released.
    async fn release(self, runtime: &RuntimeContext) -> usize {
        let released =
            crate::application::query_sessions::release_taken(runtime, self.tab_sessions);
        crate::application::routine_debug::release_taken(self.debuggers).await;
        released
    }
}

/// The connection's SSH tunnel lease, taken before resolving, and its resolved
/// params. An SSH passphrase prompt, if resolving needs one, goes to a session
/// that holds the connection rather than to every browser.
fn resolve_saved(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
) -> Result<(Option<TunnelLease>, ConnectionParams), String> {
    let lease =
        crate::application::connections::load_connections(&runtime.paths.connections_file())?
            .into_iter()
            .find(|saved| saved.id == connection_id)
            .and_then(|saved| {
                let mut params = saved.params;
                params.connection_id = Some(connection_id.to_string());
                crate::application::tunnels::expand_connection_params(runtime, &params).ok()
            })
            .and_then(|expanded| ssh_tunnel_lease(&expanded));
    let (_, params) = crate::application::connections::resolve_saved_connection_params(
        runtime,
        owner,
        connection_id,
    )?;
    Ok((lease, params))
}

async fn resolve_off_thread(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    connection_id: &str,
) -> Result<(Option<TunnelLease>, ConnectionParams), String> {
    // Resolving without a holder would broadcast an SSH prompt to every session.
    let Some(owner) = owners(state, connection_id).into_iter().next() else {
        return Err(NO_HOLDER.to_string());
    };
    let runtime = runtime.clone();
    let connection_id = connection_id.to_string();
    tokio::task::spawn_blocking(move || resolve_saved(&runtime, Some(owner), &connection_id))
        .await
        .map_err(|e| format!("Resolving connection params failed: {e}"))?
}

async fn ping_saved(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    connection_id: &str,
) -> (Option<TunnelLease>, PingOutcome) {
    match resolve_off_thread(runtime, state, connection_id).await {
        Ok((lease, params)) => (lease, ping_resolved(&params, connection_id).await),
        Err(err) => (None, PingOutcome::Error(err)),
    }
}

/// Replace the pools of a failed connection and test it once, within
/// `RECONNECT_TIMEOUT`. Released tab sessions are not replayed.
async fn recover_connection(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    connection_id: &str,
    pinged: PingMark,
) {
    log::warn!(
        "Health check: connection {} failed, reconnecting once",
        connection_id
    );
    emit_lifecycle(
        runtime,
        &owners(state, connection_id),
        connection_id,
        ConnectionLifecycle::Reconnecting,
    );

    let recovery = async {
        let (_, params) = resolve_off_thread(runtime, state, connection_id).await?;
        let released_sessions = if is_builtin_driver(&params.driver) {
            match close_connection_resources(runtime, state, connection_id, pinged).await {
                Some(released) => released,
                None => return Ok(None),
            }
        } else {
            0
        };
        reconnect(&params, connection_id).await?;
        Ok(Some(released_sessions))
    };
    let attempt = tokio::time::timeout(RECONNECT_TIMEOUT, recovery)
        .await
        .unwrap_or_else(|_| Err("Reconnect timed out".to_string()));

    match attempt {
        // Nothing was closed, so no tab session was released.
        Ok(None) => {
            log::info!(
                "Health check: connection {} was opened again after its ping failed; leaving its new pool",
                connection_id
            );
            emit_lifecycle(
                runtime,
                &owners(state, connection_id),
                connection_id,
                ConnectionLifecycle::Reconnected {
                    released_sessions: 0,
                },
            );
        }
        // The last holder left during the attempt. Its pool is left open, as
        // logout leaves the pools of the connections it held: pools close by
        // connection ID, so closing it here could close the pool of a session
        // that has just opened the connection again.
        Ok(Some(_))
            if crate::health_check::unregister_connection_if(connection_id, || {
                owners(state, connection_id).is_empty()
            })
            .await =>
        {
            log::info!(
                "Health check: connection {} reconnected, but no session holds it now",
                connection_id
            );
        }
        Ok(Some(released_sessions)) => {
            log::info!("Health check: connection {} reconnected", connection_id);
            emit_lifecycle(
                runtime,
                &owners(state, connection_id),
                connection_id,
                ConnectionLifecycle::Reconnected { released_sessions },
            );
        }
        Err(err) => {
            log::error!(
                "Health check: reconnect failed for {}: {}",
                connection_id,
                err
            );
            handle_connection_failure(runtime, state, connection_id, pinged, &err).await;
        }
    }
}

/// Take the connection away from every session that holds it, close its
/// pools, and tell those sessions.
///
/// Everything this cleanup acts on is taken in one step, under the pool
/// registry write lock, as the failed pools leave the registry: the holds
/// (each with its generation), their tab sessions and their routine debuggers.
/// No pool can be opened for the connection during that step, so all of it
/// belongs to the failed pools. After it nothing is looked up again by
/// connection ID: whatever a session opens during the awaits below (a fresh
/// pool, a new hold, new tab sessions) is a different object and is never
/// released. The failure is sent for a hold only if it is still the session's
/// latest hold, checked and queued under the lock that records new holds.
///
/// When a session opened the connection again after the failed ping started
/// (`pinged`), its pool may have replaced the failed one, and nothing is
/// cleaned up. That check runs in the same step, so a session cannot reopen
/// between it and the pools leaving the registry.
async fn handle_connection_failure(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    connection_id: &str,
    pinged: PingMark,
    error: &str,
) {
    let Some((retired, (holds, bound))) = retire_pools_with(runtime, connection_id, || {
        if reopened_since(state, connection_id, pinged) {
            return None;
        }
        let holds = take_holds(state, connection_id);
        let sessions: Vec<Uuid> = holds.iter().map(|hold| hold.session).collect();
        Some((holds, BoundToPools::take(&sessions, connection_id)))
    })
    .await
    else {
        log::info!(
            "Health check: connection {} was opened again after its ping failed; leaving its new pool",
            connection_id
        );
        return;
    };
    // The connection stays registered while a session that opened it again
    // holds it: sessions record their hold before registering.
    crate::health_check::unregister_connection_if(connection_id, || {
        owners(state, connection_id).is_empty()
    })
    .await;
    bound.release(runtime).await;
    close_retired(retired, connection_id).await;

    for hold in holds {
        let payload = serde_json::json!({
            "connectionId": connection_id,
            "error": error,
            "generation": hold.generation,
        });
        // The check and the enqueue run under the generations lock, which a
        // session takes to record a new hold (`register_active_connection`).
        // So a reopen cannot register in between: the failure is either queued
        // to the session before the reopen registers, and so before the
        // reopen's `connections:active-changed`, or not sent at all.
        {
            let generations = state
                .web_hold_generations
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if !is_latest_hold(&generations, connection_id, hold) {
                continue;
            }
            if let Err(e) = runtime.events.emit_to(
                hold.session,
                CONNECTION_HEALTH_FAILED_EVENT,
                payload,
            ) {
                log::error!("Health check: failed to emit {CONNECTION_HEALTH_FAILED_EVENT}: {e}");
            }
        }
        crate::application::connections::emit_active_connections(
            runtime,
            Some(state),
            Some(hold.session),
        )
        .await;
    }
}

/// Release the tab sessions and routine debuggers of the connection's holders,
/// taken as its pools leave the registry, then close those pools. Returns how
/// many tab sessions were released, or `None`, with nothing released or
/// closed, when a session opened the connection again after `pinged`.
async fn close_connection_resources(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    connection_id: &str,
    pinged: PingMark,
) -> Option<usize> {
    let (retired, bound) = retire_pools_with(runtime, connection_id, || {
        if reopened_since(state, connection_id, pinged) {
            return None;
        }
        Some(BoundToPools::take(&owners(state, connection_id), connection_id))
    })
    .await?;
    let released = bound.release(runtime).await;
    close_retired(retired, connection_id).await;
    Some(released)
}

/// Run `take` under the pool registry lock and, when it returns `Some`, take
/// the connection's pools out of the registry, to be closed by
/// `close_retired` once its sessions are released. When `take` returns `None`
/// nothing is retired. When the driver can't be looked up no pools are
/// retired, and `take` still runs.
async fn retire_pools_with<T>(
    runtime: &RuntimeContext,
    connection_id: &str,
    take: impl FnOnce() -> Option<T>,
) -> Option<(Option<crate::pool_manager::RetiredPools>, T)> {
    match crate::application::connections::saved_connection_driver(runtime, connection_id) {
        Ok(driver) => {
            crate::pool_manager::retire_pools_for_connection_id_if(&driver, connection_id, take)
                .await
                .map(|(retired, value)| (Some(retired), value))
        }
        Err(err) => {
            log::warn!("Health check: cannot close pools for {connection_id}: {err}");
            take().map(|value| (None, value))
        }
    }
}

async fn close_retired(retired: Option<crate::pool_manager::RetiredPools>, connection_id: &str) {
    let Some(retired) = retired else {
        return;
    };
    if !retired.close_within(POOL_CLOSE_TIMEOUT).await {
        log::warn!(
            "Health check: pools for {connection_id} are still closing; a checked-out connection has not been returned"
        );
    }
}

fn emit_lifecycle(
    runtime: &RuntimeContext,
    owners: &[Uuid],
    connection_id: &str,
    lifecycle: ConnectionLifecycle,
) {
    let event = ConnectionLifecycleEvent {
        connection_id: connection_id.to_string(),
        lifecycle,
    };
    let payload = match serde_json::to_value(event) {
        Ok(payload) => payload,
        Err(e) => {
            log::error!("Health check: failed to encode {CONNECTION_LIFECYCLE_EVENT}: {e}");
            return;
        }
    };
    for owner in owners {
        if let Err(e) = runtime
            .events
            .emit_to(*owner, CONNECTION_LIFECYCLE_EVENT, payload.clone())
        {
            log::error!("Health check: failed to emit {CONNECTION_LIFECYCLE_EVENT}: {e}");
        }
    }
}

#[cfg(test)]
#[path = "connection_health_tests.rs"]
mod tests;
