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
