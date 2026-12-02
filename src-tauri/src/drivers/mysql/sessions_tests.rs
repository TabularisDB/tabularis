use super::{
    non_empty_opt, parse_is_current_flag, parse_mysql_session_id, seconds_str_to_duration_ms,
};

#[test]
fn parses_valid_mysql_session_ids() {
    assert_eq!(parse_mysql_session_id("42"), Ok(42));
    assert_eq!(parse_mysql_session_id("  18446744073709551615 "), Ok(u64::MAX));
}

#[test]
fn rejects_invalid_or_injected_mysql_session_ids() {
    for raw in ["", "   ", "-1", "42; DROP TABLE users", "abc", "18446744073709551616"] {
        assert!(parse_mysql_session_id(raw).is_err(), "{raw}");
    }
}

#[test]
fn converts_processlist_seconds_to_duration_ms() {
    assert_eq!(seconds_str_to_duration_ms(Some("0")), Some(0));
    assert_eq!(seconds_str_to_duration_ms(Some("12")), Some(12_000));
    assert_eq!(seconds_str_to_duration_ms(Some("-3")), Some(0));
    assert_eq!(seconds_str_to_duration_ms(Some("not-a-number")), None);
    assert_eq!(seconds_str_to_duration_ms(None), None);
}

#[test]
fn parses_is_current_flag_and_non_empty_strings() {
    assert!(parse_is_current_flag(Some("1")));
    assert!(parse_is_current_flag(Some("true")));
    assert!(!parse_is_current_flag(Some("0")));
    assert!(!parse_is_current_flag(None));

    assert_eq!(non_empty_opt(Some(String::new())), None);
    assert_eq!(non_empty_opt(Some("Sleep".into())), Some("Sleep".into()));
}
