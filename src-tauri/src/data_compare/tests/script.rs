use crate::data_compare::engine::DiffRow;
use crate::data_compare::literal::{NotExact, ScriptDialect};
use crate::data_compare::model::{CompareScript, DiffKind, KindSelection, ScriptSelection};
use crate::data_compare::rules::{
    kind_of, max_length_of, rule_for, scale_of, sqlite_affinity, Affinity, Kind,
};
use crate::data_compare::script::{build_script, Numbering, ScriptColumn, ScriptTarget};
use crate::data_compare::value::Cell;
use crate::drivers::driver_trait::SqlDialect;
use crate::drivers::sql_syntax::LiteralStyle;
use crate::models::TableColumn;

const ALL: usize = 1 << 30;

/// A column that was compared with one of the same kind.
fn column(name: &str, kind: Kind, is_key: bool) -> ScriptColumn {
    ScriptColumn {
        name: name.to_string(),
        kind,
        data_type: String::new(),
        declared: String::new(),
        same_type: true,
        nullable: true,
        affinity: Affinity::None,
        rule: rule_for(kind, kind, false),
        is_key,
        insert: true,
        numbering: Numbering::No,
        scale: None,
        max_length: None,
        on_update: false,
        keeps_updates: false,
    }
}

#[test]
fn an_update_leaves_an_equal_on_update_column_alone() {
    let mut target = target(ScriptDialect::Mysql);
    target.columns[2].on_update = true;
    let row = |changed: &[u32]| DiffRow {
        kind: DiffKind::Update,
        source: Some(vec![Cell::number("1"), Cell::text("a"), Cell::Bool(true)].into()),
        target: Some(vec![Cell::number("1"), Cell::text("b"), Cell::Bool(false)].into()),
        changed: changed.into(),
    };
    let name = target.columns[2].name.clone();
    let itself = format!(", `{name}` = `{name}` WHERE");
    assert!(script(&target, &[row(&[1])]).sql.contains(&itself));
    assert!(!script(&target, &[row(&[1, 2])]).sql.contains(&itself));
}

fn target(dialect: ScriptDialect) -> ScriptTarget {
    let (sql, table_ref) = match dialect {
        ScriptDialect::Mysql => (super::dialect("mysql"), "`users`"),
        ScriptDialect::Sqlite => (super::dialect("sqlite"), "\"users\""),
        ScriptDialect::Postgres => (super::dialect("postgres"), "\"public\".\"users\""),
    };
    ScriptTarget {
        dialect,
        sql,
        table_ref: table_ref.to_string(),
        columns: vec![
            column("id", Kind::Number, true),
            column("name", Kind::Text, false),
            column("active", Kind::Bool, false),
        ],
        exact_keys: false,
        keeps_deletes: false,
        lenient: false,
    }
}

fn cells(id: &str, name: &str, active: bool) -> Box<[Cell]> {
    vec![Cell::number(id), Cell::text(name), Cell::Bool(active)].into()
}

fn rows() -> Vec<DiffRow> {
    vec![
        DiffRow {
            kind: DiffKind::Insert,
            source: Some(cells("1", "it's", true)),
            target: None,
            changed: Box::default(),
        },
        DiffRow {
            kind: DiffKind::Update,
            source: Some(cells("2", "new", false)),
            target: Some(cells("2", "old", false)),
            changed: vec![1].into(),
        },
        DiffRow {
            kind: DiffKind::Delete,
            source: None,
            target: Some(cells("3", "gone", true)),
            changed: Box::default(),
        },
        DiffRow {
            kind: DiffKind::Insert,
            source: Some(cells("4", "d", false)),
            target: None,
            changed: Box::default(),
        },
    ]
}

fn everything() -> ScriptSelection {
    let all = KindSelection {
        all: true,
        except: Default::default(),
    };
    ScriptSelection {
        insert: all.clone(),
        update: all.clone(),
        delete: all,
    }
}

fn script(target: &ScriptTarget, rows: &[DiffRow]) -> CompareScript {
    build_script(target, rows, &everything(), true, ALL)
}

#[test]
fn deletes_then_updates_then_inserts() {
    let script = script(&target(ScriptDialect::Postgres), &rows());
    assert_eq!(
        script.sql,
        "BEGIN;\n\
         DELETE FROM \"public\".\"users\" WHERE \"id\" = 3;\n\
         UPDATE \"public\".\"users\" SET \"name\" = 'new' WHERE \"id\" = 2;\n\
         INSERT INTO \"public\".\"users\" (\"id\", \"name\", \"active\") VALUES\n\
         (1, 'it''s', TRUE),\n\
         (4, 'd', FALSE);\n\
         COMMIT;\n"
    );
    assert_eq!((script.deletes, script.updates, script.inserts), (1, 1, 2));
    assert_eq!(script.total_bytes, script.sql.len());
    assert!(!script.cut);
}

#[test]
fn mysql_and_sqlite_write_their_own_sql() {
    let mysql = script(&target(ScriptDialect::Mysql), &rows()).sql;
    assert!(mysql.starts_with("START TRANSACTION;\nDELETE FROM `users` WHERE `id` = 3;\n"));
    assert!(mysql.contains("(4, 'd', 0);"));
    let sqlite = script(&target(ScriptDialect::Sqlite), &rows()).sql;
    assert!(sqlite.starts_with("BEGIN;\nDELETE FROM \"users\" WHERE \"id\" = 3;\n"));
}

#[test]
fn only_the_selected_rows_are_written() {
    let target = target(ScriptDialect::Postgres);
    let build = |selection: ScriptSelection| build_script(&target, &rows(), &selection, false, ALL);
    let none = build(ScriptSelection::default());
    assert_eq!((none.sql.as_str(), none.inserts), ("", 0));
    let some = build(ScriptSelection {
        insert: KindSelection {
            all: true,
            except: [0].into(),
        },
        delete: KindSelection {
            all: false,
            except: [2].into(),
        },
        ..ScriptSelection::default()
    });
    assert_eq!((some.deletes, some.updates, some.inserts), (1, 0, 1));
    assert!(!some.sql.contains("BEGIN"));
    assert!(some.sql.contains("(4, 'd', FALSE);"));
}

#[test]
fn a_preview_is_cut_but_counts_everything() {
    let target = target(ScriptDialect::Postgres);
    let whole = script(&target, &rows());
    for max_bytes in 0..whole.sql.len() {
        let preview = build_script(&target, &rows(), &everything(), true, max_bytes);
        assert!(preview.sql.len() <= max_bytes + 1);
        assert!(whole.sql.starts_with(&preview.sql), "{max_bytes}");
        assert!(preview.sql.is_empty() || preview.sql.ends_with('\n'));
        assert_eq!(preview.total_bytes, whole.total_bytes);
        assert_eq!(preview.inserts, 2);
    }
    let preview = build_script(&target, &rows(), &everything(), true, 210);
    assert!(preview.cut);
    assert!(preview.sql.contains("VALUES\n"), "{}", preview.sql);
}

#[test]
fn a_row_that_cant_be_written_is_left_out_and_counted() {
    let target = target(ScriptDialect::Postgres);
    let mut rows = rows();
    if let Some(source) = rows[0].source.as_deref_mut() {
        source[1] = Cell::text("nul\0here");
    }
    if let Some(source) = rows[1].source.as_deref_mut() {
        source[1] = Cell::Partial("BLOB:9999999:…".into());
    }
    let result = script(&target, &rows);
    assert_eq!((result.left_out, result.updates, result.inserts), (2, 0, 1));
    assert!(!result.sql.contains("UPDATE"));
    // With nothing left there is no empty transaction either.
    let nothing = script(&target, &rows[..2]);
    assert_eq!((nothing.sql.as_str(), nothing.left_out), ("", 2));
}

#[test]
fn literals_follow_the_target_column() {
    use Kind::*;
    #[allow(non_upper_case_globals)]
    const Double: Kind = Float { single: false };
    let postgres = target(ScriptDialect::Postgres);
    let mysql = target(ScriptDialect::Mysql);
    let sqlite = target(ScriptDialect::Sqlite);
    let zoned = DateTime { zoned: true };
    let plain = DateTime { zoned: false };
    let bytes = Cell::Bytes(vec![0, 0xAB].into());
    for (target, cell, kind, expected) in [
        (&postgres, Cell::Null, Number, "NULL"),
        (
            &postgres,
            Cell::number("9223372036854775807"),
            Number,
            "9223372036854775807",
        ),
        (&postgres, Cell::number("007"), Text, "'007'"),
        (&postgres, Cell::number("1"), Bool, "TRUE"),
        (&postgres, Cell::Bool(true), Number, "1"),
        (&postgres, Cell::Real(f64::NAN), Double, "'NaN'"),
        (
            &postgres,
            Cell::Real(1e21),
            Number,
            "1000000000000000000000",
        ),
        (&postgres, Cell::number("5"), Other, "'5'"),
        (&postgres, bytes.clone(), Binary, r"E'\\x00AB'"),
        (
            &postgres,
            Cell::text("2024-05-01T10:00:00Z"),
            zoned,
            "'2024-05-01 10:00:00+00'",
        ),
        (
            &postgres,
            Cell::text("2024-05-01T10:00:00+02:00"),
            plain,
            "'2024-05-01 08:00:00'",
        ),
        (&postgres, Cell::Real(1.0), Bool, "TRUE"),
        (&postgres, Cell::text("infinity"), zoned, "'infinity'"),
        (
            &postgres,
            Cell::text("0044-03-15 BC"),
            Date,
            "'0044-03-15 BC'",
        ),
        (&postgres, Cell::text(r"a\"), Text, r"E'a\\'"),
        (&mysql, Cell::text(r"a\"), Text, r"'a\\'"),
        (
            &mysql,
            Cell::text("2024-05-01T10:00:00.5+02:00"),
            plain,
            "'2024-05-01 08:00:00.5'",
        ),
        (&mysql, Cell::Bool(true), Bool, "1"),
        (&mysql, bytes.clone(), Binary, "X'00AB'"),
        (&mysql, Cell::number("2"), Bool, "2"),
        (&mysql, Cell::text("0000-00-00"), Date, "'0000-00-00'"),
        (&mysql, Cell::text("2024-00-00"), plain, "'2024-00-00'"),
        (&mysql, Cell::Real(0.1), Double, "0.1"),
        (&sqlite, bytes, Binary, "X'00AB'"),
        (
            &sqlite,
            Cell::text("a\0b"),
            Text,
            r"replace('a\0b', '\0', char(0))",
        ),
        (
            &sqlite,
            Cell::RawText(vec![0xFF].into()),
            Text,
            "CAST(X'FF' AS TEXT)",
        ),
        // Without a type nothing turns the digits into a double.
        (
            &sqlite,
            Cell::number("12345678901234567.25"),
            Other,
            "'12345678901234567.25'",
        ),
        (
            &sqlite,
            Cell::number("18446744073709551615"),
            Text,
            "'18446744073709551615'",
        ),
        (
            &sqlite,
            Cell::number("-9223372036854775808"),
            Number,
            "-9223372036854775808",
        ),
        // More digits than any double is sure to hold, but this one does.
        (
            &sqlite,
            Cell::number("0.30000000000000004"),
            Number,
            "(1351079888211149.0 / 4503599627370496)",
        ),
        (&sqlite, Cell::number("12.5"), Number, "12.5"),
        (
            &sqlite,
            Cell::text("2024-05-01T10:00:00Z"),
            plain,
            "'2024-05-01T10:00:00Z'",
        ),
    ] {
        assert_eq!(
            target.literal(&cell, kind).as_deref(),
            Ok(expected),
            "{:?} {cell:?} {kind:?}",
            target.dialect
        );
    }
    for (target, cell, kind) in [
        (&mysql, Cell::Real(f64::NAN), Double),
        (&sqlite, Cell::Real(f64::NAN), Double),
        (&postgres, Cell::text("a\0"), Text),
        // The column would turn these into the nearest double.
        (&sqlite, Cell::number("18446744073709551615"), Number),
        (&sqlite, Cell::number("1234567890.1234567891"), Number),
        (&postgres, Cell::number("2"), Bool),
        (&postgres, Cell::text("0000-00-00"), Date),
        (&postgres, Cell::text("2024-01-01 10:00:00"), Date),
        (&mysql, Cell::text("2024-01-01 10:00:00"), Date),
        (&mysql, Cell::text("infinity"), zoned),
        (&mysql, Cell::text("0044-03-15 10:00:00 BC"), plain),
    ] {
        assert_eq!(
            target.literal(&cell, kind),
            Err(NotExact),
            "{:?} {cell:?} {kind:?}",
            target.dialect
        );
    }
}

/// A raw `\r\n` in a script becomes `\n` in many a client and editor.
#[test]
fn carriage_returns_are_spelled_out() {
    let mysql = target(ScriptDialect::Mysql);
    let mut standard = target(ScriptDialect::Mysql);
    standard.sql.string_escape = LiteralStyle::Standard;
    let text = "it's\r\n\\";
    for (target, text, expected) in [
        (&mysql, text, "'it''s\\r\n\\\\'"),
        (
            &standard,
            text,
            "replace('it''s\\r\n\\', '\\r', CAST(X'0D' AS CHAR))",
        ),
        (&target(ScriptDialect::Postgres), text, "E'it''s\\r\n\\\\'"),
        (
            &target(ScriptDialect::Sqlite),
            text,
            "replace('it''s\\r\n\\', '\\r', char(13))",
        ),
        // The mark is one the text doesn't have.
        (
            &target(ScriptDialect::Sqlite),
            "\\r \\r_ \r \0",
            r"replace(replace('\r \r_ \r__ \0', '\0', char(0)), '\r__', char(13))",
        ),
    ] {
        assert_eq!(
            target.literal(&Cell::text(text), Kind::Text).as_deref(),
            Ok(expected),
            "{:?}",
            target.dialect
        );
    }
}

#[test]
fn a_value_the_column_would_round_is_left_out() {
    let mut target = target(ScriptDialect::Postgres);
    target.columns[1] = ScriptColumn {
        scale: Some(2),
        ..column("price", Kind::Number, false)
    };
    target.columns[2] = ScriptColumn {
        scale: Some(3),
        ..column("at", Kind::DateTime { zoned: false }, false)
    };
    let row = |price: &str, at: &str| DiffRow {
        kind: DiffKind::Insert,
        source: Some(vec![Cell::number("1"), Cell::number(price), Cell::text(at)].into()),
        target: None,
        changed: Box::default(),
    };
    for (price, at, left_out) in [
        ("1.2500", "2024-01-01 10:00:00.120000", 0),
        ("1.255", "2024-01-01 10:00:00", 1),
        ("1", "2024-01-01 10:00:00.1234", 1),
    ] {
        assert_eq!(script(&target, &[row(price, at)]).left_out, left_out);
    }
}

/// Type, length and scale of a target column, the kind of its source, and
/// values it keeps and values it doesn't.
type Conversion = (
    &'static str,
    (Option<u64>, Option<i32>),
    Kind,
    Vec<Cell>,
    Vec<Cell>,
);

fn check_conversions(dialect: ScriptDialect, conversions: Vec<Conversion>) {
    let sql_dialect = Some(match dialect {
        ScriptDialect::Postgres => SqlDialect::Postgres,
        ScriptDialect::Mysql => SqlDialect::Mysql,
        ScriptDialect::Sqlite => SqlDialect::Sqlite,
    });
    for (data_type, (length, scale), source, kept, changed) in conversions {
        let declared: TableColumn = serde_json::from_value(serde_json::json!({
            "name": "c", "data_type": data_type, "is_pk": false, "is_nullable": true,
            "is_auto_increment": false, "character_maximum_length": length,
            "numeric_scale": scale,
        }))
        .expect("a column");
        let kind = kind_of(&declared, sql_dialect);
        let mut target = target(dialect);
        target.columns = vec![ScriptColumn {
            data_type: data_type.to_string(),
            declared: data_type.to_ascii_lowercase(),
            same_type: source == kind,
            affinity: sqlite_affinity(&declared),
            rule: rule_for(source, kind, false),
            scale: scale_of(&declared, sql_dialect),
            max_length: max_length_of(&declared, sql_dialect),
            ..column("c", kind, false)
        }];
        for (cells, left_out) in [(kept, 0), (changed, 1)] {
            for cell in cells {
                let row = DiffRow {
                    kind: DiffKind::Insert,
                    source: Some(vec![cell.clone()].into()),
                    target: None,
                    changed: Box::default(),
                };
                assert_eq!(
                    script(&target, &[row]).left_out,
                    left_out,
                    "{dialect:?}: {cell:?} of {source:?} into {data_type}"
                );
            }
        }
    }
}

const DOUBLE: Kind = Kind::Float { single: false };
const ANY: (Option<u64>, Option<i32>) = (None, None);

fn texts(values: &[&str]) -> Vec<Cell> {
    values.iter().map(|&value| Cell::text(value)).collect()
}

fn numbers(values: &[&str]) -> Vec<Cell> {
    values.iter().map(|&value| Cell::number(value)).collect()
}

fn bytes(value: &[u8]) -> Cell {
    Cell::Bytes(value.into())
}

#[test]
fn values_a_mysql_column_would_change_are_left_out() {
    use Kind::*;
    let plain = DateTime { zoned: false };
    check_conversions(
        ScriptDialect::Mysql,
        vec![
            (
                "double",
                ANY,
                Number,
                numbers(&["9007199254740992", "0.1", "1152921504606846976"]),
                numbers(&["9007199254740993", "0.12345678901234567891"]),
            ),
            (
                "double",
                ANY,
                DOUBLE,
                vec![Cell::Real(1e300), Cell::Real(5e-324), Cell::Real(-0.0)],
                vec![Cell::Real(f64::NAN)],
            ),
            (
                "float",
                ANY,
                DOUBLE,
                vec![Cell::Real(0.1), Cell::Real(0.3333333432674408)],
                vec![
                    Cell::Real(0.3333333333333333),
                    Cell::Real(1e300),
                    Cell::Real(1e-320),
                ],
            ),
            (
                "float",
                (None, Some(2)),
                DOUBLE,
                vec![Cell::Real(1.25)],
                vec![Cell::Real(1.255)],
            ),
            (
                "int",
                (None, Some(0)),
                Text,
                texts(&["7", "007", " 7 ", "1e2"]),
                texts(&["x", "", "1.5"]),
            ),
            ("int", ANY, Binary, vec![], vec![bytes(b"A")]),
            ("bit", ANY, Number, numbers(&["5"]), numbers(&["1.5"])),
            (
                "year",
                ANY,
                Number,
                numbers(&["0", "1999"]),
                numbers(&["24", "99"]),
            ),
            ("text", ANY, Binary, vec![], vec![bytes(b"A")]),
            (
                "varchar",
                (Some(3), None),
                Text,
                texts(&["abc", "é漢🎉", ""]),
                texts(&["abcd", "ab  "]),
            ),
            (
                "enum('a','it''s','2','d\\\\e')",
                ANY,
                Text,
                texts(&["a", "it's", "2", "d\\e"]),
                texts(&["1", "A", ""]),
            ),
            (
                "set('a','b')",
                ANY,
                Text,
                texts(&["a", "a,b", ""]),
                texts(&["3", "a,c", "b,a", "a,a", "a,"]),
            ),
            (
                "binary",
                (Some(2), None),
                Binary,
                vec![bytes(b"ab")],
                vec![bytes(b"a"), Cell::text("ab")],
            ),
            (
                "varbinary",
                (Some(2), None),
                Binary,
                vec![bytes(b"a")],
                vec![bytes(b"abc")],
            ),
            (
                "date",
                ANY,
                Text,
                texts(&["2024-05-01", "2024-05-01 00:00:00", "0000-00-00"]),
                texts(&[
                    "24-05-01",
                    "2024.05.01",
                    "2024-05-01 10:00:00",
                    "0000-00-00 x",
                    "infinity",
                ]),
            ),
            ("datetime", ANY, Number, vec![], numbers(&["20240501"])),
            (
                "datetime",
                ANY,
                plain,
                texts(&["2024-05-01 10:00:00.000"]),
                texts(&["2024-05-01 10:00:00.5"]),
            ),
            (
                "time",
                ANY,
                Time,
                texts(&["-838:59:59"]),
                texts(&["1000", "10:00:00+02", "10:00:00.5"]),
            ),
            (
                "json",
                ANY,
                Json,
                texts(&[
                    "[0.1,1e3,18446744073709551615]",
                    r#"{"a\"1.23456789012345678901":"\\"}"#,
                ]),
                texts(&[
                    "[1.23456789012345678901]",
                    "[36893488147419103233]",
                    r#"{"a":1,"a":2}"#,
                    "nope",
                ]),
            ),
        ],
    );
}

#[test]
fn values_a_postgres_column_would_change_are_left_out() {
    use Kind::*;
    let (plain, zoned) = (DateTime { zoned: false }, DateTime { zoned: true });
    check_conversions(
        ScriptDialect::Postgres,
        vec![
            (
                "real",
                ANY,
                DOUBLE,
                vec![Cell::Real(0.1), Cell::Real(f64::INFINITY)],
                vec![Cell::Real(0.123456789)],
            ),
            // More decimals than Rust can format.
            (
                "real",
                ANY,
                Text,
                texts(&["0.5"]),
                texts(&[&format!("0.{}", "1".repeat(70_000))]),
            ),
            (
                "numeric",
                ANY,
                DOUBLE,
                vec![Cell::Real(f64::NAN), Cell::Real(1e-320)],
                vec![],
            ),
            (
                "integer",
                (None, Some(0)),
                DOUBLE,
                vec![Cell::Real(2.0)],
                vec![Cell::Real(f64::NAN), Cell::Real(2.5)],
            ),
            ("text", ANY, Binary, vec![], vec![bytes(b"A")]),
            ("bytea", ANY, Text, vec![], texts(&["ab", "\\x41"])),
            (
                "boolean",
                ANY,
                Text,
                texts(&["t", "FALSE", "1"]),
                texts(&["yes", "2"]),
            ),
            ("bit(3)", (Some(3), None), Bits, texts(&["101"]), vec![]),
            ("bit(3)", (Some(3), None), Number, vec![], numbers(&["101"])),
            (
                "date",
                ANY,
                Text,
                texts(&["2024-05-01", "0044-03-15 BC", "infinity"]),
                texts(&[
                    "today",
                    "05/01/2024",
                    "0000-05-01",
                    "0044-03-15 10:00:00 BC",
                ]),
            ),
            (
                "timestamp with time zone",
                ANY,
                zoned,
                texts(&["10000-01-01 00:00:00+00", "0044-03-15 10:00:00+00 BC"]),
                texts(&["10000-01-01 00:00:00", "10000-01-01", "now"]),
            ),
            (
                "timestamp without time zone",
                ANY,
                plain,
                texts(&["10000-01-01 00:00:00"]),
                texts(&["10000-01-01 00:00:00+02", "10000-01-01 00:00:00.1234567"]),
            ),
            (
                "time without time zone",
                ANY,
                Time,
                texts(&["10:00:00"]),
                texts(&["10:00:00+02", "-10:00:00", "now"]),
            ),
            (
                "time with time zone",
                ANY,
                Time,
                texts(&["10:00:00+02"]),
                texts(&["10:00:00"]),
            ),
            (
                "uuid",
                ANY,
                Text,
                texts(&["A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11"]),
                texts(&["a0eebc999c0b4ef8bb6d6bb9bd380a11", "x"]),
            ),
            (
                "json",
                ANY,
                Json,
                texts(&[r#"{"a":1,"a":2}"#]),
                texts(&["nope"]),
            ),
            (
                "jsonb",
                ANY,
                Json,
                texts(&["[1.23456789012345678901]"]),
                texts(&[r#"{"a":1,"a":2}"#]),
            ),
        ],
    );
}

#[test]
fn values_a_sqlite_column_would_change_are_left_out() {
    use Kind::*;
    check_conversions(
        ScriptDialect::Sqlite,
        vec![
            (
                "STRING",
                ANY,
                Text,
                texts(&["abc", "", "1e", "0x10", "1 2"]),
                texts(&["007", "7", " 7\n", "-1.50", "1e5", "+3"]),
            ),
            (
                "UUID",
                ANY,
                Uuid,
                texts(&["a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"]),
                texts(&["00000000000000000000000000000001"]),
            ),
            (
                "REAL",
                ANY,
                Number,
                numbers(&["9007199254740992", "0.1"]),
                numbers(&["9007199254740993", "0.12345678901234567891"]),
            ),
            (
                "DECIMAL(30,10)",
                ANY,
                Number,
                numbers(&["9223372036854775807", "0.5"]),
                numbers(&["18446744073709551615"]),
            ),
            (
                "STRING",
                ANY,
                Number,
                numbers(&["7"]),
                numbers(&["12345678901234567890123"]),
            ),
            (
                "TEXT",
                ANY,
                DOUBLE,
                vec![Cell::Real(0.30000000000000004)],
                vec![Cell::Real(f64::INFINITY)],
            ),
            (
                "TEXT",
                ANY,
                Text,
                vec![Cell::text("007"), bytes(b"A"), Cell::RawText([0xFF].into())],
                vec![],
            ),
            (
                "JSON",
                ANY,
                Json,
                texts(&["1.50", "[1]", "null"]),
                texts(&["12345678901234567890123"]),
            ),
            (
                "BLOB",
                ANY,
                Number,
                numbers(&["7"]),
                numbers(&["12345678901234567890123"]),
            ),
        ],
    );
    let mut text = target(ScriptDialect::Sqlite);
    text.columns = vec![ScriptColumn {
        affinity: Affinity::Text,
        rule: rule_for(DOUBLE, Kind::Text, false),
        ..column("c", Kind::Text, false)
    }];
    let row = DiffRow {
        kind: DiffKind::Insert,
        source: Some(vec![Cell::Real(0.30000000000000004)].into()),
        target: None,
        changed: Box::default(),
    };
    // SQLite itself would print 15 digits.
    assert!(script(&text, &[row])
        .sql
        .contains("('0.30000000000000004')"));
}

#[test]
fn mysql_modes_that_refuse_a_zero_are_lifted_when_there_is_one() {
    let mut target = target(ScriptDialect::Mysql);
    target.columns[0].numbering = Numbering::ByDefault;
    assert!(!script(&target, &rows()).sql.contains("sql_mode"));
    let mut zero = rows();
    if let Some(source) = zero[0].source.as_deref_mut() {
        source[0] = Cell::number("0");
    }
    let sql = script(&target, &zero).sql;
    assert!(sql.starts_with("SET @tabularis_sql_mode = @@session.sql_mode;\nSET sql_mode = "));
    assert!(sql.ends_with("COMMIT;\nSET sql_mode = @tabularis_sql_mode;\n"));
    // A zero that isn't written needs nothing, and neither does another target.
    target.columns[0].insert = false;
    assert!(!script(&target, &zero).sql.contains("sql_mode"));
    target.columns[1] = column("born", Kind::Date, false);
    if let Some(source) = zero[1].source.as_deref_mut() {
        source[1] = Cell::text("2024-00-00");
    }
    assert!(script(&target, &zero).sql.contains("sql_mode"));
}

#[test]
fn a_key_that_isnt_the_primary_key_is_matched_exactly() {
    let mut mysql = target(ScriptDialect::Mysql);
    mysql.columns = vec![
        column("code", Kind::Text, true),
        column("name", Kind::Text, false),
    ];
    let rows = [DiffRow {
        kind: DiffKind::Delete,
        source: None,
        target: Some(vec![Cell::text("Ab"), Cell::Null].into()),
        changed: Box::default(),
    }];
    assert!(script(&mysql, &rows).sql.contains("WHERE `code` = 'Ab';"));
    mysql.exact_keys = true;
    assert!(script(&mysql, &rows).sql.contains(
        "WHERE `code` = 'Ab' AND CAST(CONVERT(`code` USING utf8mb4) AS BINARY) = \
         CAST(CONVERT('Ab' USING utf8mb4) AS BINARY);"
    ));
    let sqlite = ScriptTarget {
        columns: mysql.columns.clone(),
        exact_keys: true,
        ..target(ScriptDialect::Sqlite)
    };
    assert!(script(&sqlite, &rows)
        .sql
        .contains("WHERE \"code\" = 'Ab' COLLATE BINARY;"));
    let mut postgres = ScriptTarget {
        columns: mysql.columns.clone(),
        exact_keys: true,
        ..target(ScriptDialect::Postgres)
    };
    assert!(script(&postgres, &rows)
        .sql
        .contains("WHERE \"code\" = 'Ab' AND \"code\"::text = 'Ab' COLLATE \"C\";"));
    // The text of an interval depends on the session.
    postgres.columns[0].kind = Kind::Other;
    assert!(script(&postgres, &rows).sql.contains(
        "WHERE \"code\" = 'Ab' AND \"code\"::text = COALESCE('Ab', \"code\")::text COLLATE \"C\";"
    ));
}

#[test]
fn an_update_finds_the_row_by_the_targets_own_key() {
    let mut target = target(ScriptDialect::Postgres);
    target.columns[0].kind = Kind::Text;
    let rows = [DiffRow {
        kind: DiffKind::Update,
        source: Some(vec![Cell::text("ABC"), Cell::text("new"), Cell::Null].into()),
        target: Some(vec![Cell::text("abc"), Cell::text("old"), Cell::Null].into()),
        changed: vec![1].into(),
    }];
    assert!(script(&target, &rows)
        .sql
        .contains("SET \"name\" = 'new' WHERE \"id\" = 'abc';"));
}

#[test]
fn numbered_columns() {
    let mut target = target(ScriptDialect::Postgres);
    target.columns[0].numbering = Numbering::Always;
    let sql = script(&target, &rows()).sql;
    assert!(sql.contains("(\"id\", \"name\", \"active\") OVERRIDING SYSTEM VALUE VALUES\n"));
    assert!(sql.ends_with(
        "-- SELECT setval(pg_get_serial_sequence('\"public\".\"users\"', 'id'), \
         (SELECT MAX(\"id\") FROM \"public\".\"users\"));\n"
    ));
    // Ignored, so the server numbers the new rows itself.
    target.columns[0].insert = false;
    let sql = script(&target, &rows()).sql;
    assert!(sql.contains("INSERT INTO \"public\".\"users\" (\"name\", \"active\") VALUES\n"));
    assert!(!sql.contains("setval"));
    // PostgreSQL refuses to change such a number, whatever the statement says.
    target.columns[1].numbering = Numbering::Always;
    assert_eq!(script(&target, &rows()).left_out, 1);
    target.columns[1].numbering = Numbering::ByDefault;
    assert_eq!(script(&target, &rows()).left_out, 0);
}

#[test]
fn a_mysql_timestamp_is_written_in_utc() {
    let mut target = target(ScriptDialect::Mysql);
    target.columns[1] = column("seen", Kind::DateTime { zoned: true }, false);
    let sql = script(&target, &rows()).sql;
    assert!(sql.starts_with(
        "SET @tabularis_time_zone = @@session.time_zone;\nSET time_zone = '+00:00';\nSTART"
    ));
    assert!(sql.ends_with("COMMIT;\nSET time_zone = @tabularis_time_zone;\n"));
}

#[test]
fn long_inserts_are_split() {
    let target = target(ScriptDialect::Sqlite);
    let rows: Vec<DiffRow> = (0..450)
        .map(|id| DiffRow {
            kind: DiffKind::Insert,
            source: Some(cells(&id.to_string(), "x", true)),
            target: None,
            changed: Box::default(),
        })
        .collect();
    assert_eq!(script(&target, &rows).sql.matches("INSERT INTO").count(), 3);
    let wide: Vec<DiffRow> = (0..4)
        .map(|id| DiffRow {
            kind: DiffKind::Insert,
            source: Some(cells(&id.to_string(), &"y".repeat(300_000), true)),
            target: None,
            changed: Box::default(),
        })
        .collect();
    assert_eq!(script(&target, &wide).sql.matches("INSERT INTO").count(), 2);
}

/// MySQL and SQLite put a number or the current time in its place.
#[test]
fn a_null_goes_only_where_it_stays_one() {
    let mut target = target(ScriptDialect::Mysql);
    let row = |kind| DiffRow {
        kind,
        source: Some(vec![Cell::number("1"), Cell::text("a"), Cell::Null].into()),
        target: Some(vec![Cell::number("1"), Cell::text("a"), Cell::Bool(true)].into()),
        changed: vec![2].into(),
    };
    let rows = [row(DiffKind::Insert), row(DiffKind::Update)];
    assert_eq!(script(&target, &rows).left_out, 0);
    target.columns[2].numbering = Numbering::ByDefault;
    assert_eq!(script(&target, &rows).left_out, 2);
    target.columns[2].numbering = Numbering::No;
    target.columns[2].nullable = false;
    assert_eq!(script(&target, &rows).left_out, 2);
}

#[test]
fn a_lenient_mysql_session_is_made_to_refuse_what_doesnt_fit() {
    let mut target = target(ScriptDialect::Mysql);
    target.lenient = true;
    let sql = script(&target, &rows()).sql;
    assert!(sql.starts_with(
        "SET @tabularis_sql_mode = @@session.sql_mode;\n\
         SET sql_mode = CONCAT(@@session.sql_mode, ',STRICT_ALL_TABLES');\nSTART TRANSACTION;\n"
    ));
    assert!(sql.ends_with("COMMIT;\nSET sql_mode = @tabularis_sql_mode;\n"));
    // Together with a zero, which takes other modes.
    target.columns[0].numbering = Numbering::ByDefault;
    let mut zero = rows();
    if let Some(source) = zero[0].source.as_deref_mut() {
        source[0] = Cell::number("0");
    }
    let sql = script(&target, &zero).sql;
    assert!(sql.contains(", ',NO_AUTO_VALUE_ON_ZERO,STRICT_ALL_TABLES');"));
    assert_eq!(sql.matches("SET sql_mode = ").count(), 2);
}

#[test]
fn an_empty_enum_in_a_key_finds_no_row() {
    let mut target = target(ScriptDialect::Mysql);
    target.columns[0].kind = Kind::Text;
    for (data_type, value, left_out) in [
        ("enum('a','')", "", 1),
        ("ENUM('a')", "", 1),
        ("enum('a','')", "a", 0),
        ("set('a')", "", 0),
        ("varchar", "", 0),
    ] {
        target.columns[0].data_type = data_type.to_string();
        let mut row = rows()[2].clone();
        if let Some(target) = row.target.as_deref_mut() {
            target[0] = Cell::text(value);
        }
        let script = script(&target, &[row]);
        assert_eq!(
            (script.deletes, script.left_out),
            (1 - left_out, left_out),
            "{data_type} {value}"
        );
    }
}

#[test]
fn deletes_that_would_reach_other_rows_are_left_out() {
    let mut target = target(ScriptDialect::Mysql);
    target.keeps_deletes = true;
    let script = script(&target, &rows());
    assert_eq!((script.deletes, script.left_out), (0, 1));
    assert_eq!((script.updates, script.inserts), (1, 2));
    assert!(!script.sql.contains("DELETE"));
}

/// Another row refers to the name, and would follow it.
#[test]
fn updates_that_would_reach_other_rows_are_left_out() {
    let mut target = target(ScriptDialect::Mysql);
    target.columns[1].keeps_updates = true;
    let changes = |changed: &[u32]| DiffRow {
        kind: DiffKind::Update,
        source: Some(cells("1", "a", true)),
        target: Some(cells("1", "b", false)),
        changed: changed.into(),
    };
    let script = script(&target, &[changes(&[1, 2]), changes(&[2])]);
    assert_eq!((script.updates, script.left_out), (1, 1));
    assert!(!script.sql.contains("`name` ="));
}

/// The session decides what a backslash is in a plain PostgreSQL string.
#[test]
fn a_postgres_text_says_how_its_backslashes_are_read() {
    let target = target(ScriptDialect::Postgres);
    for (cell, kind, expected) in [
        (Cell::text(r"C:\it's"), Kind::Text, r"E'C:\\it''s'"),
        (Cell::text(r"{a\b}"), Kind::Other, r"E'{a\\b}'"),
        (Cell::text("it's"), Kind::Text, "'it''s'"),
        (bytes(b"A"), Kind::Binary, r"E'\\x41'"),
    ] {
        assert_eq!(target.literal(&cell, kind).as_deref(), Ok(expected));
    }
}

#[test]
fn a_line_break_in_a_name_never_ends_a_comment() {
    for (table, column) in [
        ("\"t\nDROP TABLE victim; --\"", "id"),
        ("\"t\"", "id\rDROP TABLE victim; --"),
    ] {
        let mut target = target(ScriptDialect::Postgres);
        target.table_ref = table.to_string();
        target.columns[0].name = column.to_string();
        target.columns[0].numbering = Numbering::ByDefault;
        let sql = script(&target, &rows()).sql;
        assert!(sql.ends_with("COMMIT;\n"), "{sql}");
    }
}

#[test]
fn postgres_types_that_change_what_they_are_given() {
    let mut target = target(ScriptDialect::Postgres);
    let mut left_out = |column: ScriptColumn, text: &str| {
        target.columns = vec![column];
        let row = DiffRow {
            kind: DiffKind::Insert,
            source: Some(vec![Cell::text(text)].into()),
            target: None,
            changed: Box::default(),
        };
        script(&target, &[row]).left_out == 1
    };
    let other = |same_type| ScriptColumn {
        same_type,
        ..column("c", Kind::Other, false)
    };
    // `interval` into `interval(0)`, `numeric[]` into `numeric(10,2)[]`.
    assert!(left_out(other(false), "00:00:01.6"));
    assert!(!left_out(other(true), "00:00:01.6"));
    let name = ScriptColumn {
        data_type: "name".into(),
        ..column("c", Kind::Text, false)
    };
    assert!(!left_out(name.clone(), &"a".repeat(63)));
    assert!(left_out(name, &"a".repeat(64)));
    let hundreds = ScriptColumn {
        declared: "numeric(5,-2)".into(),
        ..column("c", Kind::Number, false)
    };
    assert!(left_out(hundreds, "123"));
}
