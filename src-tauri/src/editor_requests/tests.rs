use super::*;
use tempfile::tempdir;

fn request(query: &str) -> EditorRequest {
    EditorRequest {
        id: uuid::Uuid::new_v4().to_string(),
        connection_id: "conn-1".to_string(),
        database: None,
        query: query.to_string(),
        title: None,
        run: true,
        read_only: true,
    }
}

#[test]
fn hands_out_each_request_once() {
    let base = tempdir().unwrap();
    let sent = request("SELECT 1");
    write_request_in(base.path(), &sent).unwrap();

    let claimed = claim_requests_in(base.path(), REQUEST_TTL).unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].request, sent);
    // The editor must stop before the MCP side does.
    assert!(claimed[0].remaining_ms <= (REQUEST_TTL - ANSWER_MARGIN).as_millis() as u64);
    assert!(claim_requests_in(base.path(), REQUEST_TTL)
        .unwrap()
        .is_empty());
}

#[test]
fn discards_expired_requests() {
    let base = tempdir().unwrap();
    write_request_in(base.path(), &request("SELECT 1")).unwrap();
    std::thread::sleep(Duration::from_millis(20));

    assert!(claim_requests_in(base.path(), Duration::from_millis(1))
        .unwrap()
        .is_empty());
    assert_eq!(
        fs::read_dir(requests_dir_in(base.path())).unwrap().count(),
        0
    );
}

#[test]
fn a_web_server_does_not_count_as_the_app() {
    let base = tempdir().unwrap();
    crate::heartbeat::write_now_in(base.path()).unwrap();
    assert!(!app_is_alive_in(base.path()));
    crate::heartbeat::write_now_in(&requests_dir_in(base.path())).unwrap();
    assert!(app_is_alive_in(base.path()));
}

#[test]
fn claims_nothing_without_a_directory() {
    let base = tempdir().unwrap();
    assert!(claim_requests_in(base.path(), REQUEST_TTL)
        .unwrap()
        .is_empty());
}

#[test]
fn rejects_an_outcome_id_that_is_not_a_uuid() {
    let base = tempdir().unwrap();
    let outcome = EditorRequestOutcome {
        id: "../config".to_string(),
        error: None,
    };
    assert!(write_outcome_in(base.path(), &outcome).is_err());
}

#[tokio::test]
async fn reports_the_answer_of_the_app() {
    let base = tempdir().unwrap();
    for (error, expected) in [
        (None, WaitOutcome::Opened),
        (
            Some("refused".to_string()),
            WaitOutcome::Failed("refused".to_string()),
        ),
    ] {
        let sent = request("SELECT 1");
        write_request_in(base.path(), &sent).unwrap();
        claim_requests_in(base.path(), REQUEST_TTL).unwrap();
        let outcome = EditorRequestOutcome {
            id: sent.id.clone(),
            error,
        };
        write_outcome_in(base.path(), &outcome).unwrap();
        let result = wait_for_outcome_in(base.path(), &sent.id, REQUEST_TTL, || true).await;
        assert_eq!(result, expected);
    }
}

#[tokio::test]
async fn withdraws_the_request_when_it_gives_up() {
    let base = tempdir().unwrap();
    for (alive, expected) in [
        (true, WaitOutcome::TimedOut),
        (false, WaitOutcome::HostUnavailable),
    ] {
        let sent = request("SELECT 1");
        write_request_in(base.path(), &sent).unwrap();
        let result = wait_for_outcome_in(base.path(), &sent.id, Duration::ZERO, || alive).await;
        assert_eq!(result, expected);
        assert!(claim_requests_in(base.path(), REQUEST_TTL)
            .unwrap()
            .is_empty());
    }
}

#[tokio::test]
async fn keeps_waiting_for_a_request_the_app_already_took() {
    let base = tempdir().unwrap();
    let sent = request("SELECT 1");
    write_request_in(base.path(), &sent).unwrap();
    assert_eq!(
        claim_requests_in(base.path(), REQUEST_TTL).unwrap().len(),
        1
    );

    // The app looks gone, but it could still open the query.
    let wait = wait_for_outcome_in(base.path(), &sent.id, REQUEST_TTL, || false);
    let answer = async {
        tokio::time::sleep(POLL_INTERVAL * 2).await;
        let outcome = EditorRequestOutcome {
            id: sent.id.clone(),
            error: None,
        };
        write_outcome_in(base.path(), &outcome).unwrap();
    };
    let (result, ()) = tokio::join!(wait, answer);
    assert_eq!(result, WaitOutcome::Opened);
}

#[cfg(unix)]
#[test]
fn request_files_are_private() {
    use std::os::unix::fs::PermissionsExt;
    let base = tempdir().unwrap();
    let sent = request("SELECT 1");
    write_request_in(base.path(), &sent).unwrap();

    let path = file_in(base.path(), &sent.id, REQUEST_SUFFIX);
    let mode = fs::metadata(path).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
}
