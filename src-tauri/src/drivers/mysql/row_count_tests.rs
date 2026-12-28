use super::row_count::{is_duplicate_column_name, is_duplicate_column_number};

#[test]
fn is_duplicate_column_number_matches_error_1060() {
    assert!(is_duplicate_column_number(1060));
}

#[test]
fn is_duplicate_column_number_rejects_another_error() {
    // ER_PARSE_ERROR.
    assert!(!is_duplicate_column_number(1064));
}

#[test]
fn is_duplicate_column_name_rejects_an_error_without_a_database_number() {
    assert!(!is_duplicate_column_name(&sqlx::Error::RowNotFound));
    assert!(!is_duplicate_column_name(&sqlx::Error::PoolTimedOut));
}
