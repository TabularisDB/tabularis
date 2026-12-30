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

pub(super) struct RecoveryCompletionGuard(Option<tokio::sync::oneshot::Sender<()>>);

impl Drop for RecoveryCompletionGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.0.take() {
            let _ = tx.send(());
        }
    }
}

static RECOVERY_COMPLETION_SENDERS: StdMutex<
    Option<std::collections::HashMap<String, tokio::sync::oneshot::Sender<()>>>,
> = StdMutex::new(None);

fn arm_recovery_completion(connection_id: &str) -> tokio::sync::oneshot::Receiver<()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut guard = RECOVERY_COMPLETION_SENDERS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    guard
        .get_or_insert_with(std::collections::HashMap::new)
        .insert(connection_id.to_string(), tx);
    rx
}

pub(super) fn take_recovery_completion_guard(
    connection_id: &str,
) -> Option<RecoveryCompletionGuard> {
    let mut guard = RECOVERY_COMPLETION_SENDERS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    guard
        .as_mut()
        .and_then(|map| map.remove(connection_id))
        .map(|tx| RecoveryCompletionGuard(Some(tx)))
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
    let tenant_a = format!("tenant-part-a-{}", ulid::Ulid::new());
    let tenant_b = format!("tenant-part-b-{}", ulid::Ulid::new());

    scope_tenant_cache(Some(tenant_a.clone()), async {
        remember_live_selection(
            &runtime,
            conn_id,
            DatabaseSelection::Single("db_only_for_a".into()),
        );
    })
    .await;

    // Tenant B and instance scope must not see Tenant A's live selection.
    let mut b_sel = DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()]);
    scope_tenant_cache(Some(tenant_b.clone()), async {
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

    // Tenant A sees its own selection until cleared for tenant_a.
    let mut a_sel = DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()]);
    scope_tenant_cache(Some(tenant_a.clone()), async {
        apply_live_selection(&runtime, conn_id, &mut a_sel);
    })
    .await;
    assert_eq!(a_sel, DatabaseSelection::Single("db_only_for_a".into()));

    clear_live_selection_for_tenant(&runtime, &tenant_a, conn_id);
    let mut a_after = DatabaseSelection::Multiple(vec!["db1".into(), "db2".into()]);
    scope_tenant_cache(Some(tenant_a.clone()), async {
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

    let tenant_id = format!("tenant-unnamed-{}", ulid::Ulid::new());
    scope_tenant_cache(Some(tenant_id.clone()), async {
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
        clear_live_selection_for_tenant(&runtime, &tenant_id, conn_id);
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

    let tenant_id = format!("tenant-reopen-auth-{}", ulid::Ulid::new());
    let grants = std::sync::Arc::new(AccessGrantStore::empty());
    let grant = AccessGrant {
        tenant_id: tenant_id.clone(),
        subject_type: crate::application::access_control::GrantSubjectType::User,
        subject_id: "alice".into(),
        connection_id: conn_id.clone(),
        allowed_databases: Some(vec![app_path.clone()]),
    };
    grants.commit_upsert(temp.path(), grant).unwrap();
    let alice = AuthenticatedPrincipal::new(&tenant_id, "alice").unwrap();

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

        let session_id = Uuid::new_v4();
        let recovery_done = arm_recovery_completion(&conn_id);

        // Prune `app_path`, leaving `secret_path` as the tenant's live selection.
        note_missing_database(&runtime, &state, Some(session_id), &conn_id, &app_path).await;

        // Deterministically wait for the spawned recovery task to finish.
        tokio::time::timeout(std::time::Duration::from_secs(5), recovery_done)
            .await
            .expect("spawned recovery task must finish within timeout")
            .expect("recovery completion signal dropped unexpectedly");

        assert!(
            !has_pool(&secret_params, Some(&conn_id)).await,
            "spawned pool recovery must not open a pool for unauthorized secret database"
        );
        assert_eq!(
            sqlite_pool_count_for_tenant_test(&tenant_id, &conn_id).await,
            0
        );
        clear_live_selection_for_tenant(&runtime, &tenant_id, &conn_id);
    })
    .await;

    close_pools_for_connection_id("sqlite", &conn_id).await;
}

#[tokio::test]
async fn tenant_recovery_cancelled_across_revocation_and_session_rotation_cannot_repopulate_pool() {
    use crate::application::access_control::{
        scope_tenant_request, AccessGrant, AccessGrantKey, AccessGrantStore,
        AuthenticatedPrincipal, GrantSubjectType,
    };
    use crate::pool_manager::{
        close_pools_for_connection_id, detach_all_pools_for_tenant_connection,
        get_sqlite_pool_with_id, has_pool, install_sqlite_publish_hook,
        sqlite_pool_count_for_tenant_test,
    };
    use tempfile::NamedTempFile;

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    let state = std::sync::Arc::new(crate::runtime::state::ApplicationState::default());

    let db1_file = NamedTempFile::new().unwrap();
    let db2_file = NamedTempFile::new().unwrap();
    let db1_path = db1_file.path().to_str().unwrap().to_string();
    let db2_path = db2_file.path().to_str().unwrap().to_string();

    // Case 1: Grant revocation + pool teardown while recovery handshake is paused
    // right before publishing the replacement pool.
    let conn_revoke = format!("tenant-reopen-revoke-{}", ulid::Ulid::new());
    let conn_rotate = format!("tenant-reopen-rotate-{}", ulid::Ulid::new());
    let conn_invalidated = format!("tenant-reopen-invalidated-{}", ulid::Ulid::new());

    let make_saved = |id: &str| SavedConnection {
        id: id.to_string(),
        name: "Conn".into(),
        params: ConnectionParams {
            driver: "sqlite".into(),
            database: DatabaseSelection::Multiple(vec![db1_path.clone(), db2_path.clone()]),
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
            connections: vec![
                make_saved(&conn_revoke),
                make_saved(&conn_rotate),
                make_saved(&conn_invalidated),
            ],
            ..Default::default()
        },
    )
    .unwrap();

    let tenant_id = format!("tenant-reopen-cancel-{}", ulid::Ulid::new());
    let grants = std::sync::Arc::new(AccessGrantStore::empty());
    for cid in [&conn_revoke, &conn_rotate, &conn_invalidated] {
        grants
            .commit_upsert(
                temp.path(),
                AccessGrant {
                    tenant_id: tenant_id.clone(),
                    subject_type: GrantSubjectType::User,
                    subject_id: "alice".into(),
                    connection_id: cid.clone(),
                    allowed_databases: Some(vec![db1_path.clone(), db2_path.clone()]),
                },
            )
            .unwrap();
    }
    let alice = AuthenticatedPrincipal::new(&tenant_id, "alice").unwrap();

    let make_params = |cid: &str, db: DatabaseSelection| ConnectionParams {
        driver: "sqlite".into(),
        database: db,
        connection_id: Some(cid.to_string()),
        ..Default::default()
    };

    // --- Subcase 1: Revocation + teardown during recovery handshake ---
    {
        let db1_params = make_params(
            &conn_revoke,
            DatabaseSelection::Multiple(vec![db1_path.clone(), db2_path.clone()]),
        );
        let db2_params = make_params(&conn_revoke, DatabaseSelection::Single(db2_path.clone()));
        let session_id = Uuid::new_v4();

        scope_tenant_request(alice.clone(), Some(grants.clone()), async {
            get_sqlite_pool_with_id(&db1_params, Some(&conn_revoke))
                .await
                .unwrap();
            let publish_hook = install_sqlite_publish_hook(&conn_revoke);
            let recovery_done = arm_recovery_completion(&conn_revoke);

            note_missing_database(&runtime, &state, Some(session_id), &conn_revoke, &db1_path)
                .await;

            tokio::time::timeout(std::time::Duration::from_secs(5), publish_hook.reached)
                .await
                .expect("recovery should reach pool publish hook")
                .expect("publish hook sender dropped");

            // Revoke the grant and run tenant pool detach teardown BEFORE releasing
            // the delayed handshake (do not abort yet to prove the publication gate
            // itself rejects repopulation even if the handshake already completed).
            let outcome = grants
                .commit_delete(
                    temp.path(),
                    &AccessGrantKey::user(&tenant_id, "alice", &conn_revoke),
                )
                .unwrap();
            detach_all_pools_for_tenant_connection(&tenant_id, &conn_revoke).await;
            let _ = publish_hook.release.send(());

            match tokio::time::timeout(std::time::Duration::from_secs(5), recovery_done).await {
                Ok(result) => result.expect("recovery completion sender dropped"),
                Err(_) => {
                    for handle in outcome.abort_handles {
                        handle.abort();
                    }
                    panic!("recovery task should finish after revocation");
                }
            }

            assert!(
                !has_pool(&db2_params, Some(&conn_revoke)).await,
                "delayed recovery handshake must not repopulate pool after revocation teardown"
            );
            assert_eq!(
                sqlite_pool_count_for_tenant_test(&tenant_id, &conn_revoke).await,
                0
            );
            clear_live_selection_for_tenant(&runtime, &tenant_id, &conn_revoke);
        })
        .await;
    }

    // --- Subcase 2: Session rotation during recovery handshake ---
    {
        let db1_params = make_params(
            &conn_rotate,
            DatabaseSelection::Multiple(vec![db1_path.clone(), db2_path.clone()]),
        );
        let db2_params = make_params(&conn_rotate, DatabaseSelection::Single(db2_path.clone()));
        let session_id = Uuid::new_v4();

        scope_tenant_request(alice.clone(), Some(grants.clone()), async {
            get_sqlite_pool_with_id(&db1_params, Some(&conn_rotate))
                .await
                .unwrap();
            let publish_hook = install_sqlite_publish_hook(&conn_rotate);
            let recovery_done = arm_recovery_completion(&conn_rotate);

            note_missing_database(&runtime, &state, Some(session_id), &conn_rotate, &db1_path)
                .await;

            tokio::time::timeout(std::time::Duration::from_secs(5), publish_hook.reached)
                .await
                .expect("recovery should reach pool publish hook")
                .expect("publish hook sender dropped");

            // Rotate/invalidate the originating session while recovery is paused.
            grants.cancel_tasks_for_session(session_id);
            let _ = publish_hook.release.send(());

            tokio::time::timeout(std::time::Duration::from_secs(5), recovery_done)
                .await
                .expect("recovery task should finish after session rotation")
                .expect("recovery completion sender dropped");

            assert!(
                !has_pool(&db2_params, Some(&conn_rotate)).await,
                "recovery task must not publish pool after originating session rotated"
            );
            assert_eq!(
                sqlite_pool_count_for_tenant_test(&tenant_id, &conn_rotate).await,
                0
            );
            clear_live_selection_for_tenant(&runtime, &tenant_id, &conn_rotate);
        })
        .await;
    }

    // --- Subcase 3: Recovery rejected when originating session was already invalidated ---
    {
        let db1_params = make_params(
            &conn_invalidated,
            DatabaseSelection::Multiple(vec![db1_path.clone(), db2_path.clone()]),
        );
        let db2_params = make_params(
            &conn_invalidated,
            DatabaseSelection::Single(db2_path.clone()),
        );
        let session_id = Uuid::new_v4();
        grants.cancel_tasks_for_session(session_id);

        scope_tenant_request(alice, Some(grants), async {
            get_sqlite_pool_with_id(&db1_params, Some(&conn_invalidated))
                .await
                .unwrap();
            let recovery_done = arm_recovery_completion(&conn_invalidated);

            note_missing_database(
                &runtime,
                &state,
                Some(session_id),
                &conn_invalidated,
                &db1_path,
            )
            .await;

            tokio::time::timeout(std::time::Duration::from_secs(5), recovery_done)
                .await
                .expect("rejected recovery must complete deterministically")
                .expect("recovery completion sender dropped");

            assert!(
                !has_pool(&db2_params, Some(&conn_invalidated)).await,
                "recovery for an already-invalidated session must be rejected at registration"
            );
            assert_eq!(
                sqlite_pool_count_for_tenant_test(&tenant_id, &conn_invalidated).await,
                0
            );
            clear_live_selection_for_tenant(&runtime, &tenant_id, &conn_invalidated);
        })
        .await;
    }

    for cid in [&conn_revoke, &conn_rotate, &conn_invalidated] {
        close_pools_for_connection_id("sqlite", cid).await;
    }
}

#[tokio::test]
async fn tenant_live_selections_preserve_active_sessions_at_capacity_and_evict_inactive() {
    use crate::application::access_control::scope_tenant_cache;
    use crate::application::api::{ApplicationApi, RuntimeApplicationApi};

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    let state = std::sync::Arc::new(crate::runtime::state::ApplicationState::default());
    let local_store = Mutex::new(LiveSelectionStore::default());
    let saved = DatabaseSelection::Multiple(vec!["gone_db".into(), "kept_db".into()]);
    let conn_id = format!("live-cap-{}", ulid::Ulid::new());

    let tenant_active_1 = format!("tenant-active-1-{}", ulid::Ulid::new());
    let tenant_inactive = format!("tenant-inactive-{}", ulid::Ulid::new());
    let tenant_active_2 = format!("tenant-active-2-{}", ulid::Ulid::new());
    let tenant_active_3 = format!("tenant-active-3-{}", ulid::Ulid::new());

    let sess_active_1 = Uuid::new_v4();
    let sess_inactive = Uuid::new_v4();
    let sess_active_2 = Uuid::new_v4();
    let sess_active_3 = Uuid::new_v4();

    // Register tenant-active-1 as having an open connection on `conn_id`.
    scope_tenant_cache(Some(tenant_active_1.clone()), async {
        crate::application::connections::register_active_connection(
            &runtime,
            Some(&state),
            Some(sess_active_1),
            conn_id.clone(),
        )
        .await;
        let outcome = prune_tenant_live_selection_in(
            &local_store,
            &runtime,
            &state,
            Some(sess_active_1),
            &conn_id,
            &saved,
            "gone_db",
            false,
            2,
        );
        assert!(matches!(outcome, RemovedDatabase::Applied { .. }));
    })
    .await;

    // Prune for tenant-inactive, then invalidate its session (without clear_session
    // so the entry remains in the store as a stale inactive candidate).
    scope_tenant_cache(Some(tenant_inactive.clone()), async {
        let outcome = prune_tenant_live_selection_in(
            &local_store,
            &runtime,
            &state,
            Some(sess_inactive),
            &conn_id,
            &saved,
            "gone_db",
            false,
            2,
        );
        assert!(matches!(outcome, RemovedDatabase::Applied { .. }));
    })
    .await;
    state.access_grants.cancel_tasks_for_session(sess_inactive);

    // At capacity (2): inserting tenant-active-2 MUST evict `tenant-inactive`
    // while keeping `tenant-active-1` intact.
    scope_tenant_cache(Some(tenant_active_2.clone()), async {
        let outcome = prune_tenant_live_selection_in(
            &local_store,
            &runtime,
            &state,
            Some(sess_active_2),
            &conn_id,
            &saved,
            "gone_db",
            false,
            2,
        );
        assert!(matches!(outcome, RemovedDatabase::Applied { .. }));
    })
    .await;

    let mut sel_inactive = saved.clone();
    scope_tenant_cache(Some(tenant_inactive.clone()), async {
        apply_live_selection_raw_in(&local_store, &runtime, &conn_id, &mut sel_inactive);
    })
    .await;
    assert_eq!(
        sel_inactive, saved,
        "inactive tenant selection should be evicted at capacity"
    );

    // Now BOTH existing entries (tenant-active-1 and tenant-active-2) are active.
    // Inserting tenant-active-3 MUST NOT silently evict either active selection.
    scope_tenant_cache(Some(tenant_active_3.clone()), async {
        let outcome = prune_tenant_live_selection_in(
            &local_store,
            &runtime,
            &state,
            Some(sess_active_3),
            &conn_id,
            &saved,
            "gone_db",
            false,
            2,
        );
        assert!(matches!(outcome, RemovedDatabase::Applied { .. }));
    })
    .await;

    for tid in [&tenant_active_1, &tenant_active_2, &tenant_active_3] {
        let mut sel = saved.clone();
        scope_tenant_cache(Some(tid.clone()), async {
            apply_live_selection_raw_in(&local_store, &runtime, &conn_id, &mut sel);
        })
        .await;
        assert_eq!(
            sel,
            DatabaseSelection::Single("kept_db".into()),
            "active tenant {tid} must not revert to saved selection at capacity"
        );
    }

    // Calling `clear_session` removes a session's global selection only when no
    // other session in that tenant still owns the connection.
    let api = RuntimeApplicationApi::new(runtime.clone(), state.clone());
    let sess_active_1_peer = Uuid::new_v4();
    scope_tenant_cache(Some(tenant_active_1.clone()), async {
        let outcome = prune_tenant_live_selection(
            &runtime,
            &state,
            Some(sess_active_1),
            &conn_id,
            &saved,
            "gone_db",
            false,
        );
        assert!(matches!(outcome, RemovedDatabase::Applied { .. }));
        crate::application::connections::register_active_connection(
            &runtime,
            Some(&state),
            Some(sess_active_1_peer),
            conn_id.clone(),
        )
        .await;
    })
    .await;

    api.clear_session(sess_active_1);
    let mut sel_after_first = saved.clone();
    scope_tenant_cache(Some(tenant_active_1.clone()), async {
        apply_live_selection_raw(&runtime, &conn_id, &mut sel_after_first);
    })
    .await;
    assert_eq!(
        sel_after_first,
        DatabaseSelection::Single("kept_db".into()),
        "peer session in the same tenant must keep the pruned selection"
    );

    api.clear_session(sess_active_1_peer);
    let mut sel_after_last = saved.clone();
    scope_tenant_cache(Some(tenant_active_1.clone()), async {
        apply_live_selection_raw(&runtime, &conn_id, &mut sel_after_last);
    })
    .await;
    assert_eq!(
        sel_after_last, saved,
        "clearing the last session in a tenant must clean up its live selection"
    );

    api.clear_session(sess_active_2);
    api.clear_session(sess_active_3);
}

#[tokio::test]
async fn prune_tenant_live_selection_emptied_preserves_reduced_selection_until_disconnect() {
    use crate::application::access_control::scope_tenant_cache;

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    let state = std::sync::Arc::new(crate::runtime::state::ApplicationState::default());
    let local_store = Mutex::new(LiveSelectionStore::default());
    let saved = DatabaseSelection::Multiple(vec!["db_a".into(), "db_b".into()]);
    let tenant = format!("tenant-emptied-{}", ulid::Ulid::new());
    let conn_id = format!("conn-emptied-{}", ulid::Ulid::new());
    let session_id = Uuid::new_v4();

    scope_tenant_cache(Some(tenant.clone()), async {
        let first = prune_tenant_live_selection_in(
            &local_store,
            &runtime,
            &state,
            Some(session_id),
            &conn_id,
            &saved,
            "db_a",
            false,
            16,
        );
        assert!(matches!(first, RemovedDatabase::Applied { .. }));

        let second = prune_tenant_live_selection_in(
            &local_store,
            &runtime,
            &state,
            Some(session_id),
            &conn_id,
            &saved,
            "db_b",
            false,
            16,
        );
        assert!(matches!(second, RemovedDatabase::Emptied));

        // Emptying the last database must leave the reduced selection intact
        // rather than removing the entry and reverting to the full saved list.
        let mut effective = saved.clone();
        apply_live_selection_raw_in(&local_store, &runtime, &conn_id, &mut effective);
        assert_eq!(
            effective,
            DatabaseSelection::Single("db_b".into()),
            "Emptied prune must not revert tenant live selection to the full saved list"
        );
    })
    .await;
}

#[tokio::test]
async fn tenant_recovery_resolves_secrets_and_tunnels_in_tenant_scope() {
    use crate::application::access_control::{
        current_tenant_cache_scope, scope_tenant_request, spawn_blocking_in_tenant_scope,
        AccessGrant, AccessGrantStore, AuthenticatedPrincipal, GrantSubjectType,
    };
    use crate::models::CredentialProfile;
    use crate::pool_manager::{close_pools_for_connection_id, get_sqlite_pool_with_id, has_pool};
    use tempfile::NamedTempFile;

    let temp = tempfile::tempdir().unwrap();
    let profile_id = format!("cred-prof-{}", ulid::Ulid::new());
    struct ProfileSecret {
        profile_id: String,
    }
    impl RuntimeSecrets for ProfileSecret {
        fn get(&self, key: &str) -> Result<Option<String>, String> {
            Ok(key
                .contains(&self.profile_id)
                .then(|| "resolved_profile_password".to_string()))
        }
        fn set(&self, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
    }
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().to_path_buf(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(ProfileSecret {
            profile_id: profile_id.clone(),
        }),
    );
    let state = std::sync::Arc::new(crate::runtime::state::ApplicationState::default());

    let db1_file = NamedTempFile::new().unwrap();
    let db2_file = NamedTempFile::new().unwrap();
    let db1_path = db1_file.path().to_str().unwrap().to_string();
    let db2_path = db2_file.path().to_str().unwrap().to_string();

    let conn_secret = format!("tenant-recovery-secret-{}", ulid::Ulid::new());
    let conn_tunnel = format!("tenant-recovery-tunnel-{}", ulid::Ulid::new());

    crate::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections: vec![
                SavedConnection {
                    id: conn_secret.clone(),
                    name: "Secret Conn".into(),
                    params: ConnectionParams {
                        driver: "sqlite".into(),
                        database: DatabaseSelection::Multiple(vec![
                            db1_path.clone(),
                            db2_path.clone(),
                        ]),
                        credential_profile_id: Some(profile_id.clone()),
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
                },
                SavedConnection {
                    id: conn_tunnel.clone(),
                    name: "Tunnel Conn".into(),
                    params: ConnectionParams {
                        driver: "sqlite".into(),
                        database: DatabaseSelection::Multiple(vec![
                            db1_path.clone(),
                            db2_path.clone(),
                        ]),
                        ssh_enabled: Some(true),
                        ssh_connection_id: Some("missing-ssh-profile".into()),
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
                },
            ],
            credential_profiles: vec![CredentialProfile {
                id: profile_id,
                name: "Recovery Profile".into(),
                username: "resolved_profile_user".into(),
            }],
            ..Default::default()
        },
    )
    .unwrap();

    let tenant_id = format!("tenant-recovery-resolve-{}", ulid::Ulid::new());
    let grants = std::sync::Arc::new(AccessGrantStore::empty());
    for cid in [&conn_secret, &conn_tunnel] {
        grants
            .commit_upsert(
                temp.path(),
                AccessGrant {
                    tenant_id: tenant_id.clone(),
                    subject_type: GrantSubjectType::User,
                    subject_id: "alice".into(),
                    connection_id: cid.clone(),
                    allowed_databases: Some(vec![db1_path.clone(), db2_path.clone()]),
                },
            )
            .unwrap();
    }
    let alice = AuthenticatedPrincipal::new(&tenant_id, "alice").unwrap();
    let session_id = Uuid::new_v4();

    scope_tenant_request(alice, Some(grants), async {
        // 1. `resolve_saved_connection_params_for_recovery` resolves credential
        // profiles and preserves tenant cache scope inside `spawn_blocking_in_tenant_scope`.
        let rt_clone = runtime.clone();
        let cid_clone = conn_secret.clone();
        let (observed_scope, resolved) = spawn_blocking_in_tenant_scope(move || {
            let scope = current_tenant_cache_scope();
            let res = crate::application::connections::resolve_saved_connection_params_for_recovery(
                &rt_clone,
                Some(session_id),
                &cid_clone,
            );
            (scope, res)
        })
        .await
        .unwrap();
        assert_eq!(observed_scope.as_deref(), Some(tenant_id.as_str()));
        let (_, params) = resolved.expect("credential profile recovery resolution should succeed");
        assert_eq!(params.username.as_deref(), Some("resolved_profile_user"));
        assert_eq!(
            params.password.as_deref(),
            Some("resolved_profile_password")
        );

        // 2. Recovery goes through tunnel resolution: a connection referencing a
        // missing SSH profile fails resolution instead of opening an untunneled pool.
        let db1_params = ConnectionParams {
            driver: "sqlite".into(),
            database: DatabaseSelection::Multiple(vec![db1_path.clone(), db2_path.clone()]),
            connection_id: Some(conn_tunnel.clone()),
            ..Default::default()
        };
        let db2_params = ConnectionParams {
            driver: "sqlite".into(),
            database: DatabaseSelection::Single(db2_path.clone()),
            connection_id: Some(conn_tunnel.clone()),
            ..Default::default()
        };
        get_sqlite_pool_with_id(&db1_params, Some(&conn_tunnel))
            .await
            .unwrap();
        let recovery_done = arm_recovery_completion(&conn_tunnel);

        note_missing_database(&runtime, &state, Some(session_id), &conn_tunnel, &db1_path).await;

        tokio::time::timeout(std::time::Duration::from_secs(5), recovery_done)
            .await
            .expect("recovery should finish after tunnel resolution failure")
            .expect("recovery completion sender dropped");

        assert!(
            !has_pool(&db2_params, Some(&conn_tunnel)).await,
            "recovery must not bypass failed SSH tunnel resolution"
        );
        clear_live_selection_for_tenant(&runtime, &tenant_id, &conn_tunnel);
    })
    .await;

    close_pools_for_connection_id("sqlite", &conn_tunnel).await;
}
