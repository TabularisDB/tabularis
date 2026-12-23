use super::*;

#[test]
fn runs_only_requested_reads_that_need_no_approval() {
    let protected = QueryApproval::ProtectedRead;
    assert_eq!(not_run_reason(true, "select", protected), None);
    assert_eq!(
        not_run_reason(true, "select", QueryApproval::Disabled),
        None
    );
    assert_eq!(
        not_run_reason(false, "select", protected),
        Some("not_requested")
    );
    assert_eq!(
        not_run_reason(true, "select", QueryApproval::Required),
        Some("approval_required")
    );
}

#[test]
fn never_runs_anything_but_a_read_even_with_approvals_off() {
    for kind in ["write", "ddl", "unknown"] {
        assert_eq!(
            not_run_reason(true, kind, QueryApproval::Disabled),
            Some("not_a_read")
        );
    }
}

#[test]
fn requires_a_connection_and_a_query() {
    let args = json!({ "connection_id": "a", "query": "  " });
    let args = args.as_object().unwrap();
    assert!(required_text(args, "connection_id").is_ok());
    assert_eq!(
        required_text(args, "query").unwrap_err().message,
        "Missing query"
    );
}

#[test]
fn the_mysql_opt_out_does_not_lift_a_read_only_policy() {
    assert!(needs_read_only_run(false, false));
    assert!(!needs_read_only_run(false, true));
    assert!(needs_read_only_run(true, true));
    assert!(needs_read_only_run(true, false));
}
