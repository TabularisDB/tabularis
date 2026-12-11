use super::*;

fn sql() -> DriverCapabilities {
    DriverCapabilities::default()
}

#[test]
fn ddl_statements_change_the_schema() {
    for query in [
        "CREATE TABLE audit_test (id INTEGER PRIMARY KEY, name TEXT)",
        "ALTER TABLE audit_test RENAME TO audit_renamed",
        "DROP TABLE audit_renamed",
        "create view v as select 1",
        "CREATE INDEX idx ON t (a)",
        "TRUNCATE TABLE t",
    ] {
        assert!(changes_schema(query, &sql()), "{query}");
    }
}

#[test]
fn reads_writes_and_transaction_control_do_not() {
    for query in [
        "SELECT * FROM audit_test",
        "WITH x AS (SELECT 1) SELECT * FROM x",
        "INSERT INTO t VALUES (1)",
        "UPDATE t SET a = 1",
        "DELETE FROM t",
        "BEGIN",
        "COMMIT",
        "ROLLBACK",
        "",
    ] {
        assert!(!changes_schema(query, &sql()), "{query}");
    }
}

#[test]
fn select_into_creates_a_table() {
    for query in [
        "SELECT * INTO audit_copy FROM audit_test",
        "select id, name into new_table from audit_test where id > 1",
        "SELECT 1 AS id INTO #temp_rows",
        "WITH src AS (SELECT 1 AS id) SELECT * INTO new_table FROM src",
        "with a as (select 1), b(x) as (select 2) select * into t from a, b",
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3)          SELECT i INTO counted FROM n",
        "(SELECT 1 AS id INTO fresh_table)",
        "((SELECT 1 AS id INTO fresh_table))",
        " ( select * into t from audit_test )",
        "(WITH src AS (SELECT 1 AS id) SELECT * INTO new_table FROM src)",
    ] {
        assert!(changes_schema(query, &sql()), "{query}");
    }
}

#[test]
fn into_elsewhere_does_not_count_as_select_into() {
    for query in [
        "INSERT INTO t SELECT * FROM s",
        "INSERT INTO t VALUES (1)",
        "SELECT 'INTO' FROM t",
        "SELECT * FROM t -- INTO x",
        "UPDATE t SET a = 1",
        "WITH src AS (SELECT 1 AS id) SELECT * FROM src",
        "WITH src AS (SELECT 1 AS id) INSERT INTO t SELECT * FROM src",
        "WITH my_select AS (SELECT 1 AS id) UPDATE t SET a = 2",
        "WITH src AS (SELECT 1 AS id) SELECT 'INTO' FROM src",
        "(SELECT * FROM t)",
        "(SELECT 'INTO' FROM t)",
        "(WITH src AS (SELECT 1 AS id) SELECT * FROM src)",
        "(SELECT (SELECT 1 INTO x) FROM t)",
    ] {
        assert!(!changes_schema(query, &sql()), "{query}");
    }
}

#[test]
fn code_the_host_cannot_read_is_left_out() {
    for query in ["CALL refresh_totals()", "DO $$ BEGIN PERFORM 1; END $$"] {
        assert!(!changes_schema(query, &sql()), "{query}");
    }
}

#[test]
fn a_payload_with_several_statements_is_not_guessed_at() {
    assert!(!changes_schema(
        "CREATE TABLE a (id INT); DROP TABLE b",
        &sql()
    ));
}

#[test]
fn ddl_text_inside_a_literal_or_comment_does_not_count() {
    assert!(!changes_schema("SELECT 'CREATE TABLE x (id INT)'", &sql()));
    assert!(!changes_schema("-- DROP TABLE t\nSELECT 1", &sql()));
}

#[test]
fn a_driver_with_its_own_query_language_never_raises_the_event() {
    let capabilities = DriverCapabilities {
        query_classification: true,
        ..DriverCapabilities::default()
    };
    assert!(!changes_schema("CREATE TABLE a (id INT)", &capabilities));
}

#[test]
fn commit_end_rollback_and_release_settle_the_transaction() {
    for query in [
        "COMMIT",
        "commit;",
        "COMMIT TRANSACTION",
        "END",
        "END TRANSACTION",
        "ROLLBACK",
        "rollback work",
        "ROLLBACK TO SAVEPOINT sp",
        "ROLLBACK TRANSACTION TO sp",
        "RELEASE sp",
        "  -- done\nROLLBACK",
        "/* undo */ ROLLBACK",
    ] {
        assert!(settles_transaction(query, &sql()), "{query}");
    }
}

#[test]
fn other_statements_do_not_settle_the_transaction() {
    for query in [
        "SAVEPOINT sp",
        "BEGIN",
        "SELECT 'COMMIT'",
        "-- COMMIT\nSELECT 1",
        "CREATE TABLE commit_log (id INT)",
        "",
    ] {
        assert!(!settles_transaction(query, &sql()), "{query}");
    }
}

#[test]
fn a_payload_with_several_statements_does_not_count_as_ending_a_transaction() {
    assert!(!settles_transaction("COMMIT; DROP TABLE t", &sql()));
    assert!(!settles_transaction("SELECT 1; ROLLBACK", &sql()));
}

#[test]
fn a_driver_with_its_own_query_language_never_ends_a_transaction_here() {
    let capabilities = DriverCapabilities {
        query_classification: true,
        ..DriverCapabilities::default()
    };
    assert!(!settles_transaction("ROLLBACK", &capabilities));
}

#[test]
fn commit_end_abort_and_rollback_end_the_transaction() {
    for query in [
        "COMMIT",
        "commit work",
        "COMMIT AND CHAIN",
        "COMMIT AND NO CHAIN",
        "END",
        "ABORT",
        "ROLLBACK",
        "ROLLBACK AND CHAIN",
        "  -- done\nCOMMIT AND CHAIN",
    ] {
        assert!(ends_transaction(query, &sql()), "{query}");
    }
}

#[test]
fn savepoint_prepared_and_other_statements_do_not_end_the_transaction() {
    for query in [
        "ROLLBACK TO sp",
        "ROLLBACK TRANSACTION TO SAVEPOINT sp",
        "RELEASE sp",
        "COMMIT PREPARED 'tx1'",
        "ROLLBACK PREPARED 'tx1'",
        "BEGIN",
        "SELECT 'COMMIT'",
        "COMMIT; BEGIN",
        "",
    ] {
        assert!(!ends_transaction(query, &sql()), "{query}");
    }
}

#[test]
fn a_chained_commit_releases_the_held_change_although_a_transaction_stays_open() {
    let run = Run {
        crossed_boundary: true,
        ..Run::default()
    };
    // `settle` alone sees an open transaction and keeps holding the change.
    assert_eq!(
        settle(true, false, true),
        Settled {
            emit: false,
            pending: true
        }
    );
    assert_eq!(
        settle_run(true, run, true),
        Settled {
            emit: true,
            pending: false
        }
    );
}

#[test]
fn a_boundary_with_nothing_held_announces_nothing() {
    let run = Run {
        crossed_boundary: true,
        ..Run::default()
    };
    assert_eq!(
        settle_run(false, run, true),
        Settled {
            emit: false,
            pending: false
        }
    );
}

#[test]
fn a_change_before_the_boundary_is_released_and_one_after_it_is_held() {
    // `CREATE TABLE a; COMMIT AND CHAIN; CREATE TABLE b`
    let run = Run {
        changed: true,
        crossed_boundary: true,
        changed_before_boundary: true,
    };
    assert_eq!(
        settle_run(false, run, true),
        Settled {
            emit: true,
            pending: true
        }
    );
    // The same script with the chain ended in the end: both are visible.
    assert_eq!(
        settle_run(false, run, false),
        Settled {
            emit: true,
            pending: false
        }
    );
}

#[test]
fn a_run_without_a_boundary_settles_as_before() {
    for (pending, changed, in_transaction) in [
        (false, true, true),
        (true, false, true),
        (true, false, false),
        (false, true, false),
        (false, false, false),
    ] {
        assert_eq!(
            settle_run(pending, Run::changed(changed), in_transaction),
            settle(pending, changed, in_transaction),
            "{pending} {changed} {in_transaction}"
        );
    }
}

#[test]
fn ddl_outside_a_transaction_is_announced_at_once() {
    assert_eq!(
        settle(false, true, false),
        Settled {
            emit: true,
            pending: false
        }
    );
}

#[test]
fn a_run_that_changed_nothing_announces_nothing() {
    assert_eq!(
        settle(false, false, false),
        Settled {
            emit: false,
            pending: false
        }
    );
}

#[test]
fn ddl_inside_a_transaction_is_held_back() {
    assert_eq!(
        settle(false, true, true),
        Settled {
            emit: false,
            pending: true
        }
    );
}

#[test]
fn a_held_change_survives_runs_that_stay_in_the_transaction() {
    assert_eq!(
        settle(true, false, true),
        Settled {
            emit: false,
            pending: true
        }
    );
}

#[test]
fn committing_releases_a_held_change() {
    assert_eq!(
        settle(true, false, false),
        Settled {
            emit: true,
            pending: false
        }
    );
}

#[test]
fn ddl_in_the_run_that_ends_the_transaction_is_announced_once() {
    assert_eq!(
        settle(false, true, false),
        Settled {
            emit: true,
            pending: false
        }
    );
    assert_eq!(
        settle(true, true, false),
        Settled {
            emit: true,
            pending: false
        }
    );
}
