use super::*;

#[test]
fn a_run_targets_the_schema_override_or_the_connection_database() {
    let params = ConnectionParams {
        database: crate::models::DatabaseSelection::Single("app".to_string()),
        ..Default::default()
    };
    assert_eq!(run_database(&params, None), "app");
    assert_eq!(run_database(&params, Some("reports")), "reports");
}

#[test]
fn a_connection_is_pinned_only_for_a_tab_with_an_open_transaction() {
    assert_eq!(handoff(Some(true), true), Handoff::Pin);
    assert_eq!(handoff(Some(true), false), Handoff::Discard);
    assert_eq!(handoff(Some(false), true), Handoff::ReturnToPool);
    assert_eq!(handoff(Some(false), false), Handoff::ReturnToPool);
    assert_eq!(handoff(None, true), Handoff::Close);
    assert_eq!(handoff(None, false), Handoff::Close);
}

#[tokio::test]
async fn dropping_the_caller_requests_a_stop() {
    let (running, receiver) = tokio::sync::watch::channel(());
    let mut stop = Stop(receiver);
    assert!(!stop.requested());

    drop(running);

    assert!(stop.requested());
    tokio::time::timeout(std::time::Duration::from_secs(1), stop.wait())
        .await
        .expect("waiting ends once the caller is gone");
}
