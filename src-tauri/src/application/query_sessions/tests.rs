use super::super::schema_changes;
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

fn noop_runtime(root: &tempfile::TempDir) -> RuntimeContext {
    RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    )
}

fn sqlite() -> Arc<dyn DatabaseDriver> {
    Arc::new(crate::drivers::sqlite::SqliteDriver::new())
}

/// Start a run, which no test expects to be refused.
fn run(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
    driver: Arc<dyn DatabaseDriver>,
    manual_commit: bool,
) -> SessionOperation {
    register(owner, connection_id, tab_id, driver, manual_commit).unwrap()
}

/// Start a run while another of the same tab is in flight. The session
/// refuses that for Manual commit runs; these tests check how late reports
/// are recorded whatever the order they arrive in.
fn overlapping(earlier: &SessionOperation, manual_commit: bool) -> SessionOperation {
    let mut sessions = sessions().lock().unwrap();
    let session = sessions.get_mut(earlier.key()).unwrap();
    operation::start_overlapping(earlier.key(), session, manual_commit)
}

/// Remove the sessions a test left, without releasing them.
fn forget_where(matches: impl Fn(&Session) -> bool) {
    sessions()
        .lock()
        .unwrap()
        .retain(|_, session| !matches(session));
}

fn forget(owner: Option<Uuid>) {
    forget_where(|session| session.owner == owner);
}

/// Wait until the background release of `key` removed its session.
async fn released(key: &str) {
    for _ in 0..500 {
        if !sessions().lock().unwrap().contains_key(key) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("the session was not released");
}

#[tokio::test]
async fn owner_cleanup_preserves_other_browsers_and_desktop() {
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let own = run(Some(first), "db", "tab", sqlite(), false);
    let other = run(Some(second), "db", "tab", sqlite(), false);
    let desktop = run(None, "isolation-test-db", "tab", sqlite(), false);
    clear_owner(first);
    {
        let sessions = sessions().lock().unwrap();
        assert!(
            sessions[own.key()].release_when_idle,
            "released once its run ends"
        );
        assert!(!sessions[other.key()].release_when_idle);
        assert!(!sessions[desktop.key()].release_when_idle);
    }
    let own_key = own.key().to_string();
    drop(own);
    released(&own_key).await;
    forget(Some(second));
    forget_where(|session| session.connection_id == "isolation-test-db");
}

#[test]
fn overlapping_read_completion_keeps_later_transaction_registered() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let read = run(owner, "db", "tab", sqlite(), false);
    let begin = run(owner, "db", "tab", sqlite(), false);
    let key = read.key().to_string();
    report(
        &runtime,
        read,
        Some(false),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    assert_eq!(sessions().lock().unwrap()[&key].active_runs, 1);
    report(
        &runtime,
        begin,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    let released = take_matching(owner, Some("db"), None);
    assert_eq!(
        released.len(),
        1,
        "tab close must still find the pinned transaction"
    );
    assert_eq!(released[0].tab_id, "tab");
    forget(owner);
}

#[test]
fn a_late_report_never_overwrites_a_later_one() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let commit = run(owner, "db", "tab", sqlite(), true);
    let update = overlapping(&commit, true);
    let key = commit.key().to_string();

    // The UPDATE opened a new transaction and reported first.
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    // The earlier COMMIT reports late: the session keeps the UPDATE's state.
    report(
        &runtime,
        commit,
        Some(false),
        PendingChange::default(),
        schema_changes::Run::default(),
    );

    {
        let sessions = sessions().lock().unwrap();
        let session = &sessions[&key];
        assert!(session.in_transaction);
        assert_eq!(session.pending_statements, 1);
        assert_eq!(session.active_runs, 0);
    }
    forget(owner);
}

#[test]
fn a_write_that_reports_late_still_waits_in_the_open_transaction() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "db", "tab", sqlite(), true);
    let select = overlapping(&update, true);
    let key = update.key().to_string();

    // The SELECT reports first; the UPDATE's report arrives after it.
    report(
        &runtime,
        select,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    assert_eq!(
        sessions().lock().unwrap()[&key].pending_statements,
        1,
        "the UPDATE still waits for a commit"
    );
    forget(owner);
}

#[test]
fn a_late_commit_then_update_batch_keeps_the_update_pending() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let opened = run(owner, "db", "tab", sqlite(), true);
    let key = opened.key().to_string();
    report(
        &runtime,
        opened,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    let batch = run(owner, "db", "tab", sqlite(), true);
    let select = overlapping(&batch, true);

    // The SELECT after `COMMIT; UPDATE` reports first, then the batch.
    report(
        &runtime,
        select,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    let commit = StatementOutcome {
        effect: crate::drivers::common::TransactionEffect::Closes,
        is_read: false,
        succeeded: true,
    };
    let update = StatementOutcome {
        effect: crate::drivers::common::TransactionEffect::None,
        is_read: false,
        succeeded: true,
    };
    report(
        &runtime,
        batch,
        Some(true),
        PendingChange::of([commit, update]),
        schema_changes::Run::default(),
    );

    assert_eq!(sessions().lock().unwrap()[&key].pending_statements, 1);
    forget(owner);
}

#[test]
fn a_late_report_from_an_ended_transaction_adds_nothing() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let opened = run(owner, "db", "tab", sqlite(), true);
    let key = opened.key().to_string();
    report(
        &runtime,
        opened,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    let late_update = run(owner, "db", "tab", sqlite(), true);
    let commit = overlapping(&late_update, true);

    report(
        &runtime,
        commit,
        Some(false),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    report(
        &runtime,
        late_update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let sessions = sessions().lock().unwrap();
    assert!(!sessions[&key].in_transaction);
    assert_eq!(sessions[&key].pending_statements, 0);
    drop(sessions);
    forget(owner);
}

#[test]
fn an_unknown_state_after_a_failed_manual_run_is_taken_as_open() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let failed = run(owner, "db", "tab", sqlite(), true);
    let key = failed.key().to_string();

    // A batch failed after a write, and the driver could not report its state.
    report(
        &runtime,
        failed,
        None,
        pending_writes(1),
        schema_changes::Run::default(),
    );

    {
        let sessions = sessions().lock().unwrap();
        assert!(sessions[&key].in_transaction, "closing the tab must ask");
        assert_eq!(sessions[&key].pending_statements, 1);
    }

    // An auto-commit run keeps reading an unknown state as no transaction.
    let auto = run(owner, "db", "auto-tab", sqlite(), false);
    let auto_key = auto.key().to_string();
    report(
        &runtime,
        auto,
        None,
        pending_writes(1),
        schema_changes::Run::default(),
    );
    assert!(!sessions().lock().unwrap().contains_key(&auto_key));
    forget(owner);
}

#[test]
fn an_abandoned_run_ends_without_changing_the_state() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "db", "tab", sqlite(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    // A web request that timed out drops its run without a report.
    drop(run(owner, "db", "tab", sqlite(), true));

    {
        let sessions = sessions().lock().unwrap();
        let session = &sessions[&key];
        assert_eq!(session.active_runs, 0, "the idle sweep can see it again");
        assert!(session.in_transaction);
    }
    forget(owner);
}

#[test]
fn a_run_that_joins_an_open_transaction_keeps_its_mode() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "db", "tab", sqlite(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    // A page fetch or a count does not say Manual commit.
    let fetch = run(owner, "db", "tab", sqlite(), false);
    assert!(sessions().lock().unwrap()[&key].manual_commit);
    report(
        &runtime,
        fetch,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    assert!(
        sessions().lock().unwrap()[&key].manual_commit,
        "the idle sweep still watches it"
    );
    forget(owner);
}

#[test]
fn an_idle_rollback_refuses_runs_until_it_ends() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "db", "tab", sqlite(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let rollback = {
        let mut sessions = sessions().lock().unwrap();
        operation::start_idle_rollback(&key, sessions.get_mut(&key).unwrap())
    };
    assert_eq!(
        register(owner, "db", "tab", sqlite(), true)
            .err()
            .as_deref(),
        Some(IDLE_ROLLBACK_IN_PROGRESS),
        "a run now would be rolled back with the idle transaction"
    );

    let closed = operation::Outcome {
        in_transaction: Some(false),
        change: PendingChange::default(),
        activity: true,
        schema: schema_changes::Run::default(),
    };
    operation::finish(rollback, closed, |_| {});
    let after = register(owner, "db", "tab", sqlite(), true);
    assert!(after.is_ok(), "the session takes runs again");
    drop(after);
    forget(owner);
}

#[test]
fn open_transactions_lists_the_connections_tabs_holding_one() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let open = run(owner, "listed-db", "open", sqlite(), true);
    report(
        &runtime,
        open,
        Some(true),
        pending_writes(2),
        schema_changes::Run::default(),
    );
    let closed = run(owner, "listed-db", "closed", sqlite(), true);
    report(
        &runtime,
        closed,
        Some(false),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    let elsewhere = run(owner, "other-db", "open", sqlite(), true);
    report(
        &runtime,
        elsewhere,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    assert_eq!(
        open_transactions(owner, "listed-db"),
        [OpenTransaction {
            session_id: "open".into(),
            connection_id: "listed-db".into(),
            in_transaction: true,
            pending_statements: 2,
        }]
    );
    assert!(open_transactions(Some(Uuid::new_v4()), "listed-db").is_empty());
    forget(owner);
}

#[tokio::test]
async fn release_connection_counts_only_that_connections_sessions() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let _runs = [
        run(owner, "release-count-db", "tab-1", sqlite(), false),
        run(owner, "release-count-db", "tab-2", sqlite(), false),
        run(owner, "release-count-other", "tab-1", sqlite(), false),
    ];
    assert_eq!(
        release_connection(&runtime, owner, "release-count-db").await,
        2
    );
    assert_eq!(
        release_connection(&runtime, owner, "release-count-db").await,
        0
    );
    assert_eq!(take_matching(owner, None, None).len(), 1);
    forget(owner);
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

    let first = run(owner, "db", "tab", driver.clone(), true);
    report(
        &runtime,
        first,
        Some(true),
        pending_writes(2),
        schema_changes::Run::default(),
    );
    let second = run(owner, "db", "tab", driver, true);
    report(
        &runtime,
        second,
        Some(false),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let pending: Vec<_> = state_events(&events)
        .iter()
        .map(|payload| payload["pending_statements"].as_u64().unwrap())
        .collect();
    assert_eq!(pending, [2, 0]);
    forget(owner);
}

#[tokio::test]
async fn committing_ends_the_transaction_and_tells_the_editor() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let driver = manual_commit_driver(calls.clone(), None, false);
    let update = run(owner, "db", "tab", driver, true);
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    end_transaction(
        &runtime,
        owner,
        "db",
        "tab",
        TransactionEnd::Commit,
        Default::default(),
    )
    .await
    .unwrap();

    assert_eq!(*calls.lock().unwrap(), ["commit_session"]);
    let last = state_events(&events).pop().unwrap();
    assert_eq!(last["in_transaction"], false);
    assert_eq!(last["pending_statements"], 0);
    forget(owner);
}

#[tokio::test]
async fn a_failed_commit_reports_the_state_the_driver_still_holds() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let driver = manual_commit_driver(calls.clone(), Some("commit_session"), true);
    let updates = run(owner, "db", "tab", driver, true);
    report(
        &runtime,
        updates,
        Some(true),
        pending_writes(3),
        schema_changes::Run::default(),
    );

    let error = end_transaction(
        &runtime,
        owner,
        "db",
        "tab",
        TransactionEnd::Commit,
        Default::default(),
    )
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
    forget(owner);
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
        Default::default(),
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
    let idle_update = run(owner, "idle-db", "idle", driver.clone(), true);
    report(
        &runtime,
        idle_update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    // Auto-commit tab that opened a transaction itself: left to the driver.
    let begin = run(owner, "db", "auto", driver.clone(), false);
    report(
        &runtime,
        begin,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    // Run in flight: not idle.
    let busy_update = run(owner, "db", "busy", driver.clone(), true);
    report(
        &runtime,
        busy_update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    let _in_flight = run(owner, "db", "busy", driver, true);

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
    forget(owner);
}

fn ended_events(events: &RecordingEvents) -> usize {
    events
        .emitted
        .lock()
        .unwrap()
        .iter()
        .filter(|(event, _)| event == "session-transaction-ended")
        .count()
}

#[tokio::test]
async fn an_unconfirmed_idle_rollback_keeps_the_transaction_and_tries_again() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    // The rollback fails and the probe still sees the transaction.
    let driver = manual_commit_driver(calls.clone(), Some("rollback_session"), true);
    let update = run(owner, "db", "tab", driver, true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let scope = Some(owner);
    let later = Instant::now() + MANUAL_COMMIT_IDLE_TIMEOUT;
    let sweep = || idle::roll_back_idle(&runtime, later, MANUAL_COMMIT_IDLE_TIMEOUT, scope);
    assert!(sweep().await.is_empty(), "not reported as rolled back");

    assert_eq!(
        *calls.lock().unwrap(),
        ["rollback_session", "release_session", "get_session_state"]
    );
    assert_eq!(ended_events(&events), 0, "the editor still shows it open");
    assert!(sessions().lock().unwrap()[&key].in_transaction);
    sweep().await;
    let rollbacks = calls
        .lock()
        .unwrap()
        .iter()
        .filter(|method| *method == "rollback_session")
        .count();
    assert_eq!(rollbacks, 2, "the next sweep tries again");
    forget(owner);
}

#[test]
fn an_aborted_manual_commit_run_leaves_the_tab_open() {
    let owner = Some(Uuid::new_v4());
    // A web request that timed out before its first Manual commit run
    // reported: the run may have opened a transaction.
    let mut aborted = run(owner, "db", "tab", sqlite(), true);
    aborted.mark_sent();
    let key = aborted.key().to_string();
    drop(aborted);

    {
        let sessions = sessions().lock().unwrap();
        let session = &sessions[&key];
        assert!(session.in_transaction, "closing the tab asks first");
        assert_eq!(session.pending_statements, 1);
    }
    forget(owner);
}

#[test]
fn a_run_dropped_before_it_sent_anything_adds_no_pending_statement() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let opened = run(owner, "db", "tab", sqlite(), true);
    let key = opened.key().to_string();
    report(
        &runtime,
        opened,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    // A request that expired while the run was still being prepared.
    drop(run(owner, "db", "tab", sqlite(), true));

    {
        let sessions = sessions().lock().unwrap();
        let session = &sessions[&key];
        assert!(session.in_transaction);
        assert_eq!(
            session.pending_statements, 0,
            "nothing was asked of the driver"
        );
        assert_eq!(session.runs, 0, "the tab takes runs again");
    }
    forget(owner);
}

#[test]
fn an_aborted_auto_commit_run_leaves_nothing_behind() {
    let owner = Some(Uuid::new_v4());
    let aborted = run(owner, "db", "tab", sqlite(), false);
    let key = aborted.key().to_string();
    drop(aborted);
    assert!(!sessions().lock().unwrap().contains_key(&key));
}

#[tokio::test]
async fn an_operation_never_touches_a_session_created_again_under_its_key() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let old = run(owner, "instance-db", "tab", sqlite(), true);
    // Releases keep a session until its last operation ends; this one is
    // removed by hand to check the guard behind that rule.
    forget(owner);
    let new = run(owner, "instance-db", "tab", sqlite(), false);
    let key = new.key().to_string();

    report(
        &runtime,
        old,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    {
        let sessions = sessions().lock().unwrap();
        let session = &sessions[&key];
        assert!(!session.in_transaction);
        assert_eq!(session.active_runs, 1, "the new run is still counted");
    }
    assert!(state_events(&events).is_empty(), "nothing is published");
    drop(new);
    forget(owner);
}

#[test]
fn manual_commit_sticks_while_a_run_may_open_the_transaction() {
    let owner = Some(Uuid::new_v4());
    let first = run(owner, "db", "tab", sqlite(), true);
    // A page fetch sent before the first Manual commit run reported joins it
    // as Manual commit, so it waits for it like any Manual commit run.
    assert_eq!(
        register(owner, "db", "tab", sqlite(), false)
            .err()
            .as_deref(),
        Some(STATEMENT_RUNNING)
    );
    drop(first);
    forget(owner);
}

#[tokio::test]
async fn session_property_drivers_refuse_overlapping_runs_only_on_the_same_tab() {
    let mut manifest = crate::plugins::driver::test_manifest();
    manifest.capabilities.readonly = true;
    manifest.capabilities.readonly_session_properties = true;
    let driver: Arc<dyn DatabaseDriver> = Arc::new(
        crate::plugins::driver::test_driver_with_manifest(manifest, |_| {
            panic!("registering a tab must not contact the plugin")
        }),
    );
    let owner = Some(Uuid::new_v4());
    let first = run(owner, "db", "tab", driver.clone(), false);
    assert_eq!(
        register(owner, "db", "tab", driver.clone(), false)
            .err()
            .as_deref(),
        Some(STATEMENT_RUNNING)
    );
    let other = run(owner, "db", "other-tab", driver.clone(), false);
    drop(first);
    let retry = run(owner, "db", "tab", driver, false);
    drop((other, retry));
    forget(owner);
}

#[test]
fn open_transactions_counts_a_first_manual_commit_run_in_flight() {
    let owner = Some(Uuid::new_v4());
    let first = run(owner, "flight-db", "tab", sqlite(), true);

    let open = open_transactions(owner, "flight-db");

    assert_eq!(open.len(), 1, "closing the tab now must ask");
    assert_eq!(open[0].pending_statements, 1);
    drop(first);
    forget(owner);
}

#[tokio::test]
async fn ending_a_transaction_waits_for_the_running_statement() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, _) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let driver = manual_commit_driver(calls.clone(), None, false);
    let update = run(owner, "db", "tab", driver.clone(), true);
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    let running = run(owner, "db", "tab", driver, true);

    let error = end_transaction(
        &runtime,
        owner,
        "db",
        "tab",
        TransactionEnd::Rollback,
        Default::default(),
    )
    .await
    .unwrap_err();

    assert_eq!(error, STATEMENT_RUNNING);
    assert!(calls.lock().unwrap().is_empty());
    drop(running);
    forget(owner);
}

#[test]
fn a_count_in_the_tab_holds_off_the_idle_rollback() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "db", "tab", sqlite(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let count = hold_for_read(owner, "db", "tab").unwrap();

    let later = Instant::now() + MANUAL_COMMIT_IDLE_TIMEOUT;
    let session_is_idle = {
        let sessions = sessions().lock().unwrap();
        idle::is_idle(
            &sessions[&key],
            later,
            MANUAL_COMMIT_IDLE_TIMEOUT,
            Some(owner),
        )
    };
    assert!(!session_is_idle);
    assert!(hold_for_read(owner, "db", "no-session").unwrap().is_none());
    drop(count);
    forget(owner);
}

#[test]
fn open_transactions_keeps_a_read_only_transaction_at_nothing_pending() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let read = run(owner, "read-db", "tab", sqlite(), true);
    report(
        &runtime,
        read,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );

    let open = open_transactions(owner, "read-db");

    assert_eq!(open.len(), 1);
    assert_eq!(open[0].pending_statements, 0, "closing it does not ask");
    forget(owner);
}

#[tokio::test]
async fn a_tab_closed_during_a_run_is_released_when_the_run_ends() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let driver = manual_commit_driver(calls.clone(), None, false);
    let running = run(owner, "db", "tab", driver, true);
    let key = running.key().to_string();

    release(&runtime, owner, "db", "tab").await.unwrap();

    assert!(
        calls.lock().unwrap().is_empty(),
        "not before the run pinned"
    );
    assert_eq!(state_events(&events).len(), 1, "the editor sees it closed");
    assert!(open_transactions(owner, "db").is_empty());
    assert_eq!(
        register(owner, "db", "tab", sqlite(), true)
            .err()
            .as_deref(),
        Some(SESSION_CLOSING)
    );

    report(
        &runtime,
        running,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    // Kept, refusing new runs, until the driver released it.
    released(&key).await;
    assert_eq!(*calls.lock().unwrap(), ["release_session"]);
}

#[test]
fn an_aborted_run_in_the_open_transaction_still_counts() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let opened = run(owner, "db", "tab", sqlite(), true);
    let key = opened.key().to_string();
    report(
        &runtime,
        opened,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    let mut write = run(owner, "db", "tab", sqlite(), true);
    write.mark_sent();
    let select = overlapping(&write, true);

    // The later SELECT reports first, then the write is dropped.
    report(
        &runtime,
        select,
        Some(true),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
    drop(write);

    assert_eq!(sessions().lock().unwrap()[&key].pending_statements, 1);
    forget(owner);
}

#[test]
fn a_count_that_returns_counts_as_activity() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "db", "tab", sqlite(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    let count = hold_for_read(owner, "db", "tab").unwrap().unwrap();
    // The count ran for longer than the idle timeout.
    let long_ago = Instant::now() - MANUAL_COMMIT_IDLE_TIMEOUT;
    sessions()
        .lock()
        .unwrap()
        .get_mut(&key)
        .unwrap()
        .last_activity = long_ago;

    drop(count);

    let session_is_idle = {
        let sessions = sessions().lock().unwrap();
        idle::is_idle(
            &sessions[&key],
            Instant::now(),
            MANUAL_COMMIT_IDLE_TIMEOUT,
            Some(owner),
        )
    };
    assert!(!session_is_idle);
    forget(owner);
}

#[tokio::test]
async fn no_operation_starts_while_the_transaction_ends() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "db", "tab", sqlite(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let ending = {
        let mut sessions = sessions().lock().unwrap();
        start_end(&key, sessions.get_mut(&key).unwrap()).unwrap()
    };

    assert_eq!(
        register(owner, "db", "tab", sqlite(), true)
            .err()
            .as_deref(),
        Some(TRANSACTION_ENDING),
        "a statement now could be committed with the transaction"
    );
    assert_eq!(
        hold_for_read(owner, "db", "tab").err().as_deref(),
        Some(TRANSACTION_ENDING)
    );
    drop(ending);
    assert!(register(owner, "db", "tab", sqlite(), true).is_ok());
    forget(owner);
}

#[test]
fn a_count_in_a_committed_tab_is_not_a_pending_change() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "count-db", "tab", sqlite(), true);
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    let commit = run(owner, "count-db", "tab", sqlite(), true);
    report(
        &runtime,
        commit,
        Some(false),
        PendingChange::default(),
        schema_changes::Run::default(),
    );

    let count = hold_for_read(owner, "count-db", "tab").unwrap();
    assert!(
        count.is_some(),
        "the session that held a transaction is kept"
    );

    assert!(open_transactions(owner, "count-db").is_empty());
    drop(count);
    forget(owner);
}

#[test]
fn a_run_joining_a_manual_commit_transaction_runs_in_manual_commit() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let update = run(owner, "db", "tab", sqlite(), true);
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let unflagged = run(owner, "db", "tab", sqlite(), false);

    assert!(
        unflagged.manual_commit(),
        "its statements are classified and counted as Manual commit"
    );
    drop(unflagged);
    forget(owner);
}

#[test]
fn a_long_run_dropped_without_a_report_counts_as_activity() {
    let owner = Some(Uuid::new_v4());
    let mut write = run(owner, "db", "tab", sqlite(), true);
    write.mark_sent();
    let key = write.key().to_string();
    // The run lasted longer than the idle timeout before its request expired.
    let long_ago = Instant::now() - MANUAL_COMMIT_IDLE_TIMEOUT;
    sessions()
        .lock()
        .unwrap()
        .get_mut(&key)
        .unwrap()
        .last_activity = long_ago;

    drop(write);

    let session_is_idle = {
        let sessions = sessions().lock().unwrap();
        idle::is_idle(
            &sessions[&key],
            Instant::now(),
            MANUAL_COMMIT_IDLE_TIMEOUT,
            Some(owner),
        )
    };
    assert!(!session_is_idle, "its changes are not rolled back at once");
    forget(owner);
}

#[test]
fn a_second_manual_commit_run_waits_for_the_first() {
    let owner = Some(Uuid::new_v4());
    let first = run(owner, "db", "tab", sqlite(), true);

    assert_eq!(
        register(owner, "db", "tab", sqlite(), true)
            .err()
            .as_deref(),
        Some(STATEMENT_RUNNING),
        "the two could reach the driver in either order"
    );
    drop(first);
    assert!(register(owner, "db", "tab", sqlite(), true).is_ok());
    forget(owner);
}

#[test]
fn a_manual_commit_run_waits_for_an_auto_commit_run_of_the_tab() {
    let owner = Some(Uuid::new_v4());
    let auto = run(owner, "db", "tab", sqlite(), false);

    assert_eq!(
        register(owner, "db", "tab", sqlite(), true)
            .err()
            .as_deref(),
        Some(STATEMENT_RUNNING),
        "the auto-commit statement could run inside the transaction"
    );
    drop(auto);
    assert!(register(owner, "db", "tab", sqlite(), true).is_ok());
    forget(owner);
}

/// A plugin driver whose `method` says when it starts, then waits until the
/// test lets it finish.
struct HeldCall {
    driver: Arc<dyn DatabaseDriver>,
    entered: tokio::sync::mpsc::UnboundedReceiver<()>,
    finish: std::sync::mpsc::Sender<()>,
}

fn held_release_driver() -> HeldCall {
    held_driver("release_session")
}

fn held_driver(method: &'static str) -> HeldCall {
    let (entered_tx, entered) = tokio::sync::mpsc::unbounded_channel();
    let (finish, finish_rx) = std::sync::mpsc::channel();
    let driver = crate::plugins::driver::test_manual_commit_driver(move |request| {
        if request.method == method {
            let _ = entered_tx.send(());
            let _ = finish_rx.recv();
        }
        Ok(serde_json::json!({ "in_transaction": false }))
    });
    HeldCall {
        driver: Arc::new(driver),
        entered,
        finish,
    }
}

impl HeldCall {
    async fn started(&mut self) {
        tokio::time::timeout(std::time::Duration::from_secs(5), self.entered.recv())
            .await
            .expect("the driver never received the held call");
    }
}

/// Wait until something marked the session of `key` to be released.
async fn marked_for_release(key: &str) {
    let marked = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !sessions()
            .lock()
            .unwrap()
            .get(key)
            .is_some_and(|session| session.release_when_idle)
        {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await;
    assert!(marked.is_ok(), "the session was never marked for release");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_stays_reserved_until_the_driver_released_it() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let mut held = held_release_driver();
    let update = run(owner, "reserved-db", "tab", held.driver.clone(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let releasing = tokio::spawn({
        let runtime = runtime.clone();
        async move { release_provisioned_connection(&runtime, "reserved-db").await }
    });
    held.started().await;

    assert_eq!(
        register(owner, "reserved-db", "tab", held.driver.clone(), true)
            .err()
            .as_deref(),
        Some(SESSION_CLOSING),
        "the old release could end a new transaction"
    );
    held.finish.send(()).unwrap();
    releasing.await.unwrap();
    assert!(!sessions().lock().unwrap().contains_key(&key));
    assert!(register(owner, "reserved-db", "tab", held.driver.clone(), true).is_ok());
    forget(owner);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_release_goes_on_when_its_caller_stops_waiting() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let mut held = held_release_driver();
    let update = run(owner, "dropped-db", "tab", held.driver.clone(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    let closing = tokio::spawn({
        let runtime = runtime.clone();
        async move { release(&runtime, owner, "dropped-db", "tab").await }
    });
    held.started().await;
    // A web request past its deadline drops the call.
    closing.abort();
    let _ = closing.await;
    held.finish.send(()).unwrap();

    released(&key).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn provisioning_waits_for_the_release_of_a_busy_session() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let mut held = held_release_driver();
    let busy = run(owner, "busy-db", "tab", held.driver.clone(), true);
    let key = busy.key().to_string();

    let releasing = tokio::spawn({
        let runtime = runtime.clone();
        async move { release_provisioned_connection(&runtime, "busy-db").await }
    });
    marked_for_release(&key).await;
    assert!(
        !releasing.is_finished(),
        "the run still pins the connection"
    );

    drop(busy);
    held.started().await;
    assert!(
        !releasing.is_finished(),
        "the driver has not released it yet"
    );
    assert_eq!(
        state_events(&events).last().unwrap()["in_transaction"],
        false,
        "the tab is told while its key is still reserved"
    );
    held.finish.send(()).unwrap();
    releasing.await.unwrap();
    assert!(!sessions().lock().unwrap().contains_key(&key));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn provisioning_waits_for_a_release_a_closed_tab_started() {
    let root = tempfile::tempdir().unwrap();
    let (runtime, events) = recording_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let mut held = held_release_driver();
    let update = run(
        owner,
        "provisioning-closing-db",
        "tab",
        held.driver.clone(),
        true,
    );
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    // Another tab of the connection shows when provisioning reached its
    // wait: it is detached just before, and its release returns at once.
    let other = run(owner, "provisioning-closing-db", "other", sqlite(), true);
    let other_key = other.key().to_string();
    report(
        &runtime,
        other,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    let closing = tokio::spawn({
        let runtime = runtime.clone();
        async move { release(&runtime, owner, "provisioning-closing-db", "tab").await }
    });
    held.started().await;

    let mut releasing = tokio::spawn({
        let runtime = runtime.clone();
        async move { release_provisioned_connection(&runtime, "provisioning-closing-db").await }
    });
    released(&other_key).await;
    let other_closed = state_events(&events)
        .iter()
        .any(|event| event["session_id"] == "other" && event["in_transaction"] == false);
    assert!(other_closed, "provisioning detached the other tab");
    let waited = tokio::time::timeout(std::time::Duration::from_millis(100), &mut releasing).await;
    assert!(waited.is_err(), "the plugin still holds the old session");

    held.finish.send(()).unwrap();
    releasing.await.unwrap();
    assert!(!sessions().lock().unwrap().contains_key(&key));
    closing.await.unwrap().unwrap();
}

/// Events that record each closed state, with whether it was published
/// while the session table was locked.
#[derive(Default)]
struct LockWitness {
    closed: Mutex<Vec<(String, bool)>>,
}

impl crate::runtime::events::RuntimeEvents for LockWitness {
    fn emit(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
        if event == "session-transaction-state" && payload["in_transaction"] == false {
            let tab = payload["session_id"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let locked = sessions().try_lock().is_err();
            self.closed.lock().unwrap().push((tab, locked));
        }
        Ok(())
    }
}

#[tokio::test]
async fn closed_states_are_published_while_the_keys_are_reserved() {
    let root = tempfile::tempdir().unwrap();
    let witness = Arc::new(LockWitness::default());
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        witness.clone(),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let owner = Some(Uuid::new_v4());
    for tab in ["closed", "disconnected", "provisioned"] {
        let busy = run(owner, "witness-db", tab, sqlite(), true);
        report(
            &runtime,
            busy,
            Some(true),
            pending_writes(1),
            schema_changes::Run::default(),
        );
    }

    release(&runtime, owner, "witness-db", "closed")
        .await
        .unwrap();
    let detach_one = |tab: &'static str| {
        move |session: &Session| session.owner == owner && session.tab_id == tab
    };
    for mut detached in detach_where(detach_one("disconnected"), Some(&runtime)) {
        detached.release_in_background();
    }
    release_provisioned_connection(&runtime, "witness-db").await;
    // A Commit on a tab with no session reports it closed as well.
    end_transaction(
        &runtime,
        owner,
        "witness-db",
        "none",
        TransactionEnd::Commit,
        Default::default(),
    )
    .await
    .unwrap();

    let closed = witness.closed.lock().unwrap().clone();
    let mut tabs: Vec<&str> = closed.iter().map(|(tab, _)| tab.as_str()).collect();
    tabs.sort_unstable();
    assert_eq!(tabs, ["closed", "disconnected", "none", "provisioned"]);
    assert!(
        closed.iter().all(|(_, locked)| *locked),
        "a state published after the key is free could overtake a new session's: {closed:?}"
    );
    forget(owner);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_commit_is_recorded_when_its_caller_stops_waiting() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let mut held = held_driver("commit_session");
    let update = run(owner, "commit-db", "tab", held.driver.clone(), true);
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );

    // Stands for the permits the web transport admitted the request with.
    let admission = Arc::new(());
    let lease = crate::application::api::RequestLease::new(admission.clone());
    let committing = tokio::spawn({
        let runtime = runtime.clone();
        async move {
            end_transaction(
                &runtime,
                owner,
                "commit-db",
                "tab",
                TransactionEnd::Commit,
                lease,
            )
            .await
        }
    });
    held.started().await;
    // A web request past its deadline drops the call.
    committing.abort();
    let _ = committing.await;
    assert_eq!(
        Arc::strong_count(&admission),
        2,
        "the commit still running keeps its admission"
    );
    held.finish.send(()).unwrap();

    let recorded = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !open_transactions(owner, "commit-db").is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await;
    assert!(recorded.is_ok(), "the commit's outcome is recorded");
    // The task drops its lease just after it publishes the state.
    let released = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while Arc::strong_count(&admission) > 1 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await;
    assert!(released.is_ok(), "and gives its admission back");
    assert!(
        register(owner, "commit-db", "tab", held.driver.clone(), true).is_ok(),
        "the tab takes new runs once the commit ended"
    );
    forget(owner);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_idle_rollback_leaves_a_closing_tab_to_its_release() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let mut held = held_release_driver();
    let update = run(owner, "idle-closing-db", "tab", held.driver.clone(), true);
    let key = update.key().to_string();
    report(
        &runtime,
        update,
        Some(true),
        pending_writes(1),
        schema_changes::Run::default(),
    );
    sessions()
        .lock()
        .unwrap()
        .get_mut(&key)
        .unwrap()
        .last_activity = Instant::now() - MANUAL_COMMIT_IDLE_TIMEOUT;

    let closing = tokio::spawn({
        let runtime = runtime.clone();
        async move { release(&runtime, owner, "idle-closing-db", "tab").await }
    });
    held.started().await;

    let idle = idle::is_idle(
        &sessions().lock().unwrap()[&key],
        Instant::now(),
        MANUAL_COMMIT_IDLE_TIMEOUT,
        Some(owner),
    );
    assert!(!idle, "its release already ends the transaction");
    held.finish.send(()).unwrap();
    closing.await.unwrap().unwrap();
}

/// Finish a run of the tab that crossed no transaction boundary, and say
/// whether `schema-changed` is due.
fn settle_schema_change(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: &str,
    ran_ddl: bool,
    in_transaction: Option<bool>,
) -> bool {
    let run = run(owner, connection_id, tab_id, sqlite(), false);
    operation::finish(run, finished(in_transaction, ran_ddl), |_| {})
}

fn finished(in_transaction: Option<bool>, ran_ddl: bool) -> Outcome {
    Outcome {
        in_transaction,
        change: PendingChange::default(),
        activity: true,
        schema: schema_changes::Run::changed(ran_ddl),
    }
}

/// A tab session with a run in flight, which the test keeps until it ends.
fn tab_session(connection_id: &str) -> (Option<Uuid>, String, SessionOperation) {
    let owner = Some(Uuid::new_v4());
    let held = run(owner, connection_id, "tab", sqlite(), false);
    (owner, "tab".to_string(), held)
}

#[test]
fn committed_ddl_is_announced_when_the_transaction_ends() {
    let (owner, tab, _held) = tab_session("commit-db");
    // BEGIN, then CREATE TABLE inside the transaction, then COMMIT.
    assert!(!settle_schema_change(
        owner,
        "commit-db",
        &tab,
        false,
        Some(true)
    ));
    assert!(
        !settle_schema_change(owner, "commit-db", &tab, true, Some(true)),
        "another connection cannot see the table yet"
    );
    assert!(
        settle_schema_change(owner, "commit-db", &tab, false, Some(false)),
        "the commit makes the table visible"
    );
    assert!(
        !settle_schema_change(owner, "commit-db", &tab, false, Some(false)),
        "announced once, not on every later run"
    );
    take_matching(owner, Some("commit-db"), None);
}

#[test]
fn rolled_back_ddl_still_refreshes_so_no_ghost_table_stays() {
    let (owner, tab, _held) = tab_session("rollback-db");
    // BEGIN, CREATE TABLE, ROLLBACK: the host sees the same flags as a commit.
    assert!(!settle_schema_change(
        owner,
        "rollback-db",
        &tab,
        true,
        Some(true)
    ));
    assert!(
        settle_schema_change(owner, "rollback-db", &tab, false, Some(false)),
        "the refresh reads the catalogue, which no longer holds the table"
    );
    take_matching(owner, Some("rollback-db"), None);
}

#[test]
fn a_failed_run_that_ends_the_transaction_releases_the_held_change() {
    let (owner, tab, _held) = tab_session("failed-db");
    assert!(!settle_schema_change(
        owner,
        "failed-db",
        &tab,
        true,
        Some(true)
    ));
    // The next statement fails and the driver rolls the transaction back:
    // the failure path reports ran_ddl = false, in_transaction = false.
    assert!(settle_schema_change(
        owner,
        "failed-db",
        &tab,
        false,
        Some(false)
    ));
    take_matching(owner, Some("failed-db"), None);
}

#[test]
fn pending_changes_belong_to_their_own_tab() {
    let owner = Some(Uuid::new_v4());
    let _first = run(owner, "tabs-db", "first", sqlite(), false);
    let _second = run(owner, "tabs-db", "second", sqlite(), false);
    assert!(!settle_schema_change(
        owner,
        "tabs-db",
        "first",
        true,
        Some(true)
    ));
    assert!(
        !settle_schema_change(owner, "tabs-db", "second", false, Some(false)),
        "a commit in another tab does not release this tab's change"
    );
    assert!(settle_schema_change(
        owner,
        "tabs-db",
        "first",
        false,
        Some(false)
    ));
    take_matching(owner, Some("tabs-db"), None);
}

#[test]
fn a_run_whose_session_is_gone_is_announced_at_once() {
    let owner = Some(Uuid::new_v4());
    let ddl = run(owner, "gone-db", "tab", sqlite(), false);
    forget(owner);
    assert!(operation::finish(ddl, finished(Some(true), true), |_| {}));
}

#[test]
fn an_unknown_state_keeps_the_change_of_a_manual_commit_transaction_held() {
    let owner = Some(Uuid::new_v4());
    let ddl = run(owner, "probe-db", "tab", sqlite(), true);
    assert!(!operation::finish(ddl, finished(Some(true), true), |_| {}));
    let failed = run(owner, "probe-db", "tab", sqlite(), true);
    assert!(
        !operation::finish(failed, finished(None, false), |_| {}),
        "the transaction is taken as still open, as the editor shows it"
    );
    let commit = end_operation(owner, "probe-db");
    assert!(operation::finish(
        commit,
        finished(Some(false), false),
        |_| {}
    ));
    forget(owner);
}

#[test]
fn a_late_report_from_an_ended_transaction_is_announced_at_once() {
    let (owner, tab, _held) = tab_session("late-db");
    assert!(!settle_schema_change(
        owner,
        "late-db",
        &tab,
        false,
        Some(true)
    ));
    // CREATE TABLE and COMMIT overlap; the COMMIT reports first.
    let ddl = run(owner, "late-db", &tab, sqlite(), false);
    let commit = overlapping(&ddl, false);
    assert!(!operation::finish(
        commit,
        finished(Some(false), false),
        |_| {}
    ));
    assert!(
        operation::finish(ddl, finished(Some(true), true), |_| {}),
        "the transaction it ran in has ended, so the table is visible"
    );
    assert!(
        !settle_schema_change(owner, "late-db", &tab, false, Some(false)),
        "nothing stays held for a transaction that ended"
    );
    take_matching(owner, Some("late-db"), None);
}

#[test]
fn a_late_report_in_the_open_transaction_stays_held() {
    let (owner, tab, _held) = tab_session("late-open-db");
    assert!(!settle_schema_change(
        owner,
        "late-open-db",
        &tab,
        false,
        Some(true)
    ));
    let ddl = run(owner, "late-open-db", &tab, sqlite(), false);
    let select = overlapping(&ddl, false);
    assert!(!operation::finish(
        select,
        finished(Some(true), false),
        |_| {}
    ));
    assert!(!operation::finish(ddl, finished(Some(true), true), |_| {}));
    assert!(
        settle_schema_change(owner, "late-open-db", &tab, false, Some(false)),
        "the commit releases the late change"
    );
    take_matching(owner, Some("late-open-db"), None);
}

#[test]
fn a_late_report_outside_a_transaction_is_announced_at_once() {
    let owner = Some(Uuid::new_v4());
    // CREATE TABLE and BEGIN overlap in Auto mode; the BEGIN reports first.
    let ddl = run(owner, "late-auto-db", "tab", sqlite(), false);
    let begin = overlapping(&ddl, false);
    assert!(!operation::finish(
        begin,
        finished(Some(true), false),
        |_| {}
    ));
    assert!(
        operation::finish(ddl, finished(Some(false), true), |_| {}),
        "the table was committed before the transaction began"
    );
    let commit = end_operation(owner, "late-auto-db");
    assert!(
        !operation::finish(commit, finished(Some(false), false), |_| {}),
        "the new transaction held nothing"
    );
    forget(owner);
}

#[test]
fn a_late_commit_releases_the_change_it_committed() {
    let owner = Some(Uuid::new_v4());
    // BEGIN, then CREATE TABLE held in the transaction, in Auto mode.
    let begin = run(owner, "late-commit-db", "tab", sqlite(), false);
    assert!(!operation::finish(
        begin,
        finished(Some(true), false),
        |_| {}
    ));
    let ddl = run(owner, "late-commit-db", "tab", sqlite(), false);
    assert!(!operation::finish(ddl, finished(Some(true), true), |_| {}));
    // COMMIT and a new BEGIN overlap; the BEGIN reports first.
    let commit = run(owner, "late-commit-db", "tab", sqlite(), false);
    let next = overlapping(&commit, false);
    assert!(!operation::finish(
        next,
        finished(Some(true), false),
        |_| {}
    ));
    let ended = Outcome {
        schema: schema_changes::Run {
            crossed_boundary: true,
            ..schema_changes::Run::changed(false)
        },
        ..finished(Some(false), false)
    };
    assert!(
        operation::finish(commit, ended, |_| {}),
        "the COMMIT made the table visible"
    );
    forget(owner);
}

/// Start a Commit or a Rollback on the tab session.
fn end_operation(owner: Option<Uuid>, connection_id: &str) -> SessionOperation {
    let key = key(owner, connection_id, "tab");
    let mut sessions = sessions().lock().unwrap();
    start_end(&key, sessions.get_mut(&key).unwrap()).unwrap()
}

#[test]
fn ending_the_transaction_from_the_editor_releases_the_held_change() {
    let owner = Some(Uuid::new_v4());
    let ddl = run(owner, "end-db", "tab", sqlite(), true);
    assert!(!operation::finish(ddl, finished(Some(true), true), |_| {}));
    let commit = end_operation(owner, "end-db");
    assert!(
        operation::finish(commit, finished(Some(false), false), |_| {}),
        "Commit or Rollback lets the Explorer refresh"
    );
    forget(owner);
}

#[test]
fn a_commit_that_ends_while_the_tab_closes_still_releases_the_held_change() {
    let owner = Some(Uuid::new_v4());
    let ddl = run(owner, "closing-db", "tab", sqlite(), true);
    assert!(!operation::finish(ddl, finished(Some(true), true), |_| {}));
    let commit = end_operation(owner, "closing-db");
    let key = key(owner, "closing-db", "tab");
    sessions()
        .lock()
        .unwrap()
        .get_mut(&key)
        .unwrap()
        .release_when_idle = true;
    let mut published = false;
    let announced = operation::finish(commit, finished(Some(false), false), |_| published = true);
    assert!(announced, "the committed table is visible to the Explorer");
    assert!(!published, "the closed tab is not told a state");
    forget(owner);
}

/// Report that `run` left the tab's transaction open, or not.
fn report_state(runtime: &RuntimeContext, run: SessionOperation, in_transaction: bool) {
    report(
        runtime,
        run,
        Some(in_transaction),
        PendingChange::default(),
        schema_changes::Run::default(),
    );
}

#[test]
fn a_cancelled_run_stops_counting_as_busy() {
    let owner = Some(Uuid::new_v4());
    let running = run(owner, "cancel-db", "tab", sqlite(), false);
    let key = running.key().to_string();
    assert!(connection_busy(owner, "cancel-db"));
    assert!(connection_has_active_run(owner, "cancel-db"));
    drop(running);
    assert!(!connection_busy(owner, "cancel-db"));
    assert!(!sessions().lock().unwrap().contains_key(&key));
}

#[test]
fn a_run_without_a_tab_counts_until_it_ends() {
    let owner = Some(Uuid::new_v4());
    let running = begin_connection_run(owner, "untabbed-db");
    assert!(connection_has_active_run(owner, "untabbed-db"));
    drop(running);
    assert!(!connection_busy(owner, "untabbed-db"));
}

#[test]
fn an_open_transaction_keeps_the_connection_busy() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    report_state(&runtime, run(owner, "held-db", "tab", sqlite(), true), true);
    assert!(connection_busy(owner, "held-db"));
    assert!(!connection_has_active_run(owner, "held-db"));
    forget(owner);
}

#[tokio::test]
async fn a_web_rollback_keeps_another_windows_session() {
    use crate::application::read_only::{scope, Caller};
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Uuid::new_v4();
    let open_in = |window: &'static str, tab: &'static str| {
        let runtime = runtime.clone();
        scope(Caller::web(owner, window), async move {
            let run = run(Some(owner), "window-db", tab, sqlite(), true);
            let key = run.key().to_string();
            report_state(&runtime, run, true);
            key
        })
    };
    let left = open_in("left", "tab-left").await;
    let right = open_in("right", "tab-right").await;
    rollback_connection(
        &runtime,
        Some(owner),
        "window-db",
        Some(&format!("web:{owner}:left")),
    )
    .await;
    {
        let sessions = sessions().lock().unwrap();
        assert!(!sessions.contains_key(&left));
        assert!(sessions.contains_key(&right));
    }
    forget(Some(owner));
}

#[tokio::test]
async fn a_transaction_the_driver_ended_stops_holding_the_connection() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    let calls = Arc::new(Mutex::new(Vec::new()));
    let open = manual_commit_driver(calls.clone(), None, true);
    report_state(&runtime, run(owner, "probe-db", "open", open, true), true);
    let ended = manual_commit_driver(calls, None, false);
    report_state(&runtime, run(owner, "probe-db", "ended", ended, true), true);

    refresh_held_transactions(&runtime, owner, "probe-db").await;

    let open = open_transactions(owner, "probe-db");
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].session_id, "open");
    forget(owner);
}

#[test]
fn a_probe_does_not_end_a_newer_transaction() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    report_state(
        &runtime,
        run(owner, "probe-race-db", "tab", sqlite(), true),
        true,
    );
    let key = key(owner, "probe-race-db", "tab");
    let (probe, _) = start_probe(&key, |_| true).unwrap();
    // A run reports a transaction while the driver answers the probe.
    report_state(
        &runtime,
        run(owner, "probe-race-db", "tab", sqlite(), true),
        true,
    );
    let ended = Outcome {
        in_transaction: Some(false),
        change: PendingChange::default(),
        activity: false,
        schema: Default::default(),
    };
    finish_and_publish(&runtime, probe, ended, |_| {});
    assert!(connection_busy(owner, "probe-race-db"));
    forget(owner);
}

#[test]
fn a_probe_in_flight_does_not_block_commit() {
    let root = tempfile::tempdir().unwrap();
    let runtime = noop_runtime(&root);
    let owner = Some(Uuid::new_v4());
    report_state(
        &runtime,
        run(owner, "probe-commit-db", "tab", sqlite(), true),
        true,
    );
    let key = key(owner, "probe-commit-db", "tab");
    let (probe, _) = start_probe(&key, |_| true).unwrap();
    assert!(!connection_has_active_run(owner, "probe-commit-db"));
    let commit = end_operation(owner, "probe-commit-db");
    drop(commit);
    drop(probe);
    forget(owner);
}

#[test]
fn a_late_ddl_report_in_a_newer_transaction_stays_held() {
    let owner = Some(Uuid::new_v4());
    // Auto mode: a COMMIT and a `BEGIN; CREATE TABLE` batch overlap, the
    // COMMIT ends the transaction first and a SELECT then reports the new one.
    let begin = run(owner, "newer-db", "tab", sqlite(), false);
    assert!(!operation::finish(
        begin,
        finished(Some(true), false),
        |_| {}
    ));
    let commit = run(owner, "newer-db", "tab", sqlite(), false);
    let batch = overlapping(&commit, false);
    let select = overlapping(&commit, false);
    assert!(!operation::finish(
        commit,
        finished(Some(false), false),
        |_| {}
    ));
    assert!(!operation::finish(
        select,
        finished(Some(true), false),
        |_| {}
    ));
    assert!(
        !operation::finish(batch, finished(Some(true), true), |_| {}),
        "the table may not be visible yet"
    );
    let end = end_operation(owner, "newer-db");
    assert!(
        operation::finish(end, finished(Some(false), false), |_| {}),
        "ending the transaction announces it"
    );
    forget(owner);
}
