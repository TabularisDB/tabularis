use super::*;
use crate::table_transfer::ConversionRule;
use serde_json::json;

fn binding(
    name: &str,
    kind: SourceKind,
    out: OutKind,
    op: Op,
    target: TargetType,
) -> ColumnBinding {
    ColumnBinding {
        source_column: name.into(),
        target_column: name.into(),
        source_kind: kind,
        target_type: target,
        conversion: Conversion {
            op,
            out,
            rule: ConversionRule::Exact,
        },
    }
}

fn text_binding(name: &str, kind: SourceKind, target: PgTarget) -> ColumnBinding {
    binding(name, kind, OutKind::Text, Op::Copy, TargetType::Pg(target))
}

fn page(rows: Vec<Vec<Value>>, has_more: bool) -> CopyRows {
    serde_json::from_value(json!({
        "columns": [{"name": "c", "type": "text"}],
        "rows": rows,
        "has_more": has_more,
    }))
    .unwrap()
}

#[test]
fn select_reads_floats_dates_and_json_as_exact_text() {
    let bindings = [
        text_binding("id", SourceKind::Int, PgTarget::Int(64)),
        text_binding("f", SourceKind::Float, PgTarget::Float(64)),
        text_binding("d", SourceKind::Date, PgTarget::Date),
        text_binding("t", SourceKind::Time, PgTarget::Time { precision: None }),
        text_binding(
            "ts",
            SourceKind::Timestamp,
            PgTarget::Timestamp { precision: None },
        ),
        text_binding(
            "tz",
            SourceKind::TimestampTz,
            PgTarget::TimestampTz { precision: None },
        ),
        text_binding("j", SourceKind::Json, PgTarget::Jsonb),
        text_binding("b", SourceKind::Bytes, PgTarget::Bytea),
    ];
    assert_eq!(
        select_sql("My Schema", "Tab\"le", &bindings),
        "SELECT \"id\", \"f\"::text, \"d\"::text, \"t\"::text, \"ts\"::text, \"tz\"::text, \
         \"j\"::text, \"b\" FROM \"My Schema\".\"Tab\"\"le\""
    );
}

#[test]
fn cells_decode_by_the_source_kind() {
    assert_eq!(
        read_cell(&json!(true), SourceKind::Bool),
        Ok(TransferValue::Bool(true))
    );
    assert_eq!(
        read_cell(&json!(7), SourceKind::Int),
        Ok(TransferValue::Int(7))
    );
    // The plugin sends an integer beyond 2^53 as a string.
    assert_eq!(
        read_cell(&json!("9007199254740993"), SourceKind::Int),
        Ok(TransferValue::Int(9_007_199_254_740_993))
    );
    assert_eq!(
        read_cell(&json!("1.5"), SourceKind::Float),
        Ok(TransferValue::Float(1.5))
    );
    match read_cell(&json!("NaN"), SourceKind::Float) {
        Ok(TransferValue::Float(v)) => assert!(v.is_nan()),
        other => panic!("{other:?}"),
    }
    assert_eq!(
        read_cell(&json!("-Infinity"), SourceKind::Float),
        Ok(TransferValue::Float(f64::NEG_INFINITY))
    );
    assert_eq!(
        read_cell(
            &json!("BLOB:3:application/octet-stream:AAEC"),
            SourceKind::Bytes
        ),
        Ok(TransferValue::Bytes(vec![0, 1, 2]))
    );
    assert_eq!(
        read_cell(&json!("2024-01-02"), SourceKind::Date),
        Ok(TransferValue::Text("2024-01-02".into()))
    );
    assert_eq!(
        read_cell(&Value::Null, SourceKind::Int),
        Ok(TransferValue::Null)
    );
    assert!(read_cell(&json!("x"), SourceKind::Int).is_err());
    assert!(read_cell(&json!(1), SourceKind::Bytes).is_err());
}

#[test]
fn a_page_row_with_the_wrong_cell_count_is_refused() {
    let bindings = [text_binding(
        "a",
        SourceKind::Text,
        PgTarget::Text { max_len: None },
    )];
    let short = page(vec![vec![json!("a"), json!("b")]], false);
    assert!(convert_page(&short, &bindings, &mut 0).is_err());
}

#[test]
fn a_rejected_value_names_the_row_and_column_but_never_the_value() {
    let bindings = [binding(
        "n",
        SourceKind::Int,
        OutKind::Int,
        Op::IntRange {
            min: -128,
            max: 127,
        },
        TargetType::Pg(PgTarget::Int(16)),
    )];
    let rows = page(vec![vec![json!(1)], vec![json!(99_999_123)]], false);
    let error = convert_page(&rows, &bindings, &mut 0).unwrap_err();
    assert!(
        error.contains("row 2") && error.contains("\"n\""),
        "{error}"
    );
    assert!(!error.contains("99999123"), "{error}");
}

#[test]
fn floats_travel_as_text_for_non_finite_values() {
    let conversion = Conversion {
        op: Op::FloatCheck {
            bits: 64,
            allow_non_finite: true,
        },
        out: OutKind::Float,
        rule: ConversionRule::Exact,
    };
    let target = TargetType::Pg(PgTarget::Float(64));
    for (value, expected) in [
        (f64::NAN, json!("NaN")),
        (f64::INFINITY, json!("Infinity")),
        (f64::NEG_INFINITY, json!("-Infinity")),
        (1.5, json!(1.5)),
    ] {
        assert_eq!(
            cell_json(&TransferValue::Float(value), &conversion, &target),
            Ok(expected)
        );
    }
}

fn text_cell(text: &str, target: PgTarget) -> Result<Value, String> {
    let conversion = Conversion {
        op: Op::Copy,
        out: OutKind::Text,
        rule: ConversionRule::Exact,
    };
    cell_json(
        &TransferValue::Text(text.into()),
        &conversion,
        &TargetType::Pg(target),
    )
}

#[test]
fn a_text_value_shaped_like_a_blob_is_refused_not_turned_into_bytes() {
    let plain = PgTarget::Text { max_len: None };
    assert!(text_cell("BLOB:1:a:Zg==", plain.clone()).is_err());
    assert_eq!(
        text_cell("BLOB: not really", plain.clone()),
        Ok(json!("BLOB: not really"))
    );
    assert_eq!(text_cell("{1,2}", plain), Ok(json!("{1,2}")));
}

#[test]
fn json_values_the_plugin_cannot_write_exactly_are_refused() {
    for ok in ["{\"a\":1}", "[1,2,3]", "12.5", "true"] {
        assert!(text_cell(ok, PgTarget::Jsonb).is_ok(), "{ok}");
    }
    // A string would be written as text, and null as SQL NULL.
    for bad in ["\"x\"", "null", "{not json"] {
        assert!(text_cell(bad, PgTarget::Jsonb).is_err(), "{bad}");
    }
    // Numbers pass through an f64.
    assert!(text_cell("12345678901234567890123.5", PgTarget::Jsonb).is_err());
    assert!(text_cell(
        "{\"a\":[1,{\"b\":12345678901234567890123}]}",
        PgTarget::Jsonb
    )
    .is_err());
    // A digit run inside a string is not a number.
    assert!(text_cell("{\"a\":\"12345678901234567890123\"}", PgTarget::Jsonb).is_ok());
    // `json` keeps its text, so whitespace and key repeats cannot be kept.
    assert!(text_cell("{\"a\":1}", PgTarget::Json).is_ok());
    assert!(text_cell("{\"a\": 1}", PgTarget::Json).is_ok());
    assert!(text_cell("{\"a\":1,\"a\":2}", PgTarget::Json).is_err());
    assert!(text_cell("{\"b\":1,\"a\":2}", PgTarget::Json).is_ok());
}

#[test]
fn bytes_are_sent_in_the_full_blob_wire_format() {
    let conversion = Conversion {
        op: Op::Copy,
        out: OutKind::Bytes,
        rule: ConversionRule::Exact,
    };
    let cell = cell_json(
        &TransferValue::Bytes(vec![1, 2, 3]),
        &conversion,
        &TargetType::Pg(PgTarget::Bytea),
    )
    .unwrap();
    assert_eq!(blob_bytes(cell.as_str().unwrap()), Some(vec![1, 2, 3]));
}

#[test]
fn insert_rows_are_keyed_by_target_column_and_name_the_failing_cell() {
    let bindings = [
        text_binding("a", SourceKind::Text, PgTarget::Text { max_len: None }),
        text_binding("b", SourceKind::Text, PgTarget::Text { max_len: None }),
    ];
    let rows = insert_rows(
        &bindings,
        &[vec![TransferValue::Text("x".into()), TransferValue::Null]],
    )
    .unwrap();
    assert_eq!(rows[0].get("a"), Some(&json!("x")));
    assert_eq!(rows[0].get("b"), Some(&Value::Null));
    let error = insert_rows(
        &bindings,
        &[
            vec![TransferValue::Text("x".into()), TransferValue::Null],
            vec![
                TransferValue::Text("BLOB:1:a:Zg==".into()),
                TransferValue::Null,
            ],
        ],
    )
    .unwrap_err();
    assert!(
        error.contains("row 2") && error.contains("\"a\""),
        "{error}"
    );
    assert!(!error.contains("Zg=="), "{error}");
}

#[test]
fn a_bind_error_that_quotes_the_value_is_not_passed_on() {
    assert_eq!(
        describe_error("insert_records: Cannot bind 'SECRET' as integer for target type INTEGER"),
        "A value could not be bound to its target column type"
    );
    assert!(describe_error("duplicate key value violates unique constraint \"pk\"").contains("pk"));
}

#[test]
fn a_page_cut_short_by_the_size_budget_stops_an_unfixed_plugin() {
    let cut = page(vec![vec![json!("a")]], true);
    assert!(check_page_complete(&cut, 500, "1.0.0-rc.15").is_err());
    assert!(check_page_complete(&cut, 500, "1.0.0-rc.16").is_ok());
    assert!(check_page_complete(&cut, 500, "not a version").is_err());
    // A full page, or the last page, is never suspect.
    let full = page(vec![vec![json!("a")]], true);
    assert!(check_page_complete(&full, 1, "1.0.0-rc.15").is_ok());
    assert!(check_page_complete(&page(vec![vec![json!("a")]], false), 500, "1.0.0-rc.15").is_ok());
}

#[test]
fn identities_compare_like_they_did_for_the_built_in_driver() {
    let id = |system: Option<&str>, address: Option<(&str, i32)>, database: &str| ServerIdentity {
        system_id: system.map(str::to_string),
        address: address.map(|(h, p)| (h.to_string(), p)),
        database: database.to_string(),
    };
    let v6 = id(Some("77"), Some(("::1", 54320)), "testdb");
    let v4 = id(Some("77"), Some(("127.0.0.1", 54320)), "testdb");
    assert_eq!(compare_identities(&v6, &v4), Some(true));
    assert_eq!(
        compare_identities(&v4, &id(Some("88"), Some(("127.0.0.1", 54320)), "testdb")),
        Some(false)
    );
    assert_eq!(
        compare_identities(&v4, &id(Some("77"), None, "other")),
        Some(false)
    );
    let a = id(None, Some(("10.0.0.5", 5432)), "app");
    assert_eq!(
        compare_identities(&a, &id(None, Some(("10.0.0.6", 5432)), "app")),
        None
    );
    assert_eq!(
        compare_identities(&a, &id(Some("1"), Some(("10.0.0.5", 5432)), "app")),
        None
    );
}

#[test]
fn with_precision_names_the_fractional_second_digits() {
    assert_eq!(
        with_precision("timestamp without time zone", 3).as_deref(),
        Some("timestamp(3) without time zone")
    );
    assert_eq!(
        with_precision("time with time zone", 0).as_deref(),
        Some("time(0) with time zone")
    );
    assert_eq!(with_precision("date", 0), None);
}
