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
    assert!(!cache.set_if_epoch(
        Some(s1),
        "conn-1",
        epoch_before_disconnect,
        "stale-after-disconnect".to_string()
    ));
    assert_eq!(cache.get(Some(s1), "conn-1"), None);

    let epoch_before_update = cache.epoch(Some(s1), "conn-1");
    cache.remove_all_sessions("conn-1");
    assert!(!cache.set_if_epoch(
        Some(s1),
        "conn-1",
        epoch_before_update,
        "stale-after-update".to_string()
    ));

    let valid_epoch = cache.epoch(Some(s1), "conn-1");
    assert!(cache.set_if_epoch(
        Some(s1),
        "conn-1",
        valid_epoch,
        "live-s1-c1".to_string()
    ));
    cache.set(Some(s1), "conn-2", "live-s1-c2".to_string());
    cache.set(Some(s2), "conn-1", "live-s2-c1".to_string());
    cache.set(None, "conn-1", "live-desktop".to_string());

    let epoch_before_session_clear = cache.epoch(Some(s1), "conn-3");
    cache.remove_session(s1);
    assert_eq!(cache.get(Some(s1), "conn-1"), None);
    assert_eq!(cache.get(Some(s1), "conn-2"), None);
    assert!(!cache.set_if_epoch(
        Some(s1),
        "conn-3",
        epoch_before_session_clear,
        "stale-after-session-clear".to_string()
    ));
    assert_eq!(cache.get(Some(s2), "conn-1").as_deref(), Some("live-s2-c1"));
    assert_eq!(cache.get(None, "conn-1").as_deref(), Some("live-desktop"));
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
