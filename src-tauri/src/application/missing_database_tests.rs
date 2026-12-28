use super::*;
use crate::models::{ConnectionParams, ConnectionsFile, DatabaseSelection, SavedConnection};
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use std::path::Path;
use std::sync::{Arc as StdArc, Mutex as StdMutex};
use tokio::sync::Barrier;

struct NoSecrets;

impl RuntimeSecrets for NoSecrets {
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

fn selection_of(names: &[&str]) -> DatabaseSelection {
    match names {
        [one] => DatabaseSelection::Single((*one).to_string()),
        many => DatabaseSelection::Multiple(many.iter().map(|name| (*name).to_string()).collect()),
    }
}

#[test]
fn one_of_several_databases_is_pruned() {
    let selection = selection_of(&["app", "analytics"]);
    assert_eq!(
        missing_database_action(&selection, "analytics"),
        MissingDatabaseAction::Prune {
            remaining: vec!["app".into()],
        }
    );
}

#[test]
fn the_only_database_tears_the_session_down() {
    let selection = selection_of(&["app"]);
    assert_eq!(
        missing_database_action(&selection, "app"),
        MissingDatabaseAction::TearDownSession
    );
}

#[test]
fn a_name_outside_the_selection_is_left_alone() {
    let selection = selection_of(&["app", "analytics"]);
    assert_eq!(
        missing_database_action(&selection, "typo"),
        MissingDatabaseAction::Ignore
    );
    assert_eq!(
        missing_database_action(&DatabaseSelection::Single(String::new()), "app"),
        MissingDatabaseAction::Ignore
    );
}

fn runtime_in(dir: &Path) -> RuntimeContext {
    RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(dir.to_path_buf(), dir.to_path_buf())),
        Arc::new(NoopRuntimeEvents),
        Arc::new(NoSecrets),
    )
}

fn save(runtime: &RuntimeContext, database: DatabaseSelection) {
    save_as(runtime, "conn", database);
}

fn save_as(runtime: &RuntimeContext, id: &str, database: DatabaseSelection) {
    let saved = SavedConnection {
        id: id.into(),
        name: "Conn".into(),
        params: ConnectionParams {
            driver: "mysql".into(),
            database,
            ..Default::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
        managed_by: None,
    };
    crate::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections: vec![saved],
            ..Default::default()
        },
    )
    .unwrap();
}

fn stored_database(runtime: &RuntimeContext) -> DatabaseSelection {
    stored_database_of(runtime, "conn")
}

fn stored_database_of(runtime: &RuntimeContext, id: &str) -> DatabaseSelection {
    crate::persistence::load_connections(&runtime.paths.connections_file())
        .unwrap()
        .into_iter()
        .find(|connection| connection.id == id)
        .unwrap()
        .params
        .database
}

fn session_database(runtime: &RuntimeContext, id: &str) -> DatabaseSelection {
    let mut database = stored_database_of(runtime, id);
    apply_live_selection(runtime, id, &mut database);
    database
}

static SNAPSHOT_BARRIER: StdMutex<Option<(String, StdArc<Barrier>)>> = StdMutex::new(None);

pub(super) async fn wait_for_concurrent_snapshots(connection_id: &str) {
    let barrier = {
        let guard = SNAPSHOT_BARRIER
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        guard
            .as_ref()
            .filter(|(id, _)| id == connection_id)
            .map(|(_, barrier)| StdArc::clone(barrier))
    };
    if let Some(barrier) = barrier {
        barrier.wait().await;
    }
}

fn arm_snapshot_barrier(connection_id: &str, parties: usize) {
    *SNAPSHOT_BARRIER
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some((
        connection_id.to_string(),
        StdArc::new(Barrier::new(parties)),
    ));
}

fn clear_snapshot_barrier() {
    *SNAPSHOT_BARRIER
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = None;
}

struct ClearSnapshotBarrier;

impl Drop for ClearSnapshotBarrier {
    fn drop(&mut self) {
        clear_snapshot_barrier();
    }
}

#[tokio::test]
async fn tearing_down_a_single_database_session_keeps_the_saved_connection() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app"]));
    let state = Arc::new(ApplicationState::default());

    note_missing_database(&runtime, &state, None, "conn", "app").await;

    assert_eq!(stored_database(&runtime), selection_of(&["app"]));
}

#[tokio::test]
async fn pruning_persists_the_databases_that_remain() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app", "analytics"]));
    let state = Arc::new(ApplicationState::default());

    note_missing_database(&runtime, &state, None, "conn", "analytics").await;

    assert_eq!(stored_database(&runtime), selection_of(&["app"]));
}

#[tokio::test]
async fn a_typo_does_not_change_the_saved_selection() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app", "analytics"]));
    let state = Arc::new(ApplicationState::default());

    note_driver_failure(
        &runtime,
        &state,
        None,
        "conn",
        Some("app"),
        "1049 (42000): Unknown database 'typo'",
    )
    .await;

    assert_eq!(
        stored_database(&runtime),
        selection_of(&["app", "analytics"])
    );
}

#[tokio::test]
async fn concurrent_prunes_remove_each_dropped_database_from_the_stored_selection() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    let connection_id = "concurrent-prune";
    save_as(
        &runtime,
        connection_id,
        selection_of(&["app", "analytics", "orders"]),
    );
    let state = Arc::new(ApplicationState::default());
    arm_snapshot_barrier(connection_id, 2);
    let _clear = ClearSnapshotBarrier;

    let drop_app = note_missing_database(&runtime, &state, None, connection_id, "app");
    let drop_analytics = note_missing_database(&runtime, &state, None, connection_id, "analytics");
    tokio::join!(drop_app, drop_analytics);

    assert_eq!(
        stored_database_of(&runtime, connection_id),
        selection_of(&["orders"])
    );
    assert_eq!(
        session_database(&runtime, connection_id),
        selection_of(&["orders"])
    );
}

#[tokio::test]
async fn a_failed_prune_keeps_the_reduced_selection_for_the_live_session() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app", "analytics"]));
    let state = Arc::new(ApplicationState::default());
    crate::application::connections::connections_file_read_hooks::fail_next_write(
        &runtime.paths.connections_file(),
    );

    note_missing_database(&runtime, &state, None, "conn", "analytics").await;

    assert_eq!(
        stored_database(&runtime),
        selection_of(&["app", "analytics"])
    );
    assert_eq!(session_database(&runtime, "conn"), selection_of(&["app"]));

    crate::application::connections::set_selected_databases(
        &runtime,
        &state,
        "conn",
        vec!["reports".into()],
    )
    .await
    .unwrap();
    assert_eq!(stored_database(&runtime), selection_of(&["reports"]));
    assert_eq!(
        session_database(&runtime, "conn"),
        selection_of(&["reports"])
    );
}

#[tokio::test]
async fn a_later_drop_does_not_restore_a_database_whose_prune_failed_to_persist() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app", "analytics", "orders"]));
    let state = Arc::new(ApplicationState::default());
    crate::application::connections::connections_file_read_hooks::fail_next_write(
        &runtime.paths.connections_file(),
    );

    note_missing_database(&runtime, &state, None, "conn", "app").await;

    assert_eq!(
        stored_database(&runtime),
        selection_of(&["app", "analytics", "orders"])
    );
    assert_eq!(
        session_database(&runtime, "conn"),
        selection_of(&["analytics", "orders"])
    );

    note_missing_database(&runtime, &state, None, "conn", "analytics").await;

    assert_eq!(
        session_database(&runtime, "conn"),
        selection_of(&["orders"])
    );
    assert_eq!(stored_database(&runtime), selection_of(&["orders"]));
}

#[tokio::test]
async fn disconnect_drops_the_live_selection_and_uses_the_saved_connection() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app", "analytics"]));
    let state = Arc::new(ApplicationState::default());
    crate::application::connections::connections_file_read_hooks::fail_next_write(
        &runtime.paths.connections_file(),
    );

    note_missing_database(&runtime, &state, None, "conn", "app").await;
    assert_eq!(
        session_database(&runtime, "conn"),
        selection_of(&["analytics"])
    );

    disconnect_connection(&runtime, Some(state.as_ref()), None, "conn")
        .await
        .unwrap();

    assert_eq!(
        stored_database(&runtime),
        selection_of(&["app", "analytics"])
    );
    assert_eq!(
        session_database(&runtime, "conn"),
        selection_of(&["app", "analytics"])
    );
}

fn save_sqlite(runtime: &RuntimeContext, database: &str) {
    let saved = SavedConnection {
        id: "conn".into(),
        name: "Conn".into(),
        params: ConnectionParams {
            driver: "sqlite".into(),
            database: DatabaseSelection::Single(database.to_string()),
            ..Default::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
        managed_by: None,
    };
    crate::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections: vec![saved],
            ..Default::default()
        },
    )
    .unwrap();
}

#[test]
fn sqlite_unable_to_open_is_a_missing_database_only_when_the_session_file_is_gone() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    let orders = temp.path().join("orders.db");
    std::fs::File::create(&orders).unwrap();
    let orders = orders.to_string_lossy().into_owned();
    save_sqlite(&runtime, &orders);

    let attach =
        "error returned from database: (code: 14) unable to open database: /nonexistent_dir/x.db";
    let vacuum = "error returned from database: (code: 14) unable to open database: /nonexistent_dir/backup.db";
    assert_eq!(
        named_database_blocking(&runtime, "conn", None, attach),
        None
    );
    assert_eq!(
        named_database_blocking(&runtime, "conn", None, vacuum),
        None
    );

    std::fs::remove_file(&orders).unwrap();
    let gone = "error returned from database: (code: 14) unable to open database file";
    assert_eq!(
        named_database_blocking(&runtime, "conn", None, gone),
        Some(orders)
    );
}

#[tokio::test]
async fn live_selections_are_partitioned_per_tenant_and_cleaned_independently() {
    use crate::application::access_control::scope_tenant_cache;

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    let conn_id = "shared-live-conn";

    scope_tenant_cache(Some("tenant-a".into()), async {
        remember_live_selection(
            &runtime,
            conn_id,
            DatabaseSelection::Single("db_only_for_a".into()),
        );
    })
    .await;

    // Tenant B and instance scope must not see Tenant A's live selection.
    let mut b_sel = DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()]);
    scope_tenant_cache(Some("tenant-b".into()), async {
        apply_live_selection(&runtime, conn_id, &mut b_sel);
    })
    .await;
    assert_eq!(
        b_sel,
        DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()])
    );

    let mut inst_sel = DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()]);
    apply_live_selection(&runtime, conn_id, &mut inst_sel);
    assert_eq!(
        inst_sel,
        DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()])
    );

    // Tenant A sees its own selection until cleared for tenant-a.
    let mut a_sel = DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()]);
    scope_tenant_cache(Some("tenant-a".into()), async {
        apply_live_selection(&runtime, conn_id, &mut a_sel);
    })
    .await;
    assert_eq!(a_sel, DatabaseSelection::Single("db_only_for_a".into()));

    clear_live_selection_for_tenant(&runtime, "tenant-a", conn_id);
    let mut a_after = DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()]);
    scope_tenant_cache(Some("tenant-a".into()), async {
        apply_live_selection(&runtime, conn_id, &mut a_after);
    })
    .await;
    assert_eq!(
        a_after,
        DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()])
    );
}

#[tokio::test]
async fn unnamed_missing_database_error_uses_tenant_live_selection() {
    use crate::application::access_control::scope_tenant_cache;

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    let conn_id = "tenant-unnamed-1046";
    save_as(
        &runtime,
        conn_id,
        DatabaseSelection::Multiple(vec!["app".into(), "analytics".into()]),
    );

    scope_tenant_cache(Some("tenant-a".into()), async {
        remember_live_selection(
            &runtime,
            conn_id,
            DatabaseSelection::Single("analytics".into()),
        );
        // 1046 has no database name in the error text; in tenant mode it must
        // resolve to the tenant's live primary ("analytics"), not saved "app".
        let resolved = named_database(
            &runtime,
            conn_id,
            None,
            "error returned from database: 1046 (3D000): No database selected",
        )
        .await;
        assert_eq!(resolved, Some("analytics".to_string()));
        clear_live_selection_for_tenant(&runtime, "tenant-a", conn_id);
    })
    .await;
}

#[tokio::test]
async fn tenant_prune_reopen_never_opens_pool_for_unauthorized_database() {
    use crate::application::access_control::{
        scope_tenant_request, AccessGrant, AccessGrantStore, AuthenticatedPrincipal,
    };
    use crate::pool_manager::{
        close_pools_for_connection_id, get_sqlite_pool_with_id, has_pool,
        sqlite_pool_count_for_tenant_test,
    };
    use tempfile::NamedTempFile;

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    let state = std::sync::Arc::new(crate::runtime::state::ApplicationState::default());

    let app_file = NamedTempFile::new().unwrap();
    let secret_file = NamedTempFile::new().unwrap();
    let app_path = app_file.path().to_str().unwrap().to_string();
    let secret_path = secret_file.path().to_str().unwrap().to_string();
    let conn_id = format!("tenant-reopen-auth-{}", ulid::Ulid::new());

    let sqlite_saved = SavedConnection {
        id: conn_id.clone(),
        name: "Conn".into(),
        params: ConnectionParams {
            driver: "sqlite".into(),
            database: DatabaseSelection::Multiple(vec![app_path.clone(), secret_path.clone()]),
            ..Default::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
        managed_by: None,
    };
    crate::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections: vec![sqlite_saved],
            ..Default::default()
        },
    )
    .unwrap();

    let grants = std::sync::Arc::new(AccessGrantStore::empty());
    let grant = AccessGrant {
        tenant_id: "tenant-a".into(),
        subject_type: crate::application::access_control::GrantSubjectType::User,
        subject_id: "alice".into(),
        connection_id: conn_id.clone(),
        allowed_databases: Some(vec![app_path.clone()]),
    };
    grants.commit_upsert(temp.path(), grant).unwrap();
    let alice = AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();

    let mut app_params = ConnectionParams {
        driver: "sqlite".into(),
        database: DatabaseSelection::Multiple(vec![app_path.clone(), secret_path.clone()]),
        connection_id: Some(conn_id.clone()),
        ..Default::default()
    };
    app_params.connection_id = Some(conn_id.clone());

    let secret_params = ConnectionParams {
        driver: "sqlite".into(),
        database: DatabaseSelection::Single(secret_path.clone()),
        connection_id: Some(conn_id.clone()),
        ..Default::default()
    };

    scope_tenant_request(alice, Some(grants), async {
        // Open a pool for the authorized primary (`app_path`) so `had_pool` is true.
        get_sqlite_pool_with_id(&app_params, Some(&conn_id))
            .await
            .unwrap();
        assert!(has_pool(&app_params, Some(&conn_id)).await);

        // Prune `app_path`, leaving `secret_path` as the tenant's live selection.
        note_missing_database(&runtime, &state, None, &conn_id, &app_path).await;

        // Give any spawned recovery task plenty of time to run.
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;

        assert!(
            !has_pool(&secret_params, Some(&conn_id)).await,
            "spawned pool recovery must not open a pool for unauthorized secret database"
        );
        assert_eq!(
            sqlite_pool_count_for_tenant_test("tenant-a", &conn_id).await,
            0
        );
        clear_live_selection_for_tenant(&runtime, "tenant-a", &conn_id);
    })
    .await;

    close_pools_for_connection_id("sqlite", &conn_id).await;
}
