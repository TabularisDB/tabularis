//! Writes one value as a literal of an SQL dialect.

use super::rules::Kind;
use super::value::{
    canonical_datetime, decimal_of, hex, is_zero_date, normalize_decimal, parse_datetime, Cell,
};
use crate::application::table_transfers::sqlite_real;
use crate::drivers::driver_trait::SqlDialect;
use crate::drivers::sql_syntax::LiteralStyle;
use crate::dump_utils::DumpDialect;

/// Digits a double holds for sure. SQLite turns a longer decimal into one.
const EXACT_DIGITS: usize = 15;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScriptDialect {
    Postgres,
    Mysql,
    Sqlite,
}

impl ScriptDialect {
    /// `None` for a dialect no statement has been verified on.
    pub fn new(dialect: Option<SqlDialect>) -> Option<Self> {
        match dialect? {
            SqlDialect::Postgres => Some(Self::Postgres),
            SqlDialect::Mysql => Some(Self::Mysql),
            SqlDialect::Sqlite => Some(Self::Sqlite),
            _ => None,
        }
    }
}

/// A value that can't be written exactly in the target's SQL.
#[derive(Debug, PartialEq, Eq)]
pub struct NotExact;

/// How a dialect writes its values, for the type of the column they are for.
#[derive(Clone, Copy)]
pub struct Literals<'a> {
    pub dialect: ScriptDialect,
    pub sql: &'a DumpDialect,
}

impl Literals<'_> {
    pub fn literal(&self, cell: &Cell, kind: Kind) -> Result<String, NotExact> {
        use ScriptDialect::*;
        Ok(match cell {
            Cell::Null => "NULL".to_string(),
            Cell::Partial(_) | Cell::Inexact(_) => return Err(NotExact),
            Cell::Bool(value) => self.boolean(*value, kind),
            Cell::Number(text) => match (kind, text.as_ref()) {
                (Kind::Bool, "1") => self.boolean(true, kind),
                (Kind::Bool, "0") => self.boolean(false, kind),
                // A MySQL `tinyint(1)` holds more than two values.
                (Kind::Bool, _) if self.dialect == Postgres => return Err(NotExact),
                _ => self.number(text, kind)?,
            },
            Cell::Real(value) => self.real(*value, kind)?,
            Cell::Text(text) => self.text(text, kind)?,
            Cell::RawText(bytes) => match self.dialect {
                Sqlite => format!("CAST(X'{}' AS TEXT)", hex(bytes)),
                Postgres | Mysql => return Err(NotExact),
            },
            Cell::Bytes(bytes) => match self.dialect {
                Postgres => format!("E'\\\\x{}'", hex(bytes)),
                Mysql | Sqlite => format!("X'{}'", hex(bytes)),
            },
        })
    }

    fn boolean(&self, value: bool, kind: Kind) -> String {
        match (self.dialect, kind) {
            (ScriptDialect::Postgres, Kind::Bool) => if value { "TRUE" } else { "FALSE" }.into(),
            (_, Kind::Text | Kind::Char | Kind::Other) => {
                self.sql.escape_string(&value.to_string())
            }
            _ => u8::from(value).to_string(),
        }
    }

    fn number(&self, text: &str, kind: Kind) -> Result<String, NotExact> {
        let plain = text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'.' | b'-'));
        // Against a text column, `WHERE code = 7` would also match `007`.
        let as_text = matches!(kind, Kind::Text | Kind::Char | Kind::Uuid | Kind::Json)
            || (self.dialect == ScriptDialect::Postgres
                && matches!(kind, Kind::Bits | Kind::Other))
            || !plain;
        if as_text {
            return Ok(self.sql.escape_string(text));
        }
        if self.dialect != ScriptDialect::Sqlite || text.parse::<i64>().is_ok() {
            return Ok(text.to_string());
        }
        // The rest is a double to SQLite.
        let real: f64 = text.parse().map_err(|_| NotExact)?;
        if matches!(kind, Kind::Float { .. })
            || decimal_of(&Cell::Real(real)) == normalize_decimal(text)
        {
            let digits = text.bytes().filter(u8::is_ascii_digit).count();
            return Ok(if digits <= EXACT_DIGITS {
                text.to_string()
            } else {
                sqlite_real(real)
            });
        }
        match kind {
            // A column without a type keeps the digits as text.
            Kind::Other | Kind::Binary => Ok(self.sql.escape_string(text)),
            // Any other turns the text into a double too.
            _ => Err(NotExact),
        }
    }

    fn real(&self, value: f64, kind: Kind) -> Result<String, NotExact> {
        if self.dialect == ScriptDialect::Sqlite {
            // SQLite stores no NaN: it reads one back as NULL.
            return if value.is_nan() {
                Err(NotExact)
            } else {
                Ok(sqlite_real(value))
            };
        }
        if !value.is_finite() {
            let name = match value {
                _ if value.is_nan() => "NaN",
                _ if value > 0.0 => "Infinity",
                _ => "-Infinity",
            };
            return match self.dialect {
                ScriptDialect::Postgres => Ok(format!("'{name}'")),
                _ => Err(NotExact),
            };
        }
        // `{:?}` is the shortest text that reads back as the same double.
        let text = format!("{value:?}");
        match kind {
            Kind::Float { .. } => Ok(text),
            _ => self.literal(
                &Cell::number(normalize_decimal(&text).unwrap_or(text)),
                kind,
            ),
        }
    }

    fn text(&self, text: &str, kind: Kind) -> Result<String, NotExact> {
        use ScriptDialect::*;
        if self.dialect != Sqlite && matches!(kind, Kind::Date | Kind::DateTime { .. }) {
            match (parse_datetime(text), kind) {
                (Some(at), Kind::Date) if at.time() != chrono::NaiveTime::MIN => {
                    return Err(NotExact)
                }
                (Some(at), Kind::Date) => return self.quote(&at.date().to_string()),
                (Some(_), Kind::DateTime { zoned }) => {
                    let moment = canonical_datetime(text).ok_or(NotExact)?;
                    // MySQL takes no `T`, `Z` or offset before 8.0.19, and a
                    // PostgreSQL `timestamp` ignores the offset. Without one,
                    // the session's time zone would apply to a `timestamptz`.
                    let offset = if self.dialect == Postgres && zoned {
                        "+00"
                    } else {
                        ""
                    };
                    return Ok(self.sql.escape_string(&format!("{moment}{offset}")));
                }
                // Zero dates only exist in MySQL. Infinity and the years
                // before Christ or after 9999 don't.
                (None, _) if is_zero_date(text) != (self.dialect == Mysql) => return Err(NotExact),
                _ => {}
            }
        }
        self.quote(text)
    }

    /// A string literal. Carriage returns and NULs are spelled out: clients
    /// and editors turn a raw `\r\n` into `\n`, and refuse or drop a NUL. A
    /// PostgreSQL text with a backslash says how to read it, which otherwise
    /// depends on the session's `standard_conforming_strings`.
    fn quote(&self, text: &str) -> Result<String, NotExact> {
        use ScriptDialect::*;
        let plain =
            !text.contains(['\r', '\0']) && !(self.dialect == Postgres && text.contains('\\'));
        Ok(match self.dialect {
            _ if plain => self.sql.escape_string(text),
            // PostgreSQL text can't hold a NUL.
            Postgres if text.contains('\0') => return Err(NotExact),
            Postgres => {
                let text = text.replace('\\', "\\\\").replace('\'', "''");
                format!("E'{}'", text.replace('\r', "\\r"))
            }
            Mysql if self.sql.string_escape == LiteralStyle::Mysql => {
                self.sql.escape_string(text).replace('\r', "\\r")
            }
            // `CAST` follows the session's collation; `CHAR(13 USING …)` doesn't,
            // and `replace` refuses to mix two.
            Mysql => self.spelled_out(text, |code| format!("CAST(X'{code:02X}' AS CHAR)")),
            Sqlite => self.spelled_out(text, |code| format!("char({code})")),
        })
    }

    /// `text` with a mark for each carriage return and NUL, which the server
    /// replaces with the character.
    fn spelled_out(&self, text: &str, character: impl Fn(u32) -> String) -> String {
        let mut text = text.to_string();
        let mut marks = Vec::new();
        for (control, name) in [('\0', "\\0"), ('\r', "\\r")] {
            if !text.contains(control) {
                continue;
            }
            let mut mark = name.to_string();
            while text.contains(&mark) {
                mark.push('_');
            }
            text = text.replace(control, &mark);
            marks.push((mark, u32::from(control)));
        }
        marks
            .into_iter()
            .fold(self.sql.escape_string(&text), |sql, (mark, code)| {
                let mark = self.sql.escape_string(&mark);
                format!("replace({sql}, {mark}, {})", character(code))
            })
    }
}
