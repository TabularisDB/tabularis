use super::*;
use std::time::Instant;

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
    let own = register(Some(first), "db", "tab", driver.clone(), false);
    let other = register(Some(second), "db", "tab", driver.clone(), false);
    let desktop = register(None, "isolation-test-db", "tab", driver, false);
    clear_owner(first);
    {
        let sessions = sessions().lock().unwrap();
        assert!(!sessions.contains_key(&own));
        assert!(sessions.contains_key(&other));
        assert!(sessions.contains_key(&desktop));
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
    let key = register(owner, "db", "tab", driver.clone(), false);
    register(owner, "db", "tab", driver, false);
    report(
        &runtime,
        owner,
        "db",
        Some("tab"),
        false,
        PendingChange::default(),
    );
    assert_eq!(sessions().lock().unwrap()[&key].active_runs, 1);
    report(
        &runtime,
        owner,
        "db",
        Some("tab"),
        true,
        PendingChange::default(),
    );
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
    let key = register(owner, "db", "tab", driver.clone(), false);
    register(owner, "db", "tab", driver, false);
    report(
        &runtime,
        owner,
        "db",
        Some("tab"),
        true,
        PendingChange::default(),
    );
    assert_eq!(sessions().lock().unwrap()[&key].active_runs, 1);
    report(
        &runtime,
        owner,
        "db",
        Some("tab"),
        false,
        PendingChange::default(),
    );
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
    register(owner, "release-count-db", "tab-1", driver.clone(), false);
    register(owner, "release-count-db", "tab-2", driver.clone(), false);
    register(owner, "release-count-other", "tab-1", driver, false);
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

#[derive(Default)]
struct RecordingEvents {
    emitted: Mutex<Vec<(String, serde_json::Value)>>,
}

impl crate::runtime::events::RuntimeEvents for RecordingEvents {
    fn emit(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
        self.emitted
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
        Ok(())
    }
}

fn recording_runtime(root: &tempfile::TempDir) -> (RuntimeContext, Arc<RecordingEvents>) {
    let events = Arc::new(RecordingEvents::default());
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        events.clone(),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    (runtime, events)
}

/// A plugin driver that declares `manual_commit` and records the session
/// RPCs it receives. `get_session_state` answers `probe_state`.
fn manual_commit_driver(
    calls: Arc<Mutex<Vec<String>>>,
    fail: Option<&'static str>,
    probe_state: bool,
) -> Arc<dyn DatabaseDriver> {
    let driver = crate::plugins::driver::test_manual_commit_driver(move |request| {
        calls.lock().unwrap().push(request.method.clone());
        match request.method.as_str() {
            method if Some(method) == fail => Err(format!("{method} failed")),
            "get_session_state" => Ok(serde_json::json!({ "in_transaction": probe_state })),
            _ => Ok(serde_json::json!({ "in_transaction": false })),
        }
    });
    Arc::new(driver)
}

fn state_events(events: &RecordingEvents) -> Vec<serde_json::Value> {
    events
        .emitted
        .lock()
        .unwrap()
        .iter()
        .filter(|(event, _)| event == "session-transaction-state")
        .map(|(_, payload)| payload.clone())
        .collect()
}

fn pending_writes(count: usize) -> PendingChange {
    PendingChange::of((0..count).map(|_| StatementOutcome {
        effect: crate::drivers::common::TransactionEffect::None,
        is_read: false,
        succeeded: true,
    }))
}

#[test]
fn manual_commit_runs_only_on_a_driver_that_declares_it() {
    let mut capabilities = crate::drivers::driver_trait::DriverCapabilities::default();
    assert_eq!(
        manual_commit_run(false, &capabilities, false, true),
        Ok(false)
    );
    assert_eq!(
        manual_commit_run(true, &capabilities, false, true),
        Err(crate::drivers::driver_trait::MANUAL_COMMIT_UNSUPPORTED.to_string()),
        "an undeclared driver would commit every statement"
    );

    capabilities.manual_commit = true;
    assert_eq!(
        manual_commit_run(true, &capabilities, false, true),
        Ok(true)
    );
    assert!(manual_commit_run(true, &capabilities, false, false).is_err());
    assert_eq!(
        manual_commit_run(true, &capabilities, true, true),
        Ok(false),
        "a read-only connection has nothing to commit"
    );
}

#[tokio::test]
async fn reports_carry_the_pending_count_until_the_transaction_ends() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let driver = manual_commit_driver(Default::default(), None, false);

    register(owner, "db", "tab", driver.clone(), true);
    report(&runtime, owner, "db", Some("tab"), true, pending_writes(2));
    register(owner, "db", "tab", driver, true);
    report(&runtime, owner, "db", Some("tab"), false, pending_writes(1));

    let pending: Vec<_> = state_events(&events)
        .iter()
        .map(|payload| payload["pending_statements"].as_u64().unwrap())
        .collect();
    assert_eq!(pending, [2, 0]);
    take_matching(owner, None);
}

#[tokio::test]
async fn committing_ends_the_transaction_and_tells_the_editor() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let driver = manual_commit_driver(calls.clone(), None, false);
    register(owner, "db", "tab", driver, true);
    report(&runtime, owner, "db", Some("tab"), true, pending_writes(1));

    end_transaction(&runtime, owner, "db", "tab", TransactionEnd::Commit)
        .await
        .unwrap();

    assert_eq!(*calls.lock().unwrap(), ["commit_session"]);
    let last = state_events(&events).pop().unwrap();
    assert_eq!(last["in_transaction"], false);
    assert_eq!(last["pending_statements"], 0);
    take_matching(owner, None);
}

#[tokio::test]
async fn a_failed_commit_reports_the_state_the_driver_still_holds() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let driver = manual_commit_driver(calls.clone(), Some("commit_session"), true);
    register(owner, "db", "tab", driver, true);
    report(&runtime, owner, "db", Some("tab"), true, pending_writes(3));

    let error = end_transaction(&runtime, owner, "db", "tab", TransactionEnd::Commit)
        .await
        .unwrap_err();

    assert!(error.contains("commit_session failed"), "{error}");
    assert_eq!(
        *calls.lock().unwrap(),
        ["commit_session", "get_session_state"]
    );
    let last = state_events(&events).pop().unwrap();
    assert_eq!(last["in_transaction"], true);
    assert_eq!(last["pending_statements"], 3, "nothing was committed");
    take_matching(owner, None);
}

#[tokio::test]
async fn ending_a_tab_without_a_session_has_nothing_to_do() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    end_transaction(
        &runtime,
        Some(Uuid::new_v4()),
        "db",
        "never-ran",
        TransactionEnd::Rollback,
    )
    .await
    .unwrap();
    assert_eq!(state_events(&events)[0]["in_transaction"], false);
}

#[tokio::test]
async fn idle_manual_commit_transactions_are_rolled_back_and_reported() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let driver = manual_commit_driver(calls.clone(), None, false);

    // Idle Manual commit transaction: rolled back.
    register(owner, "idle-db", "idle", driver.clone(), true);
    report(
        &runtime,
        owner,
        "idle-db",
        Some("idle"),
        true,
        pending_writes(1),
    );
    // Auto-commit tab that opened a transaction itself: left to the driver.
    register(owner, "db", "auto", driver.clone(), false);
    report(
        &runtime,
        owner,
        "db",
        Some("auto"),
        true,
        PendingChange::default(),
    );
    // Run in flight: not idle.
    register(owner, "db", "busy", driver.clone(), true);
    report(&runtime, owner, "db", Some("busy"), true, pending_writes(1));
    register(owner, "db", "busy", driver, true);

    // Other tests share the session table: sweep this test's owner only.
    let scope = Some(owner);
    let later = Instant::now() + MANUAL_COMMIT_IDLE_TIMEOUT;
    assert!(
        idle::roll_back_idle(&runtime, Instant::now(), MANUAL_COMMIT_IDLE_TIMEOUT, scope)
            .await
            .is_empty(),
        "nothing is idle yet"
    );
    assert_eq!(
        idle::roll_back_idle(&runtime, later, MANUAL_COMMIT_IDLE_TIMEOUT, scope).await,
        ["idle"]
    );

    assert_eq!(*calls.lock().unwrap(), ["rollback_session"]);
    let ended: Vec<_> = events
        .emitted
        .lock()
        .unwrap()
        .iter()
        .filter(|(event, payload)| {
            event == "session-transaction-ended" && payload["session_id"] == "idle"
        })
        .map(|(_, payload)| payload.clone())
        .collect();
    assert_eq!(ended.len(), 1);
    assert_eq!(ended[0]["reason"], "idle");
    assert_eq!(ended[0]["connection_id"], "idle-db");
    assert!(
        idle::roll_back_idle(&runtime, later, MANUAL_COMMIT_IDLE_TIMEOUT, scope)
            .await
            .is_empty(),
        "a rolled back transaction is not rolled back twice"
    );
    take_matching(owner, None);
}
