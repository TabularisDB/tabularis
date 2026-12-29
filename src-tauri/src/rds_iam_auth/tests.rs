use super::runner::run_token_command;
use super::*;
use crate::runtime::events::RuntimeEvents;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use uuid::Uuid;

#[test]
fn build_args_includes_required_and_optional_flags() {
    let args = build_generate_token_args(&TokenCommandParams {
        host: " mydb.rds.amazonaws.com ".to_string(),
        port: 3306,
        username: " human-kuba ".to_string(),
        region: Some(" eu-central-1 ".to_string()),
        profile: Some(" rds ".to_string()),
    })
    .unwrap();
    assert_eq!(
        args,
        vec![
            "rds",
            "generate-db-auth-token",
            "--hostname",
            "mydb.rds.amazonaws.com",
            "--port",
            "3306",
            "--username",
            "human-kuba",
            "--region",
            "eu-central-1",
            "--profile",
            "rds",
        ]
    );
}

#[test]
fn build_args_omits_blank_profile_and_region() {
    let args = build_generate_token_args(&TokenCommandParams {
        host: "mydb.rds.amazonaws.com".to_string(),
        port: 3306,
        username: "human-kuba".to_string(),
        region: Some("   ".to_string()),
        profile: None,
    })
    .unwrap();
    assert_eq!(
        args,
        vec![
            "rds",
            "generate-db-auth-token",
            "--hostname",
            "mydb.rds.amazonaws.com",
            "--port",
            "3306",
            "--username",
            "human-kuba",
        ]
    );
}

#[test]
fn build_args_rejects_missing_host_or_username() {
    let err = build_generate_token_args(&TokenCommandParams {
        host: " ".to_string(),
        port: 3306,
        username: "user".to_string(),
        region: None,
        profile: None,
    })
    .unwrap_err();
    assert!(err.contains("host"));

    let err = build_generate_token_args(&TokenCommandParams {
        host: "db.example.com".to_string(),
        port: 3306,
        username: "".to_string(),
        region: None,
        profile: None,
    })
    .unwrap_err();
    assert!(err.contains("username"));
}

#[test]
fn classify_failure_recognizes_common_aws_errors() {
    assert!(classify_failure("You must specify a region.").is_some());
    assert!(classify_failure("The config profile (rds) could not be found").is_some());
    assert!(classify_failure("An error occurred (AccessDenied): MultiFactorAuthentication failed").is_some());
    assert!(classify_failure("Unable to locate credentials").is_some());
    assert!(classify_failure("something completely unrelated").is_none());
}

#[test]
fn token_cache_isolates_sessions_and_clears_all() {
    let cache = RdsIamTokenCache::default();
    let s1 = Some(Uuid::new_v4());
    let s2 = Some(Uuid::new_v4());

    cache.set(None, "conn-1", "desktop-tok".to_string());
    cache.set(s1, "conn-1", "web-1-tok".to_string());
    cache.set(s2, "conn-1", "web-2-tok".to_string());

    assert_eq!(cache.get(None, "conn-1").as_deref(), Some("desktop-tok"));
    assert_eq!(cache.get(s1, "conn-1").as_deref(), Some("web-1-tok"));
    assert_eq!(cache.get(s2, "conn-1").as_deref(), Some("web-2-tok"));

    cache.remove(s1, "conn-1");
    assert_eq!(cache.get(s1, "conn-1"), None);
    assert_eq!(cache.get(s2, "conn-1").as_deref(), Some("web-2-tok"));

    cache.remove_all_sessions("conn-1");
    assert_eq!(cache.get(None, "conn-1"), None);
    assert_eq!(cache.get(s2, "conn-1"), None);
}

#[test]
fn token_cache_session_eviction_and_epoch_guard() {
    let cache = RdsIamTokenCache::default();
    let s1 = Uuid::new_v4();
    let s2 = Uuid::new_v4();

    // Epoch check prevents publishing after a concurrent disconnect/update/session clear.
    let epoch_before_disconnect = cache.epoch(Some(s1), "conn-1");
    cache.remove(Some(s1), "conn-1");
    assert_eq!(
        cache.set_if_epoch(
            Some(s1),
            "conn-1",
            epoch_before_disconnect,
            "stale-after-disconnect".to_string()
        ),
        PublishOutcome::Rejected
    );
    assert_eq!(cache.get(Some(s1), "conn-1"), None);

    let epoch_before_update = cache.epoch(Some(s1), "conn-1");
    cache.remove_all_sessions("conn-1");
    assert_eq!(
        cache.set_if_epoch(
            Some(s1),
            "conn-1",
            epoch_before_update,
            "stale-after-update".to_string()
        ),
        PublishOutcome::Rejected
    );

    let valid_epoch = cache.epoch(Some(s1), "conn-1");
    assert_eq!(
        cache.set_if_epoch(
            Some(s1),
            "conn-1",
            valid_epoch,
            "live-s1-c1".to_string()
        ),
        PublishOutcome::Published {
            displaced_token: None
        }
    );
    cache.set(Some(s1), "conn-2", "live-s1-c2".to_string());
    cache.set(Some(s2), "conn-1", "live-s2-c1".to_string());
    cache.set(None, "conn-1", "live-desktop".to_string());

    let epoch_before_session_clear = cache.epoch(Some(s1), "conn-3");
    cache.remove_session(s1);
    assert_eq!(cache.get(Some(s1), "conn-1"), None);
    assert_eq!(cache.get(Some(s1), "conn-2"), None);
    assert_eq!(
        cache.set_if_epoch(
            Some(s1),
            "conn-3",
            epoch_before_session_clear,
            "stale-after-session-clear".to_string()
        ),
        PublishOutcome::Rejected
    );
    assert_eq!(cache.get(Some(s2), "conn-1").as_deref(), Some("live-s2-c1"));
    assert_eq!(cache.get(None, "conn-1").as_deref(), Some("live-desktop"));
}

#[test]
fn token_cache_lookup_tracks_ttl_and_refreshes_with_singleflight() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;

    let cache = Arc::new(RdsIamTokenCache::default());
    let now = Instant::now();
    cache.set_at(None, "conn-1", "tok-1".to_string(), now);

    assert_eq!(
        cache.lookup_at(None, "conn-1", now + Duration::from_secs(60), RDS_IAM_TOKEN_TTL),
        TokenLookup::Fresh("tok-1".to_string())
    );
    assert_eq!(
        cache.lookup_at(None, "conn-1", now + RDS_IAM_TOKEN_TTL, RDS_IAM_TOKEN_TTL),
        TokenLookup::Expired("tok-1".to_string())
    );

    // Seed an already-expired token and run concurrent refreshes: producer must
    // execute once and the displaced token must be reported for pool retirement.
    let expired_at = Instant::now() - RDS_IAM_TOKEN_TTL - Duration::from_secs(5);
    cache.set_at(None, "conn-refresh", "old-token".to_string(), expired_at);

    let producer_calls = Arc::new(AtomicUsize::new(0));
    let retired = Arc::new(Mutex::new(Vec::new()));

    let handles: Vec<_> = (0..4)
        .map(|_| {
            let cache = cache.clone();
            let calls = producer_calls.clone();
            let retired = retired.clone();
            thread::spawn(move || {
                resolve_or_refresh_cached_token(
                    &cache,
                    None,
                    "conn-refresh",
                    true,
                    || {
                        calls.fetch_add(1, Ordering::SeqCst);
                        thread::sleep(Duration::from_millis(40));
                        Ok("fresh-token".to_string())
                    },
                    |old| retired.lock().unwrap().push(old),
                )
            })
        })
        .collect();

    for handle in handles {
        assert_eq!(handle.join().unwrap().unwrap(), "fresh-token");
    }
    assert_eq!(producer_calls.load(Ordering::SeqCst), 1);
    assert_eq!(*retired.lock().unwrap(), vec!["old-token".to_string()]);
}

#[test]
fn non_interactive_refresh_keeps_stale_token_and_backs_off_on_error() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Instant;

    let cache = RdsIamTokenCache::default();
    let t0 = Instant::now();
    cache.set_at(None, "conn-bg", "stale-tok".to_string(), t0);

    let t_expired = t0 + RDS_IAM_TOKEN_TTL + Duration::from_secs(5);
    let calls = AtomicUsize::new(0);

    // First non-interactive failure returns the stale token and records backoff.
    let token = resolve_or_refresh_cached_token_at(
        &cache,
        None,
        "conn-bg",
        false,
        t_expired,
        RDS_IAM_TOKEN_TTL,
        SILENT_REFRESH_BACKOFF,
        || {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("MFA required".to_string())
        },
        |_| panic!("must not retire when refresh failed"),
    )
    .unwrap();
    assert_eq!(token, "stale-tok");
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // Within SILENT_REFRESH_BACKOFF, another non-interactive call skips the producer.
    let token = resolve_or_refresh_cached_token_at(
        &cache,
        None,
        "conn-bg",
        false,
        t_expired + Duration::from_secs(10),
        RDS_IAM_TOKEN_TTL,
        SILENT_REFRESH_BACKOFF,
        || {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("should not run during backoff".to_string())
        },
        |_| panic!("must not retire during backoff"),
    )
    .unwrap();
    assert_eq!(token, "stale-tok");
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // An interactive caller (`allow_mfa_prompt = true`) bypasses the silent
    // backoff and publishes the fresh token, clearing rotation/backoff state.
    let mut retired = Vec::new();
    let fresh = resolve_or_refresh_cached_token_at(
        &cache,
        None,
        "conn-bg",
        true,
        t_expired + Duration::from_secs(15),
        RDS_IAM_TOKEN_TTL,
        SILENT_REFRESH_BACKOFF,
        || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok("fresh-tok".to_string())
        },
        |old| retired.push(old),
    )
    .unwrap();
    assert_eq!(fresh, "fresh-tok");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert_eq!(retired, vec!["stale-tok".to_string()]);
}

#[test]
fn refresh_rejects_publication_after_concurrent_disconnect_and_tracks_pool_retirement() {
    use std::time::Instant;

    let cache = RdsIamTokenCache::default();
    let t0 = Instant::now();
    cache.set_at(None, "conn-disc", "old-tok".to_string(), t0);

    // Disconnect during token production must prevent republishing.
    let err = resolve_or_refresh_cached_token_at(
        &cache,
        None,
        "conn-disc",
        true,
        t0 + RDS_IAM_TOKEN_TTL + Duration::from_secs(1),
        RDS_IAM_TOKEN_TTL,
        SILENT_REFRESH_BACKOFF,
        || {
            cache.remove(None, "conn-disc");
            Ok("late-tok".to_string())
        },
        |_| panic!("rejected publication must not retire pools"),
    )
    .unwrap_err();
    assert!(err.contains("disconnected"));
    assert_eq!(cache.get(None, "conn-disc"), None);

    // Rotation state records the displaced token and tracks whether an active
    // pool was actually retired before health check consumes it.
    cache.set_at(None, "conn-rot", "tok-a".to_string(), t0);
    let epoch = cache.epoch(None, "conn-rot");
    assert_eq!(
        cache.set_if_epoch_at(
            None,
            "conn-rot",
            epoch,
            "tok-b".to_string(),
            t0 + RDS_IAM_TOKEN_TTL
        ),
        PublishOutcome::Published {
            displaced_token: Some("tok-a".to_string()),
        }
    );
    assert_eq!(
        cache.peek_rotated_from(None, "conn-rot", "tok-b").as_deref(),
        Some("tok-a")
    );
    cache.mark_retired_old_pool("conn-rot", "tok-a");
    assert!(cache.take_retired_old_pool(None, "conn-rot", "tok-b"));
    assert_eq!(cache.peek_rotated_from(None, "conn-rot", "tok-b"), None);
    assert!(!cache.take_retired_old_pool(None, "conn-rot", "tok-b"));
}

#[test]
fn iam_token_inputs_and_pool_build_settings_classify_edits_precisely() {
    use crate::models::{ConnectionParams, DatabaseSelection};

    let base = ConnectionParams {
        driver: "mysql".to_string(),
        host: Some("rds.example.com".to_string()),
        port: Some(3306),
        username: Some("human-kuba".to_string()),
        database: DatabaseSelection::Single("app".to_string()),
        use_iam_auth: Some(true),
        iam_auto_generate_token: Some(true),
        iam_aws_profile: Some("rds".to_string()),
        iam_aws_region: Some("eu-central-1".to_string()),
        iam_prompt_mfa: Some(true),
        ..Default::default()
    };

    // Changing database selection or query timeout changes neither IAM token
    // inputs nor pool-build key settings (rename/metadata-only stays intact).
    let mut metadata_only = base.clone();
    metadata_only.database = DatabaseSelection::Multiple(vec!["app".into(), "analytics".into()]);
    metadata_only.query_timeout_secs = Some(60);
    assert!(!iam_token_inputs_changed(&base, &metadata_only));
    assert!(!iam_pool_build_settings_changed(&base, &metadata_only));

    // Changing connect timeout, startup script, SSL mode, or read_only keeps
    // the cached token valid but changes the pool key so old pools must close.
    let mut timeout_changed = base.clone();
    timeout_changed.connect_timeout_secs = Some(20);
    assert!(!iam_token_inputs_changed(&base, &timeout_changed));
    assert!(iam_pool_build_settings_changed(&base, &timeout_changed));

    let mut startup_changed = base.clone();
    startup_changed.startup_script = Some("SET time_zone = '+00:00';".to_string());
    assert!(!iam_token_inputs_changed(&base, &startup_changed));
    assert!(iam_pool_build_settings_changed(&base, &startup_changed));

    let mut ssl_changed = base.clone();
    ssl_changed.ssl_mode = Some("verify_ca".to_string());
    assert!(!iam_token_inputs_changed(&base, &ssl_changed));
    assert!(iam_pool_build_settings_changed(&base, &ssl_changed));

    let mut readonly_changed = base.clone();
    readonly_changed.read_only = true;
    assert!(!iam_token_inputs_changed(&base, &readonly_changed));
    assert!(iam_pool_build_settings_changed(&base, &readonly_changed));

    // Changing host, port, username, profile, region, or MFA toggle changes IAM inputs.
    let mut host_changed = base.clone();
    host_changed.host = Some("other.rds.amazonaws.com".to_string());
    assert!(iam_token_inputs_changed(&base, &host_changed));

    let mut profile_changed = base.clone();
    profile_changed.iam_aws_profile = Some("prod".to_string());
    assert!(iam_token_inputs_changed(&base, &profile_changed));

    let mut region_changed = base.clone();
    region_changed.iam_aws_region = Some("us-east-1".to_string());
    assert!(iam_token_inputs_changed(&base, &region_changed));

    let mut user_changed = base.clone();
    user_changed.username = Some("other-user".to_string());
    assert!(iam_token_inputs_changed(&base, &user_changed));

    let mut disabled = base.clone();
    disabled.iam_auto_generate_token = None;
    assert!(iam_token_inputs_changed(&base, &disabled));
}

#[cfg(unix)]
#[test]
fn run_token_command_reads_mfa_from_stdin_and_trims_newline() {
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "IFS= read -r code; printf 'tok-%s\\n' \"$code\""]);
    let token = run_token_command(cmd, Some("482917"), Duration::from_secs(5), |e| {
        e.to_string()
    })
    .unwrap();
    assert_eq!(token, "tok-482917");
}

#[cfg(unix)]
#[test]
fn run_token_command_ignores_broken_pipe_when_stdin_unused() {
    // Simulates AWS CLI using cached STS credentials without reading stdin.
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "printf 'cached-rds-token\\r\\n'"]);
    let token = run_token_command(cmd, Some("123456"), Duration::from_secs(5), |e| {
        e.to_string()
    })
    .unwrap();
    assert_eq!(token, "cached-rds-token");
}

#[cfg(unix)]
#[test]
fn run_token_command_reports_stderr_and_rejects_empty_stdout() {
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "echo 'You must specify a region.' >&2; exit 255"]);
    let err = run_token_command(cmd, None, Duration::from_secs(5), |e| e.to_string()).unwrap_err();
    assert!(err.contains("AWS Region"));
    assert!(err.contains("You must specify a region."));

    let mut empty = Command::new("/bin/sh");
    empty.args(["-c", "printf '\\n'"]);
    let err = run_token_command(empty, None, Duration::from_secs(5), |e| e.to_string()).unwrap_err();
    assert!(err.contains("empty RDS auth token"));
}

#[cfg(unix)]
#[test]
fn run_token_command_enforces_timeout() {
    let mut cmd = Command::new("/bin/sh");
    cmd.args(["-c", "sleep 10"]);
    let err =
        run_token_command(cmd, None, Duration::from_millis(200), |e| e.to_string()).unwrap_err();
    assert!(err.contains("timed out"));
}

#[derive(Default)]
struct RecordingEvents {
    events: Mutex<Vec<(Option<Uuid>, String, serde_json::Value)>>,
}

impl RuntimeEvents for RecordingEvents {
    fn emit(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
        self.events
            .lock()
            .unwrap()
            .push((None, event.to_string(), payload));
        Ok(())
    }

    fn emit_to(
        &self,
        session_id: Uuid,
        event: &str,
        payload: serde_json::Value,
    ) -> Result<(), String> {
        self.events
            .lock()
            .unwrap()
            .push((Some(session_id), event.to_string(), payload));
        Ok(())
    }
}

#[test]
fn prompt_roundtrip_and_session_enforcement() {
    let events = Arc::new(RecordingEvents::default());
    let session = Some(Uuid::new_v4());
    let wrong_session = Some(Uuid::new_v4());
    let events_for_thread = events.clone();

    let handle = thread::spawn(move || {
        request_mfa_code(
            events_for_thread,
            session,
            "prod-mysql",
            Some("rds"),
            Duration::from_secs(5),
        )
    });

    let request_id = loop {
        let recorded = events.events.lock().unwrap();
        if let Some((target, name, payload)) = recorded.first() {
            assert_eq!(*target, session);
            assert_eq!(name, REQUEST_EVENT);
            assert_eq!(payload["connectionName"], "prod-mysql");
            assert_eq!(payload["awsProfile"], "rds");
            break payload["id"].as_u64().unwrap();
        }
        drop(recorded);
        thread::sleep(Duration::from_millis(10));
    };

    // Wrong session cannot answer another session's prompt.
    assert!(respond_mfa_prompt_for_session(wrong_session, request_id, Some("999999".into())).is_err());

    // Correct session delivers the code and emits a dismiss event for any other windows.
    respond_mfa_prompt_for_session(session, request_id, Some(" 654321 ".into())).unwrap();
    assert_eq!(handle.join().unwrap().unwrap(), "654321");

    let recorded = events.events.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[1].0, session);
    assert_eq!(recorded[1].1, DISMISS_EVENT);
    assert_eq!(recorded[1].2, serde_json::json!(request_id));
}

#[test]
fn prompt_timeout_emits_dismiss() {
    let events = Arc::new(RecordingEvents::default());
    let err = request_mfa_code(
        events.clone(),
        None,
        "prod-mysql",
        None,
        Duration::from_millis(80),
    )
    .unwrap_err();
    assert!(err.contains("Timed out"));

    let recorded = events.events.lock().unwrap();
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0].1, REQUEST_EVENT);
    assert_eq!(recorded[1].1, DISMISS_EVENT);
    assert_eq!(recorded[1].2, recorded[0].2["id"]);
}
