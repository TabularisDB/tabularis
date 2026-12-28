use super::*;

fn statement(effect: TransactionEffect, is_read: bool, succeeded: bool) -> StatementOutcome {
    StatementOutcome {
        effect,
        is_read,
        succeeded,
    }
}

fn read() -> StatementOutcome {
    statement(TransactionEffect::None, true, true)
}

fn write() -> StatementOutcome {
    statement(TransactionEffect::None, false, true)
}

#[test]
fn successful_reads_leave_nothing_to_commit() {
    let change = PendingChange::of([read(), read()]);
    assert_eq!(change.apply(0, true), 0);
}

#[test]
fn writes_and_failures_wait_for_a_commit() {
    let failed_read = statement(TransactionEffect::None, true, false);
    let change = PendingChange::of([write(), read(), failed_read]);
    assert_eq!(change.apply(0, true), 2);
    assert_eq!(change.apply(3, true), 5, "adds to the earlier runs");
}

#[test]
fn transaction_control_statements_are_not_counted() {
    let begin = statement(TransactionEffect::Opens, false, true);
    let change = PendingChange::of([begin, write()]);
    assert_eq!(change.apply(0, true), 1);
}

#[test]
fn a_statement_that_ends_the_transaction_drops_earlier_ones() {
    let commit = statement(TransactionEffect::Closes, false, true);
    let change = PendingChange::of([write(), commit, write()]);
    assert_eq!(
        change.apply(4, true),
        1,
        "only the write after COMMIT waits"
    );

    let chain = statement(TransactionEffect::Chains, false, true);
    assert_eq!(PendingChange::of([write(), chain]).apply(2, true), 0);
}

#[test]
fn a_commit_that_failed_or_never_ran_keeps_the_earlier_statements() {
    let failed_commit = statement(TransactionEffect::Closes, false, false);
    let change = PendingChange::of([write(), failed_commit]);
    assert_eq!(
        change.apply(2, true),
        3,
        "the driver still holds the transaction"
    );
    assert_eq!(
        change.apply(2, false),
        0,
        "the driver ended it (PostgreSQL rolls back): nothing waits"
    );
}

#[test]
fn a_transaction_the_driver_reports_closed_has_nothing_pending() {
    // An implicit commit (MySQL DDL) or a rolled back transaction: no
    // keyword shows it, the driver's state does.
    assert_eq!(PendingChange::of([write(), write()]).apply(3, false), 0);
}

#[test]
fn an_empty_run_keeps_the_count() {
    assert_eq!(PendingChange::of([]).apply(2, true), 2);
}

#[test]
fn a_late_report_keeps_the_writes_after_its_commit() {
    let commit = statement(TransactionEffect::Closes, false, true);
    let change = PendingChange::of([write(), commit, write()]);
    assert_eq!(change.late(0), 1, "the UPDATE after the COMMIT still waits");
}
