use super::*;

#[cfg(unix)]
#[tokio::test]
async fn aborted_before_dispatch_does_not_reach_the_plugin() {
    let dir = tempfile::tempdir().unwrap();
    let (process, log) = silent_recording_plugin(dir.path()).await;
    {
        let mut call = Box::pin(process.send_request(
            "execute_query",
            json!({"query":"UPDATE items SET n=1"}),
            None,
        ));
        assert!(futures::poll!(call.as_mut()).is_pending());
    }
    let lines = wait_for_lines(&log, 1, Duration::from_millis(300)).await;
    process.shutdown().await;
    assert!(
        lines.is_empty(),
        "aborted queued work must not be sent: {lines:?}"
    );
}

/// Spawns a plugin that never answers and records every stdin line in a file.
/// fd 3 keeps the stdout pipe open, otherwise the host sees EOF and treats
/// the plugin as exited.
#[cfg(unix)]
async fn silent_recording_plugin(dir: &std::path::Path) -> (PluginProcess, PathBuf) {
    let log = dir.join("stdin.log");
    let script = dir.join("plugin.sh");
    std::fs::write(&script, format!("exec 3>&1 cat > '{}'\n", log.display())).unwrap();
    let process = PluginProcess::new("test-plugin".to_string(), script, Some("/bin/sh".into()))
        .await
        .expect("spawn sh");
    (process, log)
}

#[cfg(unix)]
async fn wait_for_lines(log: &std::path::Path, count: usize, within: Duration) -> Vec<Value> {
    let deadline = tokio::time::Instant::now() + within;
    loop {
        let lines: Vec<Value> = std::fs::read_to_string(log)
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        if lines.len() >= count || tokio::time::Instant::now() >= deadline {
            return lines;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[cfg(unix)]
#[tokio::test]
async fn timed_out_call_sends_a_cancel_notification_for_its_id() {
    let dir = tempfile::tempdir().unwrap();
    let (process, log) = silent_recording_plugin(dir.path()).await;

    let error = process
        .send_request(
            "execute_query",
            json!({ "query": "SELECT pg_sleep(330)" }),
            Some(Duration::from_millis(100)),
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("timed out"));

    let lines = wait_for_lines(&log, 2, Duration::from_secs(5)).await;
    process.shutdown().await;

    assert_eq!(lines.len(), 2, "expected request + cancel, got {lines:?}");
    assert_eq!(lines[0]["method"], "execute_query");
    let id = lines[0]["id"].as_u64().unwrap();
    assert_eq!(
        lines[1],
        json!({ "jsonrpc": "2.0", "method": "cancel", "params": { "id": id } })
    );
}

#[cfg(unix)]
#[tokio::test]
async fn call_without_timeout_never_sends_a_cancel() {
    let dir = tempfile::tempdir().unwrap();
    let (process, log) = silent_recording_plugin(dir.path()).await;
    let process = Arc::new(process);

    let call = tokio::spawn({
        let process = process.clone();
        async move {
            process
                .send_request("execute_query", json!({ "query": "SELECT 1" }), None)
                .await
        }
    });

    let lines = wait_for_lines(&log, 1, Duration::from_secs(5)).await;
    let lines_later = wait_for_lines(&log, 2, Duration::from_millis(300)).await;
    assert!(!call.is_finished(), "an unlimited call must keep waiting");
    call.abort();
    process.shutdown().await;

    assert_eq!(lines.len(), 1);
    assert_eq!(
        lines_later.len(),
        1,
        "no cancel expected, got {lines_later:?}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_allows_an_inflight_plugin_response() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("requests.log");
    let script = dir.path().join("respond.sh");
    std::fs::write(
        &script,
        format!(
            r#"read -r request
printf '%s\n' "$request" > '{}'
sleep 0.2
printf '%s\n' '{{"jsonrpc":"2.0","id":1,"result":{{"ok":true}}}}'
exec cat >/dev/null
"#,
            log.display(),
        ),
    )
    .unwrap();

    let process = Arc::new(
        PluginProcess::new("test-plugin".to_string(), script, Some("/bin/sh".into()))
            .await
            .expect("spawn responsive plugin"),
    );

    let call = tokio::spawn({
        let process = process.clone();
        async move { process.send_request("execute_query", json!({}), None).await }
    });
    let received = wait_for_lines(&log, 1, Duration::from_secs(5)).await;
    assert_eq!(
        received.len(),
        1,
        "plugin must receive the call before shutdown"
    );

    process.shutdown().await;
    assert_eq!(call.await.unwrap().unwrap(), json!({"ok": true}));
    assert!(process
        .send_request("execute_query", json!({}), None)
        .await
        .unwrap_err()
        .to_string()
        .contains("shutting down"));
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_bounds_a_hung_plugin_and_reports_a_specific_error() {
    let dir = tempfile::tempdir().unwrap();
    let (process, log) = silent_recording_plugin(dir.path()).await;
    let process = Arc::new(process);
    let call = tokio::spawn({
        let process = process.clone();
        async move { process.send_request("execute_query", json!({}), None).await }
    });
    let received = wait_for_lines(&log, 1, Duration::from_secs(5)).await;
    assert_eq!(
        received.len(),
        1,
        "plugin must receive the call before shutdown"
    );

    let started = std::time::Instant::now();
    let shutdown = tokio::spawn({
        let process = process.clone();
        async move { process.shutdown().await }
    });
    // Check that the request gate closes at the beginning of shutdown,
    // while the original in-flight call is still inside its grace period.
    tokio::time::timeout(Duration::from_secs(1), async {
        while process.accepting_calls.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("shutdown must stop new work promptly");
    let new_error = process
        .send_request("execute_query", json!({}), None)
        .await
        .unwrap_err()
        .to_string();
    assert!(
        new_error.contains("shutting down"),
        "new RPC must be rejected during drain: {new_error}"
    );

    shutdown.await.unwrap();
    assert!(
        started.elapsed()
            < crate::plugins::shutdown_grace::DEFAULT_PLUGIN_SHUTDOWN_GRACE
                + Duration::from_secs(2)
    );
    let error = call.await.unwrap().unwrap_err().to_string();
    assert!(error.contains("shutdown grace period"), "got {error}");
}

#[cfg(unix)]
#[tokio::test]
async fn configured_zero_grace_still_bounds_shutdown_and_reports_a_specific_error() {
    crate::plugins::shutdown_grace::apply_config(&crate::config::AppConfig {
        plugin_shutdown_grace_seconds: Some(0),
        ..crate::config::AppConfig::default()
    });

    let dir = tempfile::tempdir().unwrap();
    let (process, log) = silent_recording_plugin(dir.path()).await;
    let process = Arc::new(process);
    let call = tokio::spawn({
        let process = process.clone();
        async move { process.send_request("execute_query", json!({}), None).await }
    });
    let received = wait_for_lines(&log, 1, Duration::from_secs(5)).await;
    assert_eq!(
        received.len(),
        1,
        "plugin must receive the call before shutdown"
    );

    let started = std::time::Instant::now();
    let shutdown = tokio::spawn({
        let process = process.clone();
        async move { process.shutdown().await }
    });
    shutdown.await.unwrap();
    assert!(
        started.elapsed()
            < Duration::from_secs(
                crate::plugins::shutdown_grace::MIN_PLUGIN_SHUTDOWN_GRACE_SECS as u64,
            ) + Duration::from_secs(2)
    );
    let error = call.await.unwrap().unwrap_err().to_string();
    assert!(error.contains("shutdown grace period"), "got {error}");

    crate::plugins::shutdown_grace::apply_config(&crate::config::AppConfig::default());
}

#[cfg(unix)]
#[tokio::test]
async fn a_cancelled_background_query_is_reported_as_unconfirmed() {
    use crate::commands::TransactionalCancelSignal;
    use crate::drivers::cancellable::{Cancellable, CancellableQuery};

    let dir = tempfile::tempdir().unwrap();
    let (process, log) = silent_recording_plugin(dir.path()).await;
    let driver = RpcDriver {
        process: Arc::new(process),
        ..test_driver(|_| json!(null))
    };
    let params = ConnectionParams::default();
    let query = CancellableQuery {
        params: &params,
        query: "SELECT pg_sleep(330)",
        limit: Some(10),
        schema: None,
        read_only: true,
    };
    let cancel = TransactionalCancelSignal::new();
    let (outcome, ()) = tokio::join!(driver.execute_cancellable(query, &cancel), async {
        wait_for_lines(&log, 1, Duration::from_secs(5)).await;
        cancel.cancel();
    });
    let lines = wait_for_lines(&log, 2, Duration::from_secs(5)).await;
    driver.process.shutdown().await;

    assert!(
        matches!(outcome, Ok(Cancellable::Unconfirmed(_))),
        "{outcome:?}"
    );
    assert_eq!(lines.len(), 2, "expected request + cancel, got {lines:?}");
    assert_eq!(lines[0]["params"]["query"], "SELECT pg_sleep(330)");
    assert_eq!(lines[0]["params"]["limit"], 10);
    assert_eq!(lines[1]["method"], "cancel");
    assert_eq!(lines[1]["params"]["id"], lines[0]["id"]);
}

/// A large reply arrives in parts. Another request sent in between must not
/// lose the part that is already here.
#[cfg(unix)]
#[tokio::test]
async fn a_reply_that_arrives_in_parts_survives_another_request() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("plugin.sh");
    std::fs::write(
        &script,
        r#"read -r first
printf '{"jsonrpc":"2.0","id":1,"result":"one '
read -r second
printf 'piece"}\n{"jsonrpc":"2.0","id":2,"result":"two"}\n'
read -r end
"#,
    )
    .unwrap();
    let process = PluginProcess::new("test-plugin".to_string(), script, Some("/bin/sh".into()))
        .await
        .expect("spawn sh");
    let wait = Some(Duration::from_secs(5));
    let (first, second) = tokio::join!(process.send_request("read_rows", json!({}), wait), async {
        // The first part of the reply is read by now.
        tokio::time::sleep(Duration::from_millis(300)).await;
        process.send_request("read_rows", json!({}), wait).await
    });
    process.shutdown().await;
    assert_eq!(second.unwrap(), json!("two"));
    assert_eq!(first.unwrap(), json!("one piece"));
}
