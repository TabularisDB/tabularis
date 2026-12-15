use super::*;
use crate::application::connection_lifecycle::FAILURE_THRESHOLD;
use crate::application::connections::{execute, register_active_connection, ConnectionCommand};
use crate::models::DatabaseSelection;
use crate::runtime::events::RuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use serde_json::Value;
use std::sync::Mutex;

#[derive(Default)]
struct NoSecrets;

impl RuntimeSecrets for NoSecrets {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _account: &str, _secret: &str) -> Result<(), String> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

/// Runs as an event is recorded, with the event's name.
type EmitHook = Box<dyn Fn(&str) + Send + Sync>;

#[derive(Default)]
struct RecordingEvents {
    values: Mutex<Vec<(Option<Uuid>, String, Value)>>,
    on_emit: Mutex<Option<EmitHook>>,
}

impl RecordingEvents {
    fn record(&self, session_id: Option<Uuid>, event: &str, payload: Value) {
        if let Some(hook) = self
            .on_emit
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
        {
            hook(event);
        }
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push((session_id, event.to_string(), payload));
    }

    /// Events named `event`, with the session each one was sent to.
    fn sent(&self, event: &str) -> Vec<(Option<Uuid>, Value)> {
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .filter(|(_, name, _)| name == event)
            .map(|(session_id, _, payload)| (*session_id, payload.clone()))
            .collect()
    }

    fn clear(&self) {
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
    }
}

impl RuntimeEvents for RecordingEvents {
    fn emit(&self, event: &str, payload: Value) -> Result<(), String> {
        self.record(None, event, payload);
        Ok(())
    }

    fn emit_to(&self, session_id: Uuid, event: &str, payload: Value) -> Result<(), String> {
        self.record(Some(session_id), event, payload);
        Ok(())
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    runtime: RuntimeContext,
    state: Arc<ApplicationState>,
    events: Arc<RecordingEvents>,
    connection_id: String,
}

impl Fixture {
    /// A saved SQLite connection with an open pool.
    async fn new() -> Self {
        crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new())
            .await;
        let temp = tempfile::tempdir().unwrap();
        let database = temp.path().join("health.db");
        std::fs::write(&database, b"").unwrap();
        let events = Arc::new(RecordingEvents::default());
        let runtime = RuntimeContext::new(
            Arc::new(FixedRuntimePaths::new(
                temp.path().to_path_buf(),
                temp.path().to_path_buf(),
            )),
            events.clone(),
            Arc::new(NoSecrets),
        );
        let state = Arc::new(ApplicationState::default());
        let saved = execute(
            &runtime,
            &state,
            ConnectionCommand::SaveConnection {
                name: "Health".to_string(),
                params: ConnectionParams {
                    driver: "sqlite".to_string(),
                    database: DatabaseSelection::Single(database.to_string_lossy().into_owned()),
                    ..ConnectionParams::default()
                },
                plugin_secret_changes: None,
                detect_json_in_text_columns: None,
                environment: None,
            },
        )
        .await
        .unwrap();
        let connection_id = saved["id"].as_str().unwrap().to_string();
        let fixture = Self {
            _temp: temp,
            runtime,
            state,
            events,
            connection_id,
        };
        fixture.open_pool().await;
        fixture
    }

    async fn open_pool(&self) {
        let (_, params) = crate::application::connections::resolve_saved_connection_params(
            &self.runtime,
            None,
            &self.connection_id,
        )
        .unwrap();
        crate::pool_manager::get_sqlite_pool_with_id(&params, Some(&self.connection_id))
            .await
            .unwrap();
    }

    /// The connection's current pool, opening one if there is none.
    async fn pool(&self) -> sqlx::Pool<sqlx::Sqlite> {
        let (_, params) = crate::application::connections::resolve_saved_connection_params(
            &self.runtime,
            None,
            &self.connection_id,
        )
        .unwrap();
        crate::pool_manager::get_sqlite_pool_with_id(&params, Some(&self.connection_id))
            .await
            .unwrap()
    }

    /// Register a tab session of `session` on the connection, as a query does.
    async fn open_tab(&self, session: Uuid, tab_id: &str) {
        let driver = crate::drivers::registry::get_driver("sqlite")
            .await
            .unwrap();
        // A session stays registered after its run only if the run reported an
        // open transaction, which is the tab session a failure has to release.
        let run = crate::application::query_sessions::register(
            Some(session),
            &self.connection_id,
            tab_id,
            driver,
        );
        crate::application::query_sessions::report(
            &self.runtime,
            Some(session),
            &self.connection_id,
            Some(tab_id),
            true,
        );
        drop(run);
    }

    fn has_tab(&self, session: Uuid, tab_id: &str) -> bool {
        crate::application::query_sessions::is_registered(
            Some(session),
            &self.connection_id,
            tab_id,
        )
    }

    async fn has_pool(&self) -> bool {
        let (_, params) = crate::application::connections::resolve_saved_connection_params(
            &self.runtime,
            None,
            &self.connection_id,
        )
        .unwrap();
        crate::pool_manager::has_pool(&params, Some(&self.connection_id)).await
    }

    async fn close_pool(&self) {
        crate::pool_manager::close_pools_for_connection_id("sqlite", &self.connection_id).await;
    }

    async fn open_in(&self, session_id: Uuid) -> u64 {
        register_active_connection(
            &self.runtime,
            Some(&self.state),
            Some(session_id),
            self.connection_id.clone(),
        )
        .await
        .expect("a browser session gets a hold generation")
    }

    fn held_by(&self, session_id: Uuid) -> bool {
        self.state
            .web_active_connections
            .lock()
            .unwrap()
            .get(&session_id)
            .is_some_and(|connections| connections.contains(&self.connection_id))
    }

    async fn registered(&self) -> bool {
        crate::health_check::active_connections()
            .await
            .contains(&self.connection_id)
    }

    async fn ticks(&self, tracker: &mut HealthTracker, count: u32) {
        for _ in 0..count {
            check_connections(
                &self.runtime,
                &self.state,
                tracker,
                vec![self.connection_id.clone()],
            )
            .await;
        }
    }

    async fn finish(self) {
        crate::health_check::unregister_connection(&self.connection_id).await;
        self.close_pool().await;
    }
}

fn tracker() -> HealthTracker {
    HealthTracker::new(Duration::from_secs(30))
}

#[tokio::test]
async fn a_healthy_web_connection_stays_open_and_sends_nothing() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    fixture.events.clear();

    let mut tracker = tracker();
    fixture.ticks(&mut tracker, FAILURE_THRESHOLD + 1).await;

    assert!(fixture.held_by(session));
    assert!(fixture.registered().await);
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());
    assert!(fixture.events.sent(CONNECTION_LIFECYCLE_EVENT).is_empty());
    fixture.finish().await;
}

#[tokio::test]
async fn a_failed_web_connection_is_dropped_and_only_its_sessions_are_told() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let (holder_a, holder_b, bystander) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let generations = std::collections::HashMap::from([
        (holder_a, fixture.open_in(holder_a).await),
        (holder_b, fixture.open_in(holder_b).await),
    ]);
    fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .entry(bystander)
        .or_default()
        .insert("another-connection".to_string());
    fixture.close_pool().await;
    fixture.events.clear();

    let mut tracker = tracker();
    fixture.ticks(&mut tracker, FAILURE_THRESHOLD - 1).await;
    assert!(
        fixture.held_by(holder_a),
        "one failed ping only makes it suspect"
    );
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());

    fixture.ticks(&mut tracker, 1).await;
    assert!(!fixture.held_by(holder_a));
    assert!(!fixture.held_by(holder_b));
    assert!(!fixture.registered().await);
    let mut told: Vec<Option<Uuid>> = fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .into_iter()
        .map(|(session, payload)| {
            assert_eq!(payload["connectionId"], fixture.connection_id.as_str());
            assert_eq!(payload["error"], "No active connection pool");
            assert_eq!(payload["generation"], generations[&session.unwrap()]);
            session
        })
        .collect();
    told.sort();
    let mut holders = vec![Some(holder_a), Some(holder_b)];
    holders.sort();
    assert_eq!(told, holders);
    let refreshed: Vec<Option<Uuid>> = fixture
        .events
        .sent("connections:active-changed")
        .into_iter()
        .map(|(session, payload)| {
            assert_eq!(payload, serde_json::json!([]));
            session
        })
        .collect();
    assert_eq!(refreshed.len(), 2);
    assert!(!refreshed.contains(&Some(bystander)));
    assert!(fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .contains_key(&bystander));
    fixture.finish().await;
}

#[tokio::test]
async fn a_database_dropped_outside_the_app_ends_the_web_session_without_a_health_failure() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let (holder_a, holder_b, bystander) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    fixture.open_in(holder_a).await;
    fixture.open_in(holder_b).await;
    fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .entry(bystander)
        .or_default()
        .insert("another-connection".to_string());
    let database = fixture._temp.path().join("health.db");
    std::fs::remove_file(&database).unwrap();
    fixture.events.clear();

    // Auto-reconnect on: a missing database must not be taken for a dead link
    // and reopened.
    crate::application::persistence::save_config(
        &fixture.runtime,
        crate::config::AppConfig {
            auto_reconnect: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    let mut tracker = tracker();
    fixture.ticks(&mut tracker, 1).await;

    assert_eq!(tracker.failures(&fixture.connection_id), 0);
    assert!(!fixture.held_by(holder_a));
    assert!(!fixture.held_by(holder_b));
    assert!(!fixture.registered().await);
    assert!(!fixture.has_pool().await);
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());
    assert!(fixture.events.sent(CONNECTION_LIFECYCLE_EVENT).is_empty());
    let mut told: Vec<Option<Uuid>> = fixture
        .events
        .sent("database-dropped")
        .into_iter()
        .map(|(session, payload)| {
            assert_eq!(payload["connectionId"], fixture.connection_id.as_str());
            assert_eq!(payload["database"], database.to_string_lossy().as_ref());
            session
        })
        .collect();
    told.sort();
    let mut holders = vec![Some(holder_a), Some(holder_b)];
    holders.sort();
    assert_eq!(told, holders);
    assert!(fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .contains_key(&bystander));
    let saved = crate::application::connections::load_connections(
        &fixture.runtime.paths.connections_file(),
    )
    .unwrap();
    assert!(
        saved.iter().any(|saved| saved.id == fixture.connection_id),
        "the saved connection is kept"
    );
    fixture.finish().await;
}

#[tokio::test]
async fn auto_reconnect_reopens_a_failed_web_connection() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    crate::application::persistence::save_config(
        &fixture.runtime,
        crate::config::AppConfig {
            auto_reconnect: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    fixture.close_pool().await;
    fixture.events.clear();

    let mut tracker = tracker();
    fixture.ticks(&mut tracker, FAILURE_THRESHOLD).await;

    assert!(fixture.held_by(session));
    assert!(fixture.registered().await);
    assert!(fixture.has_pool().await);
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());
    let id = fixture.connection_id.as_str();
    assert_eq!(
        fixture.events.sent(CONNECTION_LIFECYCLE_EVENT),
        vec![
            (
                Some(session),
                serde_json::json!({"connectionId": id, "state": "reconnecting"})
            ),
            (
                Some(session),
                serde_json::json!({"connectionId": id, "state": "reconnected", "releasedSessions": 0})
            ),
        ]
    );
    fixture.finish().await;
}

/// Logout and session expiry (`clear_session`) drop the session from
/// `web_active_connections` but leave the connection registered. With
/// auto-reconnect on, the loop used to reconnect it, find no owner, close the
/// pool again, and repeat every `FAILURE_THRESHOLD` ticks.
#[tokio::test]
async fn a_connection_no_session_holds_is_unregistered_not_reconnected() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    crate::application::persistence::save_config(
        &fixture.runtime,
        crate::config::AppConfig {
            auto_reconnect: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .remove(&session);
    fixture.close_pool().await;
    fixture.events.clear();

    let mut tracker = tracker();
    for cycle in 0..3 {
        fixture.ticks(&mut tracker, FAILURE_THRESHOLD).await;
        assert!(
            !fixture.registered().await,
            "still registered after cycle {cycle}"
        );
        assert!(!fixture.has_pool().await, "pool reopened in cycle {cycle}");
    }
    assert!(fixture.events.sent(CONNECTION_LIFECYCLE_EVENT).is_empty());
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());
    fixture.finish().await;
}

/// With auto-reconnect off, a connection no session holds is not pinged
/// either: it leaves the registry on the next tick.
#[tokio::test]
async fn a_healthy_connection_no_session_holds_leaves_the_registry() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .remove(&session);
    fixture.events.clear();

    let mut tracker = tracker();
    fixture.ticks(&mut tracker, 1).await;

    assert!(!fixture.registered().await);
    assert!(fixture.events.sent(CONNECTION_LIFECYCLE_EVENT).is_empty());
    fixture.finish().await;
}

/// A browser session can reopen an orphaned connection while a tick is
/// removing it. `register_active_connection` adds the session, then registers
/// the ID; if the tick's holder check ran before the session was added and
/// its removal ran after the ID was registered, the session would keep the
/// connection open with no health checks.
#[tokio::test]
async fn a_session_reopening_during_orphan_cleanup_keeps_its_health_checks() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let (old_session, new_session) = (Uuid::new_v4(), Uuid::new_v4());
    fixture.open_in(old_session).await;
    fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .remove(&old_session);

    // Hold the registry so the tick and the reopen overlap.
    let mut registry = crate::health_check::ACTIVE_CONNECTIONS.write().await;
    let mut tracker = tracker();
    let tick = check_connections(
        &fixture.runtime,
        &fixture.state,
        &mut tracker,
        vec![fixture.connection_id.clone()],
    );
    let reopen = async {
        tokio::task::yield_now().await;
        // What register_active_connection does: add the session, then register.
        fixture
            .state
            .web_active_connections
            .lock()
            .unwrap()
            .entry(new_session)
            .or_default()
            .insert(fixture.connection_id.clone());
        registry.insert(fixture.connection_id.clone());
        drop(registry);
    };
    tokio::join!(tick, reopen);

    assert!(fixture.held_by(new_session));
    assert!(
        fixture.registered().await,
        "the reopened connection must stay registered"
    );
    fixture.ticks(&mut tracker, 1).await;
    assert!(
        fixture.registered().await,
        "and be checked on the next tick"
    );
    fixture.finish().await;
}

/// The last holder can log out while a recovery is running, and a new browser
/// session can open the connection right after the recovery finds it orphaned.
/// Pools are closed by connection ID, so closing the pool the recovery opened
/// would also close the one the new session is using.
#[tokio::test]
async fn a_session_reopening_after_recovery_finds_no_holder_keeps_its_pool() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let (old_session, new_session) = (Uuid::new_v4(), Uuid::new_v4());
    fixture.open_in(old_session).await;
    fixture.close_pool().await;

    // Poll the recovery by hand so the new session can act between two of its
    // steps, as another request task would.
    {
        let recovery = recover_connection(
            &fixture.runtime,
            &fixture.state,
            &fixture.connection_id,
            PingMark::now(),
        );
        let mut recovery = std::pin::pin!(recovery);
        // The first poll picks the holder to resolve with; that session then logs out.
        let mut done = futures::poll!(recovery.as_mut()).is_ready();
        fixture
            .state
            .web_active_connections
            .lock()
            .unwrap()
            .remove(&old_session);
        let mut reopened = false;
        while !done {
            tokio::task::yield_now().await;
            done = futures::poll!(recovery.as_mut()).is_ready();
            // Once the recovery has found no holder and unregistered the ID, a new
            // session opens the connection before the recovery's next step runs.
            if !reopened && !fixture.registered().await {
                fixture.open_pool().await;
                fixture.open_in(new_session).await;
                reopened = true;
            }
        }
        assert!(reopened, "the recovery never found the connection orphaned");
    }

    assert!(fixture.held_by(new_session));
    assert!(fixture.registered().await);
    assert!(
        fixture.has_pool().await,
        "the new session's pool was closed by the old recovery"
    );
    let (_, params) = crate::application::connections::resolve_saved_connection_params(
        &fixture.runtime,
        Some(new_session),
        &fixture.connection_id,
    )
    .unwrap();
    assert_eq!(
        ping_resolved(&params, &fixture.connection_id).await,
        PingOutcome::Ok,
        "the new session cannot use its pool"
    );
    fixture.finish().await;
}

/// With auto-reconnect off, or after a failed reconnect, the failure handler
/// takes the connection from its holders and then closes its pools. Pools are
/// closed by connection ID, so a session that opened the connection after the
/// holders were taken would lose the pool it had just opened, and the next
/// ticks would drop it although the database was up.
#[tokio::test]
async fn a_session_opening_during_failure_cleanup_keeps_its_pool() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let (old_session, new_session) = (Uuid::new_v4(), Uuid::new_v4());
    fixture.open_in(old_session).await;

    // Poll the cleanup by hand so the new session can act between two of its
    // steps, as another request task would.
    {
        let cleanup = handle_connection_failure(
            &fixture.runtime,
            &fixture.state,
            &fixture.connection_id,
            PingMark::now(),
            "ping failed",
        );
        let mut cleanup = std::pin::pin!(cleanup);
        let mut done = false;
        let mut reopened = false;
        while !done {
            done = futures::poll!(cleanup.as_mut()).is_ready();
            // Once the old holder is gone, a new session opens the pool and
            // registers before the cleanup's next step runs.
            if !done && !reopened && !fixture.held_by(old_session) {
                fixture.open_pool().await;
                fixture.open_in(new_session).await;
                reopened = true;
            }
            tokio::task::yield_now().await;
        }
        assert!(
            reopened,
            "the cleanup finished before the new session opened"
        );
    }
    // Let a pool close the cleanup left running in the background finish.
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }

    assert!(!fixture.held_by(old_session));
    assert!(fixture.held_by(new_session));
    assert!(fixture.registered().await);
    assert!(
        fixture.has_pool().await,
        "the new session's pool was closed by the failure cleanup"
    );
    let (_, params) = crate::application::connections::resolve_saved_connection_params(
        &fixture.runtime,
        Some(new_session),
        &fixture.connection_id,
    )
    .unwrap();
    assert_eq!(
        ping_resolved(&params, &fixture.connection_id).await,
        PingOutcome::Ok,
        "the new session cannot use its pool"
    );

    // The new session stays active through the next ticks.
    fixture.events.clear();
    let mut tracker = tracker();
    fixture.ticks(&mut tracker, FAILURE_THRESHOLD).await;
    assert!(fixture.held_by(new_session));
    assert!(fixture.registered().await);
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());
    fixture.finish().await;
}

/// A session can open the connection after the cleanup retired the old pool
/// but before it takes the holders: here the cleanup waits for the health
/// check registry, which the test holds, while the new session opens a fresh
/// pool and records its hold. Taking every holder then would drop the new
/// session from the fresh pool. Only the sessions that held the failed
/// connection may be released.
#[tokio::test]
async fn a_session_opening_before_failure_cleanup_takes_holders_keeps_its_hold() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let (old_session, new_session) = (Uuid::new_v4(), Uuid::new_v4());
    fixture.open_in(old_session).await;

    {
        let registry = crate::health_check::ACTIVE_CONNECTIONS.write().await;
        let cleanup = handle_connection_failure(
            &fixture.runtime,
            &fixture.state,
            &fixture.connection_id,
            PingMark::now(),
            "ping failed",
        );
        let mut cleanup = std::pin::pin!(cleanup);
        // Run the cleanup until the old pool has left the registry. It then waits
        // for the health check registry.
        let mut polls = 0;
        while fixture.has_pool().await {
            assert!(futures::poll!(cleanup.as_mut()).is_pending());
            tokio::task::yield_now().await;
            polls += 1;
            assert!(polls < 1000, "the cleanup never retired the old pool");
        }
        assert!(futures::poll!(cleanup.as_mut()).is_pending());

        // The new session opens a fresh pool and records its hold. Registering the
        // connection waits for the registry too.
        fixture.open_pool().await;
        let open = fixture.open_in(new_session);
        let mut open = std::pin::pin!(open);
        assert!(futures::poll!(open.as_mut()).is_pending());
        assert!(fixture.held_by(new_session));

        drop(registry);
        futures::join!(cleanup, open);
    }
    // Let a pool close the cleanup left running in the background finish.
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }

    assert!(!fixture.held_by(old_session));
    assert!(
        fixture.held_by(new_session),
        "the failure cleanup released the session that opened the fresh pool"
    );
    assert!(fixture.registered().await);
    assert!(fixture.has_pool().await);
    let (_, params) = crate::application::connections::resolve_saved_connection_params(
        &fixture.runtime,
        Some(new_session),
        &fixture.connection_id,
    )
    .unwrap();
    assert_eq!(
        ping_resolved(&params, &fixture.connection_id).await,
        PingOutcome::Ok
    );
    // Only the old session is told the connection failed.
    let failed = fixture.events.sent(CONNECTION_HEALTH_FAILED_EVENT);
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0].0, Some(old_session));
    fixture.finish().await;
}

/// The session that held the failed connection can open it again while the
/// cleanup waits for the health check registry. Its new hold belongs to the
/// fresh pool: the session must keep it, keep its tab sessions, and not be told
/// the connection failed.
#[tokio::test]
async fn the_session_that_held_a_failed_connection_reopening_it_keeps_its_new_hold() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;

    {
        let registry = crate::health_check::ACTIVE_CONNECTIONS.write().await;
        let cleanup = handle_connection_failure(
            &fixture.runtime,
            &fixture.state,
            &fixture.connection_id,
            PingMark::now(),
            "ping failed",
        );
        let mut cleanup = std::pin::pin!(cleanup);
        // Run the cleanup until the old pool has left the registry. It then waits
        // for the health check registry.
        let mut polls = 0;
        while fixture.has_pool().await {
            assert!(futures::poll!(cleanup.as_mut()).is_pending());
            tokio::task::yield_now().await;
            polls += 1;
            assert!(polls < 1000, "the cleanup never retired the old pool");
        }
        assert!(futures::poll!(cleanup.as_mut()).is_pending());

        // The new session opens a fresh pool and records its hold. Registering the
        // connection waits for the registry too.
        fixture.open_pool().await;
        let open = fixture.open_in(session);
        let mut open = std::pin::pin!(open);
        assert!(futures::poll!(open.as_mut()).is_pending());
        assert!(fixture.held_by(session));

        drop(registry);
        futures::join!(cleanup, open);
    }
    // Let a pool close the cleanup left running in the background finish.
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }

    assert!(
        fixture.held_by(session),
        "the failure cleanup released the session that opened the fresh pool"
    );
    assert!(fixture.registered().await);
    assert!(fixture.has_pool().await);
    let (_, params) = crate::application::connections::resolve_saved_connection_params(
        &fixture.runtime,
        Some(session),
        &fixture.connection_id,
    )
    .unwrap();
    assert_eq!(
        ping_resolved(&params, &fixture.connection_id).await,
        PingOutcome::Ok
    );
    // The failure reached nobody: the only holder is the new hold.
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());
    fixture.finish().await;
}

/// The session that held the failed connection opens it again while the
/// cleanup waits for the failed pool to close (a connection is still checked
/// out of it). The cleanup must not send that session a stale failure: its
/// hold now is on the fresh pool.
#[tokio::test]
async fn a_session_reopening_while_the_failed_pool_closes_gets_no_stale_failure() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    let old_pool = fixture.pool().await;
    let checkout = old_pool.acquire().await.unwrap();

    {
        let cleanup = handle_connection_failure(
            &fixture.runtime,
            &fixture.state,
            &fixture.connection_id,
            PingMark::now(),
            "ping failed",
        );
        let mut cleanup = std::pin::pin!(cleanup);
        // Run the cleanup until it is closing the old pool, which waits for the
        // checked-out connection.
        let mut polls = 0;
        while !old_pool.is_closed() {
            assert!(futures::poll!(cleanup.as_mut()).is_pending());
            tokio::task::yield_now().await;
            polls += 1;
            assert!(
                polls < 1000,
                "the cleanup never started closing the old pool"
            );
        }
        assert!(futures::poll!(cleanup.as_mut()).is_pending());

        // The same session opens a fresh pool and registers again.
        fixture.open_pool().await;
        fixture.open_in(session).await;
        assert!(fixture.held_by(session));

        // The old checkout is returned and the cleanup finishes.
        drop(checkout);
        cleanup.await;
    }

    assert!(
        fixture.held_by(session),
        "the failure cleanup released the reopened hold"
    );
    assert!(fixture.registered().await);
    assert!(fixture.has_pool().await);
    let (_, params) = crate::application::connections::resolve_saved_connection_params(
        &fixture.runtime,
        Some(session),
        &fixture.connection_id,
    )
    .unwrap();
    assert_eq!(
        ping_resolved(&params, &fixture.connection_id).await,
        PingOutcome::Ok
    );
    assert!(
        fixture
            .events
            .sent(CONNECTION_HEALTH_FAILED_EVENT)
            .is_empty(),
        "the reopened session received a stale connection-health-failed"
    );
    fixture.finish().await;
}

/// A session records a new hold under the generations lock
/// (`register_active_connection`). The failure is checked against the latest
/// hold and queued under that lock too, so a reopen on another worker cannot
/// register between the check and the enqueue and then get the old failure.
#[tokio::test]
async fn a_failure_is_queued_while_no_session_can_record_a_new_hold() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    let reopen_could_register = Arc::new(Mutex::new(Vec::new()));
    {
        let state = fixture.state.clone();
        let seen = reopen_could_register.clone();
        *fixture.events.on_emit.lock().unwrap() = Some(Box::new(move |event| {
            if event == CONNECTION_HEALTH_FAILED_EVENT {
                let free = state.web_hold_generations.try_lock().is_ok();
                seen.lock().unwrap().push(free);
            }
        }));
    }

    handle_connection_failure(
        &fixture.runtime,
        &fixture.state,
        &fixture.connection_id,
        PingMark::now(),
        "ping failed",
    )
    .await;

    *fixture.events.on_emit.lock().unwrap() = None;
    assert_eq!(
        *reopen_could_register.lock().unwrap(),
        vec![false],
        "the failure was queued while a reopen could record a new hold"
    );
    fixture.finish().await;
}

/// The failed connection's tab sessions are taken with its pools. A session
/// that reopens the connection before the cleanup releases them still loses
/// the tab session it had on the failed pool, and keeps the one it opens on
/// the fresh pool.
#[tokio::test]
async fn the_failure_cleanup_releases_tab_sessions_of_the_failed_pool_only() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    fixture.open_tab(session, "tab-old").await;

    {
        let registry = crate::health_check::ACTIVE_CONNECTIONS.write().await;
        let cleanup = handle_connection_failure(
            &fixture.runtime,
            &fixture.state,
            &fixture.connection_id,
            PingMark::now(),
            "ping failed",
        );
        let mut cleanup = std::pin::pin!(cleanup);
        // Run the cleanup until the old pool has left the registry. It then waits
        // for the health check registry.
        let mut polls = 0;
        while fixture.has_pool().await {
            assert!(futures::poll!(cleanup.as_mut()).is_pending());
            tokio::task::yield_now().await;
            polls += 1;
            assert!(polls < 1000, "the cleanup never retired the old pool");
        }
        assert!(futures::poll!(cleanup.as_mut()).is_pending());

        fixture.open_pool().await;
        let open = fixture.open_in(session);
        let mut open = std::pin::pin!(open);
        assert!(futures::poll!(open.as_mut()).is_pending());
        fixture.open_tab(session, "tab-new").await;

        drop(registry);
        futures::join!(cleanup, open);
    }
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }

    assert!(
        !fixture.has_tab(session, "tab-old"),
        "the tab session of the failed pool was not released"
    );
    assert!(
        fixture.has_tab(session, "tab-new"),
        "the tab session opened on the fresh pool was released"
    );
    assert!(fixture.held_by(session));
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());
    crate::application::query_sessions::release_connection(
        &fixture.runtime,
        Some(session),
        &fixture.connection_id,
    )
    .await;
    fixture.finish().await;
}

/// Fail a ping of the connection's pool and return the mark the tick takes
/// before its pings. The pool is closed first, so the ping fails.
async fn fail_ping(fixture: &Fixture) -> PingMark {
    fixture.close_pool().await;
    let pinged = PingMark::now();
    let (_, params) = crate::application::connections::resolve_saved_connection_params(
        &fixture.runtime,
        None,
        &fixture.connection_id,
    )
    .unwrap();
    assert_ne!(
        ping_resolved(&params, &fixture.connection_id).await,
        PingOutcome::Ok
    );
    pinged
}

/// Reopen the connection in `session` with a fresh pool and a tab session on
/// it, as a browser does after its pool failed.
async fn reopen_with_tab(fixture: &Fixture, session: Uuid, tab_id: &str) {
    fixture.open_pool().await;
    fixture.open_in(session).await;
    fixture.open_tab(session, tab_id).await;
    fixture.events.clear();
}

/// Assert that `session` still holds the connection on a pool that answers,
/// with its tab session, and was not told the connection failed.
async fn assert_reopen_kept(fixture: &Fixture, session: Uuid, tab_id: &str) {
    assert!(
        fixture.held_by(session),
        "the failure released the hold of the reopened connection"
    );
    assert!(fixture.registered().await);
    assert!(
        fixture.has_pool().await,
        "the failure closed the pool that replaced the failed one"
    );
    assert!(
        fixture.has_tab(session, tab_id),
        "the failure released a tab session of the new pool"
    );
    let (_, params) = crate::application::connections::resolve_saved_connection_params(
        &fixture.runtime,
        Some(session),
        &fixture.connection_id,
    )
    .unwrap();
    assert_eq!(
        ping_resolved(&params, &fixture.connection_id).await,
        PingOutcome::Ok
    );
    assert!(fixture
        .events
        .sent(CONNECTION_HEALTH_FAILED_EVENT)
        .is_empty());
}

/// A tick waits for all its pings (`join_all`) before it acts on a failure, so
/// the session can open the connection again after its ping failed and before
/// the cleanup starts. The failure belongs to the pool that was pinged: the
/// cleanup must leave the new pool, the new hold and its tab sessions alone.
#[tokio::test]
async fn a_session_reopening_after_its_ping_failed_keeps_its_new_pool() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    let pinged = fail_ping(&fixture).await;
    reopen_with_tab(&fixture, session, "tab-new").await;

    handle_connection_failure(
        &fixture.runtime,
        &fixture.state,
        &fixture.connection_id,
        pinged,
        "No active connection pool",
    )
    .await;

    assert_reopen_kept(&fixture, session, "tab-new").await;
    assert!(fixture.events.sent("connections:active-changed").is_empty());
    crate::application::query_sessions::release_connection(
        &fixture.runtime,
        Some(session),
        &fixture.connection_id,
    )
    .await;
    fixture.finish().await;
}

/// The same ordering with auto-reconnect on: the recovery must not close the
/// new pool and release its tab sessions to reconnect a pool that is already
/// gone. The sessions told it is reconnecting are told it is back.
#[tokio::test]
async fn a_session_reopening_after_its_ping_failed_is_not_reconnected() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    let pinged = fail_ping(&fixture).await;
    reopen_with_tab(&fixture, session, "tab-new").await;

    recover_connection(
        &fixture.runtime,
        &fixture.state,
        &fixture.connection_id,
        pinged,
    )
    .await;

    assert_reopen_kept(&fixture, session, "tab-new").await;
    let id = fixture.connection_id.as_str();
    assert_eq!(
        fixture.events.sent(CONNECTION_LIFECYCLE_EVENT),
        vec![
            (
                Some(session),
                serde_json::json!({"connectionId": id, "state": "reconnecting"})
            ),
            (
                Some(session),
                serde_json::json!({"connectionId": id, "state": "reconnected", "releasedSessions": 0})
            ),
        ]
    );
    crate::application::query_sessions::release_connection(
        &fixture.runtime,
        Some(session),
        &fixture.connection_id,
    )
    .await;
    fixture.finish().await;
}

/// The last holder can log out between the tick's holder check and the
/// resolve. Resolving then would send an SSH prompt to every session.
#[tokio::test]
async fn a_connection_whose_last_holder_left_is_not_resolved() {
    let _registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let fixture = Fixture::new().await;
    let session = Uuid::new_v4();
    fixture.open_in(session).await;
    take_holds(&fixture.state, &fixture.connection_id);

    let resolved =
        resolve_off_thread(&fixture.runtime, &fixture.state, &fixture.connection_id).await;

    assert_eq!(resolved.err().as_deref(), Some(NO_HOLDER));
    fixture.finish().await;
}

#[test]
fn a_disabled_or_unset_interval_reads_from_the_config() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().to_path_buf(),
        )),
        Arc::new(RecordingEvents::default()),
        Arc::new(NoSecrets),
    );
    assert_eq!(
        ping_interval_secs(&runtime),
        u64::from(DEFAULT_PING_INTERVAL)
    );
    crate::application::persistence::save_config(
        &runtime,
        crate::config::AppConfig {
            ping_interval: Some(0),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(ping_interval_secs(&runtime), 0);
}
