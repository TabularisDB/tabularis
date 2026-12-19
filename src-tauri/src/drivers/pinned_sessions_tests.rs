use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Counts the connections discarded, per test.
struct Fake(&'static AtomicUsize);

impl PinnedConnection for Fake {
    async fn discard(self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn a_second_run_for_the_same_session_waits_for_the_first() {
    static SESSIONS: PinnedSessions<Fake> = PinnedSessions::new("test");
    let first = SESSIONS.lock("same").await;
    let second = tokio::spawn(async { drop(SESSIONS.lock("same").await) });

    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!second.is_finished(), "the overlapping run waits");

    drop(first);
    tokio::time::timeout(Duration::from_secs(1), second)
        .await
        .expect("the second run goes on once the first ends")
        .unwrap();
}

#[tokio::test]
async fn different_sessions_do_not_block_each_other() {
    static SESSIONS: PinnedSessions<Fake> = PinnedSessions::new("test");
    let _a = SESSIONS.lock("a").await;
    tokio::time::timeout(Duration::from_secs(1), SESSIONS.lock("b"))
        .await
        .expect("another session does not wait");
}

#[tokio::test]
async fn releasing_discards_the_pinned_connection() {
    static SESSIONS: PinnedSessions<Fake> = PinnedSessions::new("test");
    static DISCARDED: AtomicUsize = AtomicUsize::new(0);
    SESSIONS
        .lock("tab")
        .await
        .pin(Fake(&DISCARDED), "db".to_string());
    assert!(SESSIONS.is_pinned("tab").await);

    SESSIONS.release("tab").await;

    assert_eq!(DISCARDED.load(Ordering::SeqCst), 1);
    assert!(!SESSIONS.is_pinned("tab").await);
}

#[tokio::test]
async fn the_sweep_discards_only_sessions_idle_too_long() {
    static SESSIONS: PinnedSessions<Fake> = PinnedSessions::new("test");
    static DISCARDED: AtomicUsize = AtomicUsize::new(0);
    SESSIONS
        .lock("idle")
        .await
        .pin(Fake(&DISCARDED), "db".to_string());

    SESSIONS.sweep_idle(Duration::from_secs(60)).await;
    assert!(SESSIONS.is_pinned("idle").await, "not idle long enough yet");

    SESSIONS.sweep_idle(Duration::ZERO).await;
    assert_eq!(DISCARDED.load(Ordering::SeqCst), 1);
    assert!(!SESSIONS.is_pinned("idle").await);
}

#[tokio::test]
async fn the_sweep_keeps_a_session_a_run_holds() {
    static SESSIONS: PinnedSessions<Fake> = PinnedSessions::new("test");
    static DISCARDED: AtomicUsize = AtomicUsize::new(0);
    let mut held = SESSIONS.lock("held").await;
    held.pin(Fake(&DISCARDED), "db".to_string());

    SESSIONS.sweep_idle(Duration::ZERO).await;

    assert_eq!(DISCARDED.load(Ordering::SeqCst), 0);
    assert!(held.conn_mut().is_some());
}

#[tokio::test]
async fn release_all_skips_a_session_a_run_holds() {
    static SESSIONS: PinnedSessions<Fake> = PinnedSessions::new("test");
    static DISCARDED: AtomicUsize = AtomicUsize::new(0);
    SESSIONS
        .lock("idle")
        .await
        .pin(Fake(&DISCARDED), "db".to_string());
    let mut busy = SESSIONS.lock("busy").await;
    busy.pin(Fake(&DISCARDED), "db".to_string());

    SESSIONS.release_all().await;

    assert_eq!(DISCARDED.load(Ordering::SeqCst), 1);
    assert!(busy.conn_mut().is_some(), "its run still owns it");
}

#[tokio::test]
async fn release_all_keeps_the_slot_of_a_run_waiting_for_it() {
    static SESSIONS: PinnedSessions<Fake> = PinnedSessions::new("test");
    static DISCARDED: AtomicUsize = AtomicUsize::new(0);
    SESSIONS
        .lock("tab")
        .await
        .pin(Fake(&DISCARDED), "db".to_string());
    // What `lock` holds between finding the slot and locking it.
    let waiting = SESSIONS.slots().lock().await.get("tab").cloned();

    SESSIONS.release_all().await;

    assert_eq!(DISCARDED.load(Ordering::SeqCst), 1);
    assert!(
        SESSIONS.slots().lock().await.contains_key("tab"),
        "the run pins into a slot the store still tracks"
    );
    drop(waiting);
}

/// A connection the server has closed.
struct Closed(&'static AtomicUsize);

impl PinnedConnection for Closed {
    async fn discard(self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }

    fn hung_up(&mut self) -> bool {
        true
    }
}

#[tokio::test]
async fn a_connection_the_server_closed_holds_no_transaction() {
    static SESSIONS: PinnedSessions<Closed> = PinnedSessions::new("test");
    static DISCARDED: AtomicUsize = AtomicUsize::new(0);
    SESSIONS
        .lock("tab")
        .await
        .pin(Closed(&DISCARDED), "db".to_string());

    assert!(!SESSIONS.is_pinned("tab").await);
    assert_eq!(DISCARDED.load(Ordering::SeqCst), 1, "it is let go");
}

#[test]
fn a_run_on_another_database_than_the_transaction_is_refused() {
    assert!(check_pinned_database(None, "a", "run").is_ok());
    assert!(check_pinned_database(Some("a"), "a", "run").is_ok());
    let error = check_pinned_database(Some("a"), "b", "export").unwrap_err();
    assert!(error.contains("\"a\"") && error.contains("cannot export on database \"b\""));
}
