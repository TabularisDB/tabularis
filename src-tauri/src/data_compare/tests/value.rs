use crate::data_compare::model::CompareOptions;
use crate::data_compare::rules::Rule;
use crate::data_compare::value::{normalize_decimal, write_canonical, Cell};

fn canonical(cell: &Cell, rule: Rule, options: CompareOptions) -> Vec<u8> {
    let mut out = Vec::new();
    write_canonical(cell, rule, options, &mut out);
    out
}

fn equal(rule: Rule, a: Cell, b: Cell) -> bool {
    let options = CompareOptions::default();
    canonical(&a, rule, options) == canonical(&b, rule, options)
}

fn text(value: &str) -> Cell {
    Cell::text(value)
}

fn number(value: &str) -> Cell {
    Cell::number(value)
}

#[test]
fn decimals_are_normalized_without_a_float() {
    for (from, to) in [
        ("-0012.500", "-12.5"),
        ("-1.25e1", "-12.5"),
        ("1E3", "1000"),
        ("0.000", "0"),
        ("-0", "0"),
        ("+7", "7"),
        (".5", "0.5"),
        ("5.", "5"),
        ("1.5e-3", "0.0015"),
        (
            "123456789012345678901234567890.10",
            "123456789012345678901234567890.1",
        ),
    ] {
        assert_eq!(normalize_decimal(from).as_deref(), Some(to), "{from}");
    }
    assert_eq!(normalize_decimal("1e400").map(|n| n.len()), Some(401));
    assert_eq!(normalize_decimal("1e-400").map(|n| n.len()), Some(402));
    for not_a_number in [
        "",
        ".",
        "-",
        "NaN",
        "1.2.3",
        "0x10",
        "1e401",
        "1e-401",
        "1e2147483647",
        "1e-2147483648",
        "1e2147483648",
        "١",
    ] {
        assert_eq!(normalize_decimal(not_a_number), None, "{not_a_number}");
    }
}

#[test]
fn large_integers_keep_every_digit() {
    assert!(!equal(
        Rule::Number,
        number("9007199254740993"),
        number("9007199254740992")
    ));
    assert!(!equal(
        Rule::Number,
        number("18446744073709551615"),
        number("18446744073709551614")
    ));
    assert!(equal(Rule::Number, number("1.50"), number("1.5")));
    assert!(equal(Rule::Number, number("10"), Cell::Real(10.0)));
}

#[test]
fn text_that_looks_like_a_number_stays_text() {
    assert!(!equal(Rule::Text, text("007"), text("7")));
    assert!(!equal(Rule::Exact, text("7"), number("7")));
    // Against a number column on the other side its value counts.
    assert!(equal(Rule::Number, text("007"), number("7")));
}

#[test]
fn null_equals_only_null() {
    for rule in [
        Rule::Exact,
        Rule::Text,
        Rule::Number,
        Rule::Bool,
        Rule::DateTime,
        Rule::Json,
    ] {
        assert!(equal(rule, Cell::Null, Cell::Null), "{rule:?}");
        assert!(!equal(rule, Cell::Null, text("")), "{rule:?}");
        assert!(!equal(rule, Cell::Null, number("0")), "{rule:?}");
        assert!(!equal(rule, Cell::Null, text("null")), "{rule:?}");
    }
}

#[test]
fn text_options_apply_only_to_text() {
    let check = |options: CompareOptions, a: Cell, b: Cell| {
        canonical(&a, Rule::Text, options) == canonical(&b, Rule::Text, options)
    };
    let none = CompareOptions::default();
    let case = CompareOptions {
        ignore_case: true,
        ..none
    };
    let trim = CompareOptions {
        trim_whitespace: true,
        ..none
    };
    let empty = CompareOptions {
        empty_equals_null: true,
        ..none
    };
    assert!(!check(none, text("Ada"), text("ada")));
    assert!(check(case, text("ÀDA"), text("àda")));
    assert!(!check(none, text("ada "), text("ada")));
    assert!(check(trim, text("\tada \n"), text("ada")));
    assert!(!check(none, text(""), Cell::Null));
    assert!(check(empty, text(""), Cell::Null));
    assert!(!check(empty, text(" "), Cell::Null));
    let both = CompareOptions {
        trim_whitespace: true,
        ..empty
    };
    assert!(check(both, text("  "), Cell::Null));
    let all = CompareOptions {
        ignore_case: true,
        ..both
    };
    assert_ne!(
        canonical(&Cell::Null, Rule::Number, all),
        canonical(&text(""), Rule::Number, all)
    );
}

#[test]
fn dates_and_moments_compare_by_what_they_mean() {
    let same = |a: &str, b: &str| equal(Rule::DateTime, text(a), text(b));
    assert!(same("2024-05-01T10:00:00Z", "2024-05-01 10:00:00"));
    assert!(same("2024-05-01 12:00:00.500+02", "2024-05-01T10:00:00.5Z"));
    assert!(same(
        "2024-05-01 06:30:00-03:30",
        "2024-05-01 10:00:00+00:00"
    ));
    assert!(same("2024-05-01", "2024-05-01 00:00:00.000000"));
    assert!(!same("2024-05-01 10:00:00.000001", "2024-05-01 10:00:00"));
    // Not dates to chrono: they still equal themselves, and nothing else.
    assert!(same("infinity", "infinity"));
    assert!(!same("0000-00-00 00:00:00", "1970-01-01 00:00:00"));
    // The time of a DATE column that holds one is not dropped.
    assert!(equal(
        Rule::Date,
        text("2024-05-01"),
        text("2024-05-01 00:00:00")
    ));
    assert!(!equal(
        Rule::Date,
        text("2024-05-01"),
        text("2024-05-01 09:00:00")
    ));
}

#[test]
fn times_ignore_trailing_zeros_only() {
    let same = |a: &str, b: &str| equal(Rule::Time, text(a), text(b));
    assert!(same("10:00:00.500000", "10:00:00.5"));
    assert!(same("10:00", "10:00:00"));
    assert!(same("-838:59:59.000000", "-838:59:59"));
    assert!(!same("10:00:00+01", "10:00:00+02"));
}

#[test]
fn json_compares_as_a_document() {
    let same = |a: &str, b: &str| equal(Rule::Json, text(a), text(b));
    assert!(same(
        r#"{"b":1,"a":[1.0,2]}"#,
        r#"{ "a": [1, 2e0], "b": 1 }"#
    ));
    assert!(same(r#""\u00e9""#, r#""é""#));
    assert!(!same("[1,2]", "[2,1]"));
    assert!(!same(
        r#"{"id":9007199254740993}"#,
        r#"{"id":9007199254740992}"#
    ));
    assert!(!same("null", r#""null""#));
    assert!(!equal(Rule::Json, text("null"), Cell::Null));
    // Which of two equal keys counts is up to the reader.
    assert!(!same(r#"{"a":1,"a":2}"#, r#"{"a":2}"#));
    assert!(!same(r#"[{"a":1,"\u0061":2}]"#, r#"[{"a":2}]"#));
    assert!(same(r#"{"a":1,"a":2}"#, r#"{"a":1,"a":2}"#));
    // Broken JSON (a text column) falls back to its text.
    assert!(same("{oops", "{oops"));
    assert!(!same("{oops", "{oops "));
}

/// Past a depth no real document has, only the same text is the same.
#[test]
fn json_too_deep_to_read_compares_as_text() {
    let nested = |depth: usize, inner: &str| {
        text(&format!(
            "{}{inner}{}",
            "[".repeat(depth),
            "]".repeat(depth)
        ))
    };
    let same = |a: Cell, b: Cell| equal(Rule::Json, a, b);
    assert!(same(nested(100, "1.0"), nested(100, "1")));
    for depth in [5_000, 100_000] {
        assert!(same(nested(depth, "1"), nested(depth, "1")));
        assert!(!same(nested(depth, "1"), nested(depth, "2")));
        assert!(!same(nested(depth, "1.0"), nested(depth, "1")));
    }
}

#[test]
fn floats_booleans_and_uuids_cross_types() {
    assert!(equal(Rule::Float, Cell::Real(0.1), number("0.10")));
    assert!(equal(Rule::Float, Cell::Real(f64::NAN), text("NaN")));
    assert!(equal(Rule::Float, Cell::Real(-0.0), Cell::Real(0.0)));
    assert!(!equal(
        Rule::Float,
        Cell::Real(1.0 / 3.0),
        number("0.33333334")
    ));
    assert!(equal(
        Rule::Single,
        Cell::Real(1.0 / 3.0),
        number("0.33333334")
    ));
    assert!(equal(Rule::Single, Cell::Real(-1e-320), Cell::Real(0.0)));
    assert!(!equal(
        Rule::Single,
        Cell::Real(0.33333334),
        Cell::Real(0.3333333)
    ));
    assert!(!equal(
        Rule::Single,
        Cell::Real(1e300),
        Cell::Real(f64::INFINITY)
    ));
    assert!(!equal(
        Rule::Float,
        Cell::Real(f64::INFINITY),
        Cell::Real(f64::MAX)
    ));
    assert!(equal(Rule::Bool, Cell::Bool(true), number("1")));
    assert!(equal(Rule::Bool, Cell::Bool(false), text("f")));
    // A tinyint(1) can hold more than a boolean.
    assert!(!equal(Rule::Bool, Cell::Bool(true), number("2")));
    assert!(equal(
        Rule::Uuid,
        text("6F9619FF-8B86-D011-B42D-00CF4FC964FF"),
        text("6f9619ff-8b86-d011-b42d-00cf4fc964ff")
    ));
}

#[test]
fn binary_never_equals_its_text() {
    let bytes = |value: &[u8]| Cell::Bytes(value.into());
    assert!(equal(Rule::Exact, bytes(b"ab"), bytes(b"ab")));
    assert!(!equal(Rule::Exact, bytes(b"ab"), text("ab")));
    assert!(!equal(Rule::Exact, bytes(b""), Cell::Null));
}

/// What the driver may have changed compares as it came. A JSON `null` that
/// isn't `NULL` is the one thing that is known to differ from it.
#[test]
fn inexact_values_compare_as_they_came() {
    let inexact = |cell: Cell| Cell::Inexact(Box::new(cell));
    assert!(equal(Rule::Number, inexact(number("1.50")), number("1.5")));
    assert!(!equal(Rule::Number, inexact(number("1.5")), number("2")));
    assert!(!equal(Rule::Float, inexact(Cell::Null), Cell::Null));
    assert!(equal(Rule::Float, inexact(Cell::Null), inexact(Cell::Null)));
    assert!(inexact(Cell::Null).is_null());
    assert_eq!(inexact(text("a")).display(9), text("a").display(9));
}

#[test]
fn two_key_columns_never_run_into_each_other() {
    let join = |a: &str, b: &str| {
        let mut out = canonical(&text(a), Rule::Text, CompareOptions::default());
        out.extend(canonical(&text(b), Rule::Text, CompareOptions::default()));
        out
    };
    assert_ne!(join("ab", "c"), join("a", "bc"));
}

#[test]
fn display_cuts_on_characters_and_says_so() {
    let shown = text("àèìòù").display(3).expect("a value");
    assert_eq!((shown.text.as_str(), shown.cut), ("àèì", true));
    let whole = text("àèì").display(3).expect("a value");
    assert!(!whole.cut);
    assert_eq!(Cell::Null.display(3), None);
    let bytes = Cell::Bytes(vec![0xAB; 10].into())
        .display(8)
        .expect("a value");
    assert_eq!((bytes.text.as_str(), bytes.cut), ("0xABABABAB", true));
    let id = number("9223372036854775807").display(3).expect("a value");
    assert_eq!(id.text, "9223372036854775807");
}
