use super::*;
use crate::drivers::driver_trait::DriverCapabilities;

#[test]
fn manual_commit_capability_is_opt_in_and_legacy_manifests_keep_their_wire_shape() {
    let caps: DriverCapabilities = serde_json::from_value(json!({
        "schemas":false, "views":false, "routines":false, "file_based":false,
    }))
    .unwrap();
    assert!(!caps.manual_commit);
    assert!(serde_json::to_value(&caps)
        .unwrap()
        .get("manual_commit")
        .is_none());

    let declared: DriverCapabilities = serde_json::from_value(json!({
        "schemas":false, "views":false, "routines":false, "file_based":false,
        "manual_commit": true,
    }))
    .unwrap();
    assert!(declared.manual_commit);
}

#[tokio::test]
async fn manual_commit_runs_ask_the_plugin_to_hold_the_transaction() {
    let driver = test_driver(|rpc| {
        assert_eq!(rpc.params["session_id"], "tab");
        assert_eq!(rpc.params["manual_commit"], true);
        match rpc.method.as_str() {
            "execute_query" => json!({
                "result": {"columns":[],"rows":[],"affected_rows":1},
                "in_transaction": true,
            }),
            "execute_query_batch" => json!({
                "results": [{"result":{"columns":[],"rows":[],"affected_rows":1},"error":null,"execution_time_ms":1.0}],
                "in_transaction": true,
            }),
            other => panic!("unexpected {other}"),
        }
    });
    let session = Some(QuerySession {
        id: "tab",
        manual_commit: true,
    });
    let params = ConnectionParams::default();

    let (_, in_transaction) = driver
        .execute_query_in_session(&params, "UPDATE t SET a = 1", None, 1, None, session)
        .await
        .unwrap();
    assert!(in_transaction);
    let (_, in_transaction) = driver
        .execute_batch_in_session(
            &params,
            &["UPDATE t SET a = 1".to_string()],
            None,
            1,
            None,
            session,
            None,
        )
        .await
        .unwrap();
    assert!(in_transaction);
    plugin_session_states().lock().unwrap().remove("tab");
}

#[tokio::test]
async fn auto_commit_runs_send_the_request_plugins_always_received() {
    let driver = test_driver(|rpc| {
        assert_eq!(rpc.params["session_id"], "auto-tab");
        assert!(
            rpc.params.get("manual_commit").is_none(),
            "an auto-commit request must not change for plugins without the capability"
        );
        json!({"columns":[],"rows":[],"affected_rows":0})
    });
    driver
        .execute_query_in_session(
            &ConnectionParams::default(),
            "SELECT 1",
            None,
            1,
            None,
            Some(QuerySession::auto_commit("auto-tab")),
        )
        .await
        .unwrap();
    plugin_session_states().lock().unwrap().remove("auto-tab");
}

#[tokio::test]
async fn commit_and_rollback_call_their_rpc_and_close_the_cached_state() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let recorded = calls.clone();
    let mut driver = test_driver(move |rpc| {
        assert_eq!(rpc.params["session_id"], "commit-tab");
        recorded.lock().unwrap().push(rpc.method);
        json!({"in_transaction": false})
    });
    driver.manifest.capabilities.manual_commit = true;

    remember_session_state(Some("commit-tab"), true);
    driver.commit_session("commit-tab").await.unwrap();
    assert_eq!(
        plugin_session_states().lock().unwrap().get("commit-tab"),
        Some(&false)
    );
    remember_session_state(Some("commit-tab"), true);
    driver.rollback_session("commit-tab").await.unwrap();

    assert_eq!(
        *calls.lock().unwrap(),
        ["commit_session", "rollback_session"]
    );
    plugin_session_states().lock().unwrap().remove("commit-tab");
}

#[tokio::test]
async fn a_failed_commit_keeps_the_cached_state_for_the_probe() {
    let mut driver = test_driver_result(|_| Err("deferred constraint violated".to_string()));
    driver.manifest.capabilities.manual_commit = true;
    remember_session_state(Some("failed-commit-tab"), true);

    let error = driver
        .commit_session("failed-commit-tab")
        .await
        .unwrap_err();

    assert!(error.contains("deferred constraint violated"), "{error}");
    assert_eq!(
        plugin_session_states()
            .lock()
            .unwrap()
            .remove("failed-commit-tab"),
        Some(true)
    );
}

#[tokio::test]
async fn an_end_the_plugin_does_not_confirm_is_a_failure() {
    let mut driver = test_driver(|_| json!({}));
    driver.manifest.capabilities.manual_commit = true;
    remember_session_state(Some("unconfirmed-tab"), true);

    let error = driver
        .rollback_session("unconfirmed-tab")
        .await
        .unwrap_err();

    assert!(error.contains("did not confirm"), "{error}");
    assert_eq!(
        plugin_session_states()
            .lock()
            .unwrap()
            .remove("unconfirmed-tab"),
        Some(true),
        "the host asks the plugin for the real state"
    );
}

#[tokio::test]
async fn ending_a_transaction_needs_the_capability() {
    let driver = test_driver(|rpc| panic!("{} must not reach the plugin", rpc.method));
    assert_eq!(
        driver.commit_session("tab").await.unwrap_err(),
        MANUAL_COMMIT_UNSUPPORTED
    );
    assert_eq!(
        driver.rollback_session("tab").await.unwrap_err(),
        MANUAL_COMMIT_UNSUPPORTED
    );
}

#[tokio::test]
async fn a_manual_commit_batch_never_falls_back_to_runs_outside_the_session() {
    let driver = test_driver_detailed(|rpc| {
        assert_eq!(
            rpc.method, "execute_query_batch",
            "no statement may run outside the session"
        );
        Err(PluginCallError::Remote(crate::plugins::rpc::JsonRpcError {
            code: -32601,
            message: "Method not found".into(),
        }))
    });
    let session = Some(QuerySession {
        id: "no-batch-tab",
        manual_commit: true,
    });

    let error = driver
        .execute_batch_in_session(
            &ConnectionParams::default(),
            &["UPDATE t SET a = 1".to_string()],
            None,
            1,
            None,
            session,
            None,
        )
        .await
        .unwrap_err();

    assert_eq!(error, MANUAL_COMMIT_NEEDS_BATCH);
}

#[tokio::test]
async fn a_manual_commit_reply_without_its_transaction_state_is_an_error() {
    // A plugin that ignored `manual_commit` answers with the bare result.
    let driver = test_driver(|_| json!({"columns":[],"rows":[],"affected_rows":1}));
    let session = Some(QuerySession {
        id: "bare-reply-tab",
        manual_commit: true,
    });

    let error = driver
        .execute_query_in_session(
            &ConnectionParams::default(),
            "UPDATE t SET a = 1",
            None,
            1,
            None,
            session,
        )
        .await
        .unwrap_err();

    assert_eq!(error, MANUAL_COMMIT_UNREPORTED);
}

#[tokio::test]
async fn a_manual_commit_reply_needs_a_boolean_transaction_state() {
    let driver =
        test_driver(|_| json!({"result": {"columns":[],"rows":[]}, "in_transaction": null}));
    let session = Some(QuerySession {
        id: "null-state-tab",
        manual_commit: true,
    });

    let error = driver
        .execute_query_in_session(
            &ConnectionParams::default(),
            "UPDATE t SET a = 1",
            None,
            1,
            None,
            session,
        )
        .await
        .unwrap_err();

    assert_eq!(error, MANUAL_COMMIT_UNREPORTED);
}

fn manual_update(id: &str) -> Option<QuerySession<'_>> {
    Some(QuerySession {
        id,
        manual_commit: true,
    })
}

async fn run_update(driver: &RpcDriver, session: Option<QuerySession<'_>>) -> Result<(), String> {
    driver
        .execute_query_in_session(
            &ConnectionParams::default(),
            "UPDATE t SET a = 1",
            None,
            1,
            None,
            session,
        )
        .await
        .map(|_| ())
}

#[tokio::test]
async fn a_run_without_a_reply_leaves_no_older_state_for_a_failed_probe() {
    let driver = test_manual_commit_driver(|_| Err("connection lost".to_string()));
    remember_session_state(Some("stale-state-tab"), false);

    assert!(run_update(&driver, manual_update("stale-state-tab"))
        .await
        .is_err());
    let state = driver.session_in_transaction("stale-state-tab").await;

    assert_eq!(
        state, None,
        "the state cached before the run is not the answer"
    );
}

#[tokio::test]
async fn a_failed_probe_falls_back_on_the_state_of_the_failed_statement() {
    let driver = test_manual_commit_driver(|rpc| match rpc.method.as_str() {
        "execute_query" => Ok(json!({"error": "duplicate key", "in_transaction": true})),
        _ => Err("connection lost".to_string()),
    });
    let session = Some(QuerySession::auto_commit("error-state-tab"));

    assert!(run_update(&driver, session).await.is_err());
    let state = driver.session_in_transaction("error-state-tab").await;

    assert_eq!(state, Some(true));
    plugin_session_states()
        .lock()
        .unwrap()
        .remove("error-state-tab");
}

#[tokio::test]
async fn a_manual_commit_reply_needs_the_session_aware_envelope() {
    // A flat result that happens to carry the field is still a plugin that
    // ignored `manual_commit`.
    let driver =
        test_driver(|_| json!({"columns":[],"rows":[],"affected_rows":1,"in_transaction":true}));

    let error = run_update(&driver, manual_update("flat-reply-tab"))
        .await
        .unwrap_err();

    assert_eq!(error, MANUAL_COMMIT_UNREPORTED);
}

#[test]
fn remember_session_state_preserves_open_transactions_at_capacity() {
    let prefix = format!("cap-test-{}-", ulid::Ulid::new());
    let live_key = format!("{prefix}live-tx");
    let non_tx_keys: Vec<String> = (0..MAX_PLUGIN_SESSION_STATES)
        .map(|i| format!("{prefix}idle-{i}"))
        .collect();

    remember_session_state(Some(&live_key), true);
    for key in &non_tx_keys {
        remember_session_state(Some(key), false);
    }

    // Inserting past MAX_PLUGIN_SESSION_STATES evicts idle (false) entries
    // while keeping live open-transaction (true) entries intact.
    let extra_key = format!("{prefix}extra");
    remember_session_state(Some(&extra_key), false);

    {
        let mut states = plugin_session_states().lock().unwrap();
        assert_eq!(
            states.get(&live_key).copied(),
            Some(true),
            "live open-transaction state must not be wiped when map reaches capacity"
        );
        assert_eq!(states.get(&extra_key).copied(), Some(false));
        states.remove(&live_key);
        states.remove(&extra_key);
        for key in &non_tx_keys {
            states.remove(key);
        }
    }
}
