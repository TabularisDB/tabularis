use super::*;
use crate::heartbeat::is_alive_in;

#[tokio::test]
async fn stopping_removes_the_heartbeat() {
    let dir = tempfile::tempdir().unwrap();
    let mut heartbeat = EditorHeartbeat::default();
    heartbeat.start(dir.path().to_path_buf());
    assert!(is_alive_in(dir.path()));

    heartbeat.stop(dir.path()).unwrap();
    assert!(!is_alive_in(dir.path()));
}

#[tokio::test]
async fn a_watcher_that_is_ready_after_the_exit_began_does_not_look_alive() {
    let dir = tempfile::tempdir().unwrap();
    let mut heartbeat = EditorHeartbeat::default();
    heartbeat.stop(dir.path()).unwrap();
    heartbeat.start(dir.path().to_path_buf());
    assert!(!is_alive_in(dir.path()));
}
