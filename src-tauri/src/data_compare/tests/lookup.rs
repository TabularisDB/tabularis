use crate::data_compare::lookup::{KeyColumn, KeyLookup};
use crate::data_compare::model::CompareOptions;
use crate::data_compare::rules::Kind;
use crate::data_compare::value::Cell;
use crate::drivers::driver_trait::SqlDialect;

const DATETIME: Kind = Kind::DateTime { zoned: false };
const MOMENT: Kind = Kind::DateTime { zoned: true };

fn lookup(dialect: Option<SqlDialect>, kinds: &[(Kind, Kind)]) -> Option<KeyLookup> {
    with_options(dialect, false, kinds, CompareOptions::default())
}

fn with_options(
    dialect: Option<SqlDialect>,
    both_sqlite: bool,
    kinds: &[(Kind, Kind)],
    options: CompareOptions,
) -> Option<KeyLookup> {
    let driver = match dialect {
        Some(SqlDialect::Mysql) => "mysql",
        Some(SqlDialect::Postgres) => "postgres",
        _ => "sqlite",
    };
    let columns = kinds
        .iter()
        .enumerate()
        .map(|(index, &(kind, other))| KeyColumn {
            name: format!("k{index}"),
            kind,
            other,
        });
    let sql = super::dialect(driver);
    KeyLookup::new(dialect, both_sqlite, sql, columns.collect(), options)
}

fn number(value: &str) -> Vec<Cell> {
    vec![Cell::number(value)]
}

#[test]
fn keys_are_looked_up_in_the_dialect_of_the_table() {
    let one = [(Kind::Number, Kind::Number)];
    let keys = [number("7"), number("-12345678901234567890")];
    let mysql = lookup(Some(SqlDialect::Mysql), &one).unwrap();
    let sql = "`k0` IN (7, -12345678901234567890)";
    assert_eq!(mysql.condition(&keys).as_deref(), Some(sql));

    let two = [(Kind::Number, Kind::Number), (Kind::Text, Kind::Text)];
    let postgres = lookup(Some(SqlDialect::Postgres), &two).unwrap();
    let key = |id: &str, name: &str| vec![Cell::number(id), Cell::text(name)];
    let sql = "(\"k0\" = 1 AND \"k1\" = 'it''s') OR (\"k0\" = 2 AND \"k1\" = 'b')";
    let keys = [key("1", "it's"), key("2", "b")];
    assert_eq!(postgres.condition(&keys).as_deref(), Some(sql));

    let moment = lookup(Some(SqlDialect::Postgres), &[(MOMENT, MOMENT)]).unwrap();
    let key = [vec![Cell::text("2024-05-01T12:00:00+02:00")]];
    let sql = "\"k0\" IN ('2024-05-01 10:00:00+00')";
    assert_eq!(moment.condition(&key).as_deref(), Some(sql));
    // A value that has no literal could be any row.
    assert_eq!(postgres.condition(&[key_with_nul()]), None);
}

fn key_with_nul() -> Vec<Cell> {
    vec![Cell::number("1"), Cell::text("a\0")]
}

/// A row that `=` could miss would be taken for one that isn't there.
#[test]
fn a_key_that_equals_more_than_itself_is_not_looked_up() {
    let mysql = Some(SqlDialect::Mysql);
    for (kind, other, found) in [
        (Kind::Text, Kind::Text, true),
        (Kind::Uuid, Kind::Uuid, true),
        (Kind::Binary, Kind::Binary, true),
        (DATETIME, DATETIME, true),
        // `007` and 7, `ab ` and `ab`.
        (Kind::Text, Kind::Number, false),
        (Kind::Text, Kind::Char, false),
        (DATETIME, MOMENT, false),
        (Kind::Other, Kind::Other, false),
    ] {
        let found_by = lookup(mysql, &[(kind, other)]);
        assert_eq!(found_by.is_some(), found, "{kind:?} and {other:?}");
    }
    for options in [
        CompareOptions {
            ignore_case: true,
            ..CompareOptions::default()
        },
        CompareOptions {
            trim_whitespace: true,
            ..CompareOptions::default()
        },
    ] {
        let by_text = [(Kind::Text, Kind::Text)];
        assert!(with_options(mysql, false, &by_text, options).is_none());
        let by_number = [(Kind::Number, Kind::Number)];
        assert!(with_options(mysql, false, &by_number, options).is_some());
    }
    // SQLite keeps a date in the form it was written.
    let sqlite = Some(SqlDialect::Sqlite);
    let by_date = [(Kind::Date, Kind::Date)];
    let options = CompareOptions::default();
    assert!(with_options(sqlite, false, &by_date, options).is_none());
    assert!(with_options(sqlite, true, &by_date, options).is_some());
}

#[test]
fn an_unknown_dialect_is_only_asked_for_plain_values() {
    let by_text = lookup(None, &[(Kind::Text, Kind::Text)]).unwrap();
    let find = |text: &str| by_text.condition(&[vec![Cell::text(text)]]);
    assert_eq!(find("it's").as_deref(), Some("\"k0\" IN ('it''s')"));
    for text in ["", "a\\b", "Zürich", "a\nb"] {
        assert_eq!(find(text), None, "{text:?}");
    }
    let by_number = lookup(None, &[(Kind::Number, Kind::Number)]).unwrap();
    assert!(by_number.condition(&[number("1.50")]).is_some());
    assert_eq!(by_number.condition(&[number("NaN")]), None);
    assert!(lookup(None, &[(Kind::Date, Kind::Date)]).is_none());
}
