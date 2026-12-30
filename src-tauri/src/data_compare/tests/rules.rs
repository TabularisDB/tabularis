use crate::data_compare::rules::{
    can_be_key, kind_of, rule_for, scale_of, sqlite_affinity, Affinity, Kind, Rule,
};
use crate::drivers::driver_trait::SqlDialect;
use crate::models::TableColumn;

const DOUBLE: Kind = Kind::Float { single: false };
const SINGLE: Kind = Kind::Float { single: true };

fn column(data_type: &str) -> TableColumn {
    serde_json::from_value(serde_json::json!({
        "name": "c",
        "data_type": data_type,
        "is_pk": false,
        "is_nullable": true,
        "is_auto_increment": false,
    }))
    .expect("a column")
}

fn kind(data_type: &str, dialect: SqlDialect) -> Kind {
    kind_of(&column(data_type), Some(dialect))
}

#[test]
fn postgres_types() {
    use Kind::*;
    for (name, expected) in [
        ("bigint", Number),
        ("numeric(10,2)", Number),
        ("double precision", DOUBLE),
        ("real", SINGLE),
        ("character varying(20)", Text),
        ("character(20)", Char),
        ("bpchar", Char),
        ("national character varying", Text),
        ("citext", Text),
        ("timestamp without time zone", DateTime { zoned: false }),
        ("timestamp with time zone", DateTime { zoned: true }),
        ("timestamptz", DateTime { zoned: true }),
        ("time without time zone", Time),
        ("jsonb", Json),
        ("uuid", Uuid),
        ("bytea", Binary),
        ("bit(3)", Bits),
        ("bit varying(3)", Bits),
        ("integer[]", Other),
        ("_int4", Other),
        ("ARRAY", Other),
        ("inet", Other),
        ("interval", Other),
        ("point", Other),
    ] {
        assert_eq!(kind(name, SqlDialect::Postgres), expected, "{name}");
    }
}

#[test]
fn mysql_types() {
    use Kind::*;
    for (name, expected) in [
        ("bigint unsigned", Number),
        ("tinyint", Number),
        ("bit", Number),
        ("year", Number),
        ("timestamp", DateTime { zoned: true }),
        ("datetime", DateTime { zoned: false }),
        ("varbinary", Binary),
        ("point", Binary),
        ("enum", Text),
        ("char", Char),
        ("varchar", Text),
        ("json", Json),
        ("double", DOUBLE),
        ("float", SINGLE),
    ] {
        assert_eq!(kind(name, SqlDialect::Mysql), expected, "{name}");
    }
}

#[test]
fn sqlite_types_follow_their_name() {
    use Kind::*;
    for (name, expected) in [
        ("INTEGER", Number),
        ("VARCHAR(20)", Text),
        ("DATETIME", DateTime { zoned: false }),
        ("DATE", Date),
        ("BLOB", Binary),
        ("REAL", DOUBLE),
        ("FLOAT", DOUBLE),
        ("CHAR(5)", Text),
        ("BOOLEAN", Bool),
        ("DECIMAL(10,2)", Number),
        ("", Other),
    ] {
        assert_eq!(kind(name, SqlDialect::Sqlite), expected, "{name}");
    }
}

#[test]
fn rules_of_pairs() {
    let moment = Kind::DateTime { zoned: true };
    for (source, target, expected) in [
        (Kind::Text, Kind::Text, Rule::Text),
        (Kind::Number, Kind::Number, Rule::Number),
        (Kind::Bool, Kind::Number, Rule::Bool),
        (Kind::Number, DOUBLE, Rule::Float),
        (DOUBLE, SINGLE, Rule::Single),
        (Kind::Number, SINGLE, Rule::Single),
        (Kind::Text, SINGLE, Rule::Single),
        (Kind::Text, Kind::Char, Rule::Char),
        (Kind::Char, Kind::Char, Rule::Char),
        (Kind::Char, Kind::Uuid, Rule::Uuid),
        (Kind::Date, moment, Rule::DateTime),
        (Kind::Text, moment, Rule::DateTime),
        (Kind::Json, Kind::Text, Rule::Json),
        (Kind::Text, Kind::Number, Rule::Number),
        (Kind::Uuid, Kind::Text, Rule::Uuid),
        (Kind::Binary, Kind::Text, Rule::Exact),
        (Kind::Other, Kind::Text, Rule::Exact),
        (Kind::Json, Kind::Number, Rule::Exact),
        // `101` is five, not a hundred and one.
        (Kind::Bits, Kind::Number, Rule::Exact),
        (Kind::Bits, Kind::Text, Rule::Exact),
    ] {
        assert_eq!(
            rule_for(source, target, false),
            expected,
            "{source:?} {target:?}"
        );
        assert_eq!(
            rule_for(target, source, false),
            expected,
            "{target:?} {source:?}"
        );
    }
}

#[test]
fn two_sqlite_columns_compare_as_stored() {
    let date = Kind::DateTime { zoned: false };
    assert_eq!(rule_for(date, date, true), Rule::Exact);
    assert_eq!(rule_for(Kind::Number, Kind::Number, true), Rule::Exact);
    assert_eq!(rule_for(Kind::Text, Kind::Text, true), Rule::Text);
    assert_eq!(rule_for(Kind::Json, Kind::Json, true), Rule::Json);
}

#[test]
fn floats_and_json_identify_no_row() {
    assert!(!can_be_key(DOUBLE));
    assert!(!can_be_key(SINGLE));
    assert!(!can_be_key(Kind::Json));
    assert!(can_be_key(Kind::Number));
    assert!(can_be_key(Kind::Text));
    assert!(can_be_key(Kind::Binary));
}

#[test]
fn sqlite_affinity_follows_its_own_rules() {
    use Affinity::*;
    for (name, expected) in [
        ("INTEGER", Numeric),
        ("VARCHAR(20)", Text),
        ("STRING", Numeric),
        ("UUID", Numeric),
        ("JSON", Numeric),
        ("DATETIME", Numeric),
        ("DECIMAL(10,2)", Numeric),
        ("DOUBLE", Real),
        ("FLOATING POINT", Numeric),
        ("BLOB", None),
        ("", None),
    ] {
        assert_eq!(sqlite_affinity(&column(name)), expected, "{name}");
    }
}

#[test]
fn digits_a_column_keeps() {
    use SqlDialect::*;
    for (data_type, full_type, scale, dialect, expected) in [
        ("numeric", None, Some(2), Postgres, Some(2)),
        ("numeric", None, None, Postgres, None),
        ("integer", None, Some(0), Postgres, Some(0)),
        ("double precision", None, None, Postgres, None),
        (
            "timestamp without time zone",
            Some("timestamp(3) without time zone"),
            None,
            Postgres,
            Some(3),
        ),
        ("timestamp with time zone", None, None, Postgres, Some(6)),
        ("datetime", None, None, Mysql, Some(0)),
        ("datetime", Some("datetime(6)"), None, Mysql, Some(6)),
        ("time", None, None, Mysql, Some(0)),
        ("date", None, None, Mysql, None),
        // The type's own digits, when the driver doesn't report them.
        ("numeric", Some("numeric(10,3)"), None, Postgres, Some(3)),
        ("decimal", Some("decimal(10)"), None, Mysql, Some(0)),
        ("decimal", None, None, Mysql, Some(0)),
        ("tinyint", Some("tinyint(1)"), None, Mysql, Some(0)),
        ("bit", None, None, Mysql, Some(0)),
        ("money", None, None, Postgres, Some(2)),
        ("float", Some("float(7,2)"), Some(2), Mysql, Some(2)),
        ("float", None, None, Mysql, None),
        ("datetime", None, None, Mssql, Some(3)),
        ("DECIMAL(10,2)", None, Some(2), Sqlite, None),
    ] {
        let column = TableColumn {
            full_type: full_type.map(str::to_string),
            numeric_scale: scale,
            ..column(data_type)
        };
        let name = full_type.unwrap_or(data_type);
        assert_eq!(scale_of(&column, Some(dialect)), expected, "{name}");
    }
}
