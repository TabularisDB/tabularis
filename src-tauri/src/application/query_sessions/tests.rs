use super::*;

#[test]
fn tab_keys_are_isolated_by_browser_and_connection() {
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    assert_ne!(
        key(Some(first), "db", "tab"),
        key(Some(second), "db", "tab")
    );
    assert_ne!(
        key(Some(first), "db", "tab"),
        key(Some(first), "other", "tab")
    );
    assert_ne!(key(None, "db", "tab"), key(Some(first), "db", "tab"));
    assert_ne!(key(None, "a:b", "c"), key(None, "a", "b:c"));
}

#[tokio::test]
async fn owner_cleanup_preserves_other_browsers_and_desktop() {
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let driver: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    let own = register(Some(first), "db", "tab", driver.clone());
    let other = register(Some(second), "db", "tab", driver.clone());
    let desktop = register(None, "isolation-test-db", "tab", driver);
    clear_owner(first);
    {
        let sessions = sessions().lock().unwrap();
        assert!(!sessions.contains_key(own.key()));
        assert!(sessions.contains_key(other.key()));
        assert!(sessions.contains_key(desktop.key()));
    }
    take_matching(Some(second), None);
    take_matching(None, Some("isolation-test-db"));
}

#[test]
fn overlapping_read_completion_keeps_later_transaction_registered() {
    let root = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let owner = Some(Uuid::new_v4());
    let driver: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    let ongoing = register(owner, "db", "tab", driver.clone());
    let key = ongoing.key().to_string();
    let completing = register(owner, "db", "tab", driver);
    report(&runtime, owner, "db", Some("tab"), false);
    drop(completing);
    assert_eq!(sessions().lock().unwrap()[&key].active_runs, 1);
    report(&runtime, owner, "db", Some("tab"), true);
    let released = take_matching(owner, Some("db"));
    assert_eq!(
        released.len(),
        1,
        "tab close must still find the pinned transaction"
    );
    assert_eq!(released[0].0, key);
}

#[test]
fn out_of_order_completions_keep_later_transaction_registered() {
    let root = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let owner = Some(Uuid::new_v4());
    let driver: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    let ongoing = register(owner, "db", "tab", driver.clone());
    let key = ongoing.key().to_string();
    let completing = register(owner, "db", "tab", driver);
    report(&runtime, owner, "db", Some("tab"), true);
    drop(completing);
    assert_eq!(sessions().lock().unwrap()[&key].active_runs, 1);
    report(&runtime, owner, "db", Some("tab"), false);
    let released = take_matching(owner, Some("db"));
    assert_eq!(
        released.len(),
        1,
        "tab close must still find the pinned transaction"
    );
    assert_eq!(released[0].0, key);
}

#[tokio::test]
async fn release_connection_counts_only_that_connections_sessions() {
    let root = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let owner = Some(Uuid::new_v4());
    let driver: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    let _first = register(owner, "release-count-db", "tab-1", driver.clone());
    let _second = register(owner, "release-count-db", "tab-2", driver.clone());
    let _other = register(owner, "release-count-other", "tab-1", driver);
    assert_eq!(
        release_connection(&runtime, owner, "release-count-db").await,
        2
    );
    assert_eq!(
        release_connection(&runtime, owner, "release-count-db").await,
        0
    );
    assert_eq!(take_matching(owner, None).len(), 1);
}

#[test]
fn cancelled_run_clears_its_active_count_without_a_report() {
    let owner = Some(Uuid::new_v4());
    let driver: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    let connection_id = format!("cancel-db-{owner:?}");
    let run = register(owner, &connection_id, "tab", driver);
    let key = run.key().to_string();
    assert!(connection_busy(owner, &connection_id));
    drop(run);
    assert!(!connection_busy(owner, &connection_id));
    assert!(!sessions().lock().unwrap().contains_key(&key));
}

#[tokio::test]
async fn web_rollback_keeps_another_windows_session() {
    let root = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let owner = Uuid::new_v4();
    let driver: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    let connection_id = format!("rollback-window-{owner}");
    let left = crate::application::read_only::scope(
        crate::application::read_only::Caller::web(owner, "left"),
        async { register(Some(owner), &connection_id, "tab-left", driver.clone()) },
    )
    .await;
    let right = crate::application::read_only::scope(
        crate::application::read_only::Caller::web(owner, "right"),
        async { register(Some(owner), &connection_id, "tab-right", driver) },
    )
    .await;
    rollback_connection(
        &runtime,
        Some(owner),
        &connection_id,
        Some(&format!("web:{owner}:left")),
    )
    .await;
    let sessions = sessions().lock().unwrap();
    assert!(!sessions.contains_key(left.key()));
    assert!(sessions.contains_key(right.key()));
}

#[test]
fn driver_rollback_clears_the_transaction_hold() {
    let owner = Some(Uuid::new_v4());
    let driver: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    let connection_id = format!("driver-rollback-{owner:?}");
    let root = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let run = register(owner, &connection_id, "tab", driver);
    let key = run.key().to_string();
    report(&runtime, owner, &connection_id, Some("tab"), true);
    assert!(connection_busy(owner, &connection_id));
    crate::drivers::postgres::session::observe_transaction(&key, false);
    drop(run);
    assert!(!connection_busy(owner, &connection_id));
}
