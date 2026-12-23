use super::bit_values::{bit_number_for_column, typed_bit_number};
use serde_json::json;

#[test]
fn typed_bit_number_reads_decimal_digits() {
    assert_eq!(typed_bit_number(&json!("7")), Some(7));
    assert_eq!(typed_bit_number(&json!("0")), Some(0));
    assert_eq!(
        typed_bit_number(&json!("18446744073709551615")),
        Some(u64::MAX)
    );
}

#[test]
fn typed_bit_number_leaves_other_values() {
    for value in [
        json!(""),
        json!(" 7"),
        json!("-1"),
        json!("1.5"),
        json!("b'101'"),
        json!("18446744073709551616"),
        json!(7),
        json!(true),
        json!(null),
    ] {
        assert_eq!(typed_bit_number(&value), None, "{value}");
    }
}

#[test]
fn bit_number_for_column_only_changes_bit_columns() {
    let bit_columns = std::collections::HashSet::from(["mask".to_string()]);
    assert_eq!(
        bit_number_for_column(&bit_columns, "mask", json!("7")),
        json!(7)
    );
    assert_eq!(
        bit_number_for_column(&bit_columns, "code", json!("007")),
        json!("007")
    );
    assert_eq!(
        bit_number_for_column(&bit_columns, "mask", json!("b'111'")),
        json!("b'111'")
    );
}

#[test]
fn bit_number_for_column_ignores_column_name_case() {
    let bit_columns = std::collections::HashSet::from(["mask".to_string()]);
    assert_eq!(
        bit_number_for_column(&bit_columns, "Mask", json!("7")),
        json!(7)
    );
}
