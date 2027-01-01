use super::binary::is_binary_string_type;
use super::geometry::is_geometry_type;
use super::json_for_frontend;
use super::resolve_effective_type;
use super::temporal::{format_mysql_datetime, format_mysql_time, normalize_mysql_datetime_string};
use chrono::NaiveDate;
use sqlx::mysql::types::{MySqlTime, MySqlTimeSign};

#[test]
fn resolve_effective_type_prefers_known_type() {
    assert_eq!(resolve_effective_type("varchar", Some("json")), "JSON");
}

#[test]
fn resolve_effective_type_falls_back_to_column_type() {
    assert_eq!(resolve_effective_type("varchar", None), "VARCHAR");
}

#[test]
fn normalize_mysql_datetime_string_with_fractional_seconds() {
    assert_eq!(
        normalize_mysql_datetime_string("2026-04-15T12:34:56.789"),
        Some("2026-04-15 12:34:56.789".to_string())
    );
}

#[test]
fn normalize_mysql_datetime_string_without_fractional_seconds() {
    assert_eq!(
        normalize_mysql_datetime_string("2026-04-15T12:34:56"),
        Some("2026-04-15 12:34:56".to_string())
    );
}

#[test]
fn format_mysql_datetime_keeps_fractional_seconds() {
    let value = NaiveDate::from_ymd_opt(2026, 3, 1)
        .unwrap()
        .and_hms_milli_opt(10, 0, 0, 500)
        .unwrap();
    assert_eq!(format_mysql_datetime(&value), "2026-03-01 10:00:00.500");

    let value = NaiveDate::from_ymd_opt(2026, 3, 1)
        .unwrap()
        .and_hms_micro_opt(10, 0, 0, 123_456)
        .unwrap();
    assert_eq!(format_mysql_datetime(&value), "2026-03-01 10:00:00.123456");
}

#[test]
fn format_mysql_datetime_without_fractional_seconds() {
    let value = NaiveDate::from_ymd_opt(2026, 3, 1)
        .unwrap()
        .and_hms_opt(10, 0, 0)
        .unwrap();
    assert_eq!(format_mysql_datetime(&value), "2026-03-01 10:00:00");
}

#[test]
fn normalize_mysql_datetime_string_returns_none_for_non_iso_input() {
    assert_eq!(normalize_mysql_datetime_string("2026/04/15 12:34:56"), None);
}

#[test]
fn detects_binary_string_types() {
    assert!(is_binary_string_type("VARBINARY"));
    assert!(is_binary_string_type("BINARY"));
    assert!(!is_binary_string_type("LONGBLOB"));
}

#[test]
fn detects_geometry_types() {
    assert!(is_geometry_type("GEOMETRY"));
    assert!(is_geometry_type("POINT"));
    assert!(is_geometry_type("MULTIPOLYGON"));
    assert!(!is_geometry_type("VARCHAR"));
}

#[test]
fn format_mysql_time_keeps_the_sign_of_a_negative_time() {
    let time = MySqlTime::new(MySqlTimeSign::Negative, 1, 0, 0, 0).unwrap();
    assert_eq!(format_mysql_time(&time), "-01:00:00");
}

#[test]
fn format_mysql_time_writes_hours_past_a_day() {
    let time = MySqlTime::new(MySqlTimeSign::Positive, 838, 59, 59, 0).unwrap();
    assert_eq!(format_mysql_time(&time), "838:59:59");
}

#[test]
fn format_mysql_time_writes_microseconds_only_when_present() {
    let time = MySqlTime::new(MySqlTimeSign::Negative, 25, 1, 2, 500).unwrap();
    assert_eq!(format_mysql_time(&time), "-25:01:02.000500");
}

#[test]
fn json_with_integers_javascript_would_change_goes_to_the_frontend_as_text() {
    use serde_json::json;

    for unsafe_json in [
        json!({"a": [{"id": 9_007_199_254_740_993_i64}]}),
        json!([-9_007_199_254_740_993_i64]),
        json!({"id": u64::MAX}),
        // A double holds 2^60, but JavaScript prints 1152921504606847000.
        json!({"id": 1_152_921_504_606_846_976_i64}),
    ] {
        let text = unsafe_json.to_string();
        assert_eq!(json_for_frontend(unsafe_json), json!(text));
    }
    for safe_json in [
        json!({"id": 9_007_199_254_740_991_i64, "price": 0.1, "big": 1e300}),
        json!({"id": 9_007_199_254_740_994_i64}),
        json!([-9_007_199_254_740_992_i64, 1_000_000_000_000_000_000_i64]),
        json!({"id": "9007199254740993"}),
        json!(null),
    ] {
        assert_eq!(json_for_frontend(safe_json.clone()), safe_json);
    }
}
