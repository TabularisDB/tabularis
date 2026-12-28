use super::*;
use std::cell::Cell;

#[tokio::test]
async fn a_query_cancelled_before_it_starts_never_runs() {
    let cancel = TransactionalCancelSignal::new();
    cancel.cancel();
    let ran = Cell::new(false);
    let outcome = drop_on_cancel(&cancel, async {
        ran.set(true);
        Ok(())
    })
    .await;
    assert_eq!(outcome, Ok(Cancellable::Stopped));
    assert!(!ran.get());
}

#[tokio::test]
async fn a_dropped_query_is_not_reported_as_stopped() {
    let cancel = TransactionalCancelSignal::new();
    let query = std::future::pending::<Result<(), String>>();
    let (outcome, ()) = tokio::join!(drop_on_cancel(&cancel, query), async { cancel.cancel() });
    assert!(
        matches!(outcome, Ok(Cancellable::Unconfirmed(_))),
        "{outcome:?}"
    );
}

#[tokio::test]
async fn a_query_left_alone_keeps_its_result_and_its_error() {
    let cancel = TransactionalCancelSignal::new();
    let outcome = drop_on_cancel(&cancel, async { Ok(7) }).await;
    assert_eq!(outcome, Ok(Cancellable::Finished(7)));
    let outcome = drop_on_cancel(&cancel, async { Err::<(), _>("no such table".to_string()) });
    assert_eq!(outcome.await, Err("no such table".to_string()));
}
