//! Writes the statements that make the target match the source.
//!
//! Values are written for the type of the target column and in the target's
//! dialect. A value that can't be written exactly leaves its row out and is
//! counted: nothing is changed silently.

use super::engine::DiffRow;
use super::literal::{Literals, NotExact, ScriptDialect};
use super::model::{CompareScript, DiffKind, ScriptSelection};
use super::rules::{Affinity, Kind, Rule};
use super::value::{
    bool_of, canonical_time, decimal_of, float_of, is_zero_date, json_of, normalize_decimal,
    parse_datetime, same_under, Cell,
};
use crate::dump_utils::DumpDialect;

/// Rows per `INSERT`.
const INSERT_ROWS: usize = 200;
/// An `INSERT` is closed when it gets this long, whatever its row count, to
/// stay below MySQL's `max_allowed_packet`.
const INSERT_BYTES: usize = 512 * 1024;

/// Whether the target numbers new rows in a column by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Numbering {
    No,
    /// Unless the statement brings a number: `AUTO_INCREMENT`, a sequence.
    ByDefault,
    /// PostgreSQL's `GENERATED ALWAYS AS IDENTITY`: a number has to be
    /// forced on a new row, and can't be changed later.
    Always,
}

#[derive(Clone, Debug)]
pub struct ScriptColumn {
    /// Name in the target.
    pub name: String,
    pub kind: Kind,
    /// The type as the driver reports it.
    pub data_type: String,
    /// The same with its length and its other modifiers.
    pub declared: String,
    /// Declared like the column it is compared with, on the same engine.
    pub same_type: bool,
    /// It stores a `NULL`. Some columns take one, and store something else.
    pub nullable: bool,
    /// SQLite's.
    pub affinity: Affinity,
    /// How it was compared with its source.
    pub rule: Rule,
    pub is_key: bool,
    /// Written in new rows. A column the user ignores is, unless the target
    /// numbers it by itself.
    pub insert: bool,
    pub numbering: Numbering,
    /// Digits after the decimal point the column keeps, when it rounds.
    pub scale: Option<usize>,
    /// Characters or bytes it has room for.
    pub max_length: Option<u64>,
    /// A compared column with MySQL's `ON UPDATE`: an `UPDATE` of any other
    /// column moves it, unless the statement gives it a value.
    pub on_update: bool,
    /// A new value in it also changes rows of the table that refer to it, and
    /// those may be ones to keep.
    pub keeps_updates: bool,
}

#[derive(Clone, Debug)]
pub struct ScriptTarget {
    pub dialect: ScriptDialect,
    pub sql: DumpDialect,
    pub table_ref: String,
    pub columns: Vec<ScriptColumn>,
    /// The key isn't the target's whole primary key, so `=` could match
    /// another row: a collation that ignores case, `1 day` and `24:00:00`.
    pub exact_keys: bool,
    /// Deleting a row also changes rows of the table that refer to it, and
    /// those may be ones to keep.
    pub keeps_deletes: bool,
    /// This MySQL session changes a value that doesn't fit, instead of refusing
    /// it.
    pub lenient: bool,
}

impl ScriptTarget {
    pub fn literal(&self, cell: &Cell, kind: Kind) -> Result<String, NotExact> {
        let literals = Literals {
            dialect: self.dialect,
            sql: &self.sql,
        };
        literals.literal(cell, kind)
    }

    /// `"id" = 7 AND "lang" = 'en'`, with the key as the target has it.
    fn condition(&self, row: &DiffRow) -> Result<String, NotExact> {
        let cells = row.key_row();
        let mut parts = Vec::new();
        for (column, cell) in self.columns.iter().zip(cells).filter(|(c, _)| c.is_key) {
            let is_enum = column.data_type.to_ascii_lowercase().starts_with("enum(");
            // Also how MySQL shows a value the `ENUM` doesn't have, and `= ''`
            // doesn't find that one.
            if self.dialect == ScriptDialect::Mysql && is_enum && *cell == Cell::text("") {
                return Err(NotExact);
            }
            let name = self.sql.quote_identifier(&column.name);
            let literal = self.literal(cell, column.kind)?;
            let text = matches!(cell, Cell::Text(_) | Cell::RawText(_));
            let exact = match (self.dialect, column.kind) {
                _ if !(self.exact_keys && text) => None,
                (ScriptDialect::Sqlite, _) => Some(format!("{name} = {literal} COLLATE BINARY")),
                // The plain comparison stays, for the index.
                (ScriptDialect::Mysql, Kind::Text | Kind::Char) => Some(format!(
                    "{name} = {literal} AND CAST(CONVERT({name} USING utf8mb4) AS BINARY) = \
                     CAST(CONVERT({literal} USING utf8mb4) AS BINARY)"
                )),
                (ScriptDialect::Postgres, Kind::Text | Kind::Char) => Some(format!(
                    "{name} = {literal} AND {name}::text = {literal} COLLATE \"C\""
                )),
                // `COALESCE` gives the literal the type of the column, whose
                // text depends on the session's settings.
                (ScriptDialect::Postgres, Kind::Other) => Some(format!(
                    "{name} = {literal} AND {name}::text = COALESCE({literal}, {name})::text \
                     COLLATE \"C\""
                )),
                _ => None,
            };
            parts.push(exact.unwrap_or_else(|| format!("{name} = {literal}")));
        }
        if parts.is_empty() {
            // Never write a statement without a WHERE clause.
            return Err(NotExact);
        }
        Ok(parts.join(" AND "))
    }

    /// The value to write into `column`, when the column will hold the same.
    fn value(&self, cell: &Cell, column: &ScriptColumn) -> Result<String, NotExact> {
        if *cell == Cell::Null {
            // MySQL and SQLite number a new row given a NULL, and older MySQL
            // servers have the current time for it.
            return match column.nullable && column.numbering == Numbering::No {
                true => self.literal(cell, column.kind),
                false => Err(NotExact),
            };
        }
        if self.dialect == ScriptDialect::Sqlite {
            let stored = sqlite_stored(cell, column).ok_or(NotExact)?;
            // These two call a rounded number the same.
            let rule = match column.rule {
                Rule::Float | Rule::Single => Rule::Number,
                rule => rule,
            };
            if !same_under(rule, cell, &stored) {
                return Err(NotExact);
            }
            let written = match column.affinity {
                Affinity::Text => &stored,
                _ => cell,
            };
            return self.literal(written, column.kind);
        }
        let rounded = column
            .scale
            .is_some_and(|scale| fraction_digits(cell, column.kind) > scale);
        if rounded || !self.keeps(cell, column) {
            return Err(NotExact);
        }
        match (cell, column.kind, decimal_of(cell)) {
            (Cell::Text(_), Kind::Number | Kind::Float { .. }, Some(number)) => {
                self.literal(&Cell::number(number), column.kind)
            }
            _ => self.literal(cell, column.kind),
        }
    }

    /// Whether a PostgreSQL or MySQL column stores `cell` as it is. Neither
    /// says so when it rounds, pads or reads a value in a way of its own, so
    /// only what is known to fit does.
    fn keeps(&self, cell: &Cell, column: &ScriptColumn) -> bool {
        let postgres = self.dialect == ScriptDialect::Postgres;
        let data_type = column.data_type.to_ascii_lowercase();
        // PostgreSQL cuts a longer name, and spaces past the end of a `varchar`.
        if postgres && data_type == "name" && !matches!(cell, Cell::Text(t) if t.len() < 64) {
            return false;
        }
        let fits = |length: usize| column.max_length.is_none_or(|max| length as u64 <= max);
        // Types without a way to compare them have none to convert either.
        let related = column.rule != Rule::Exact;
        let text = match cell {
            Cell::Text(text) => Some(text.as_ref()),
            _ => None,
        };
        match column.kind {
            Kind::Binary => match cell {
                // MySQL's `BINARY(n)` pads a shorter value.
                Cell::Bytes(bytes) if data_type == "binary" => column
                    .max_length
                    .is_none_or(|max| bytes.len() as u64 == max),
                Cell::Bytes(bytes) => fits(bytes.len()),
                _ => false,
            },
            // Its modifiers can round what is in an array or an interval, and
            // it can write a text in a way of its own.
            Kind::Other if !column.same_type => false,
            Kind::Text | Kind::Char | Kind::Bits | Kind::Other => match cell {
                Cell::Bytes(_) => false,
                Cell::Text(text) => {
                    fits(text.chars().count()) && has_members(&column.data_type, text)
                }
                Cell::Number(text) => related && has_members(&column.data_type, text),
                _ => related,
            },
            _ if !related => false,
            Kind::Bool => bool_of(cell).is_some() || (!postgres && decimal_of(cell).is_some()),
            Kind::Number => match decimal_of(cell) {
                // MySQL reads 24 as 2024.
                Some(number) if data_type == "year" => number == "0" || number.len() == 4,
                // `numeric(5,-2)` rounds to hundreds.
                Some(_) if column.declared.contains(",-") => false,
                Some(_) => true,
                // NaN and infinity, which no integer is.
                None => postgres && column.scale != Some(0) && float_of(cell).is_some(),
            },
            Kind::Float { single } => {
                float_keeps(cell, single)
                    || (postgres && float_of(cell).is_some_and(|value| !value.is_finite()))
            }
            Kind::Date | Kind::DateTime { .. } => {
                text.is_some_and(|text| match (parse_datetime(text), is_zero_date(text)) {
                    (at, true) => !postgres && (at.is_some() || is_plain_moment(text, column.kind)),
                    (Some(_), _) => true,
                    _ => postgres && is_far_date(text, column.kind),
                })
            }
            Kind::Time => text.is_some_and(|text| {
                let zone_at = text.rfind(['+', '-', 'Z', 'z']).filter(|&at| at > 0);
                let clock = &text[..zone_at.unwrap_or(text.len())];
                let zoned = data_type.contains("with time zone") || data_type == "timetz";
                zone_at.is_some() == zoned
                    && canonical_time(clock).is_some()
                    // Only MySQL's is a duration too.
                    && !(postgres && clock.starts_with('-'))
            }),
            Kind::Json => match json_of(cell) {
                Some(document) => postgres || is_mysql_json(&document),
                // PostgreSQL's `json` is the text itself.
                None => data_type == "json" && postgres && text.is_some_and(is_json),
            },
            Kind::Uuid => text.is_some_and(|text| {
                let id = uuid::Uuid::parse_str(text).map(|id| Cell::text(id.to_string()));
                id.is_ok_and(|id| same_under(Rule::Uuid, &id, cell))
            }),
        }
    }

    fn delete(&self, row: &DiffRow) -> Result<String, NotExact> {
        if self.keeps_deletes {
            return Err(NotExact);
        }
        Ok(format!(
            "DELETE FROM {} WHERE {};",
            self.table_ref,
            self.condition(row)?
        ))
    }

    fn update(&self, row: &DiffRow) -> Result<String, NotExact> {
        let source = row.source.as_deref().ok_or(NotExact)?;
        let mut assignments = row
            .changed
            .iter()
            .map(|&index| {
                let column = &self.columns[index as usize];
                if column.numbering == Numbering::Always || column.keeps_updates {
                    return Err(NotExact);
                }
                let value = self.value(&source[index as usize], column)?;
                Ok(format!(
                    "{} = {value}",
                    self.sql.quote_identifier(&column.name)
                ))
            })
            .collect::<Result<Vec<_>, NotExact>>()?;
        if assignments.is_empty() {
            return Err(NotExact);
        }
        for (index, column) in self.columns.iter().enumerate() {
            if column.on_update && !row.changed.contains(&(index as u32)) {
                let name = self.sql.quote_identifier(&column.name);
                assignments.push(format!("{name} = {name}"));
            }
        }
        Ok(format!(
            "UPDATE {} SET {} WHERE {};",
            self.table_ref,
            assignments.join(", "),
            self.condition(row)?
        ))
    }

    fn insert_values(&self, row: &DiffRow) -> Result<String, NotExact> {
        let source = row.source.as_deref().ok_or(NotExact)?;
        let values = self
            .columns
            .iter()
            .zip(source)
            .filter(|(column, _)| column.insert)
            .map(|(column, cell)| self.value(cell, column))
            .collect::<Result<Vec<_>, NotExact>>()?;
        Ok(format!("({})", values.join(", ")))
    }

    fn insert_head(&self) -> String {
        let columns = self
            .columns
            .iter()
            .filter(|column| column.insert)
            .map(|column| self.sql.quote_identifier(&column.name))
            .collect::<Vec<_>>()
            .join(", ");
        let overriding = if self
            .numbered()
            .any(|column| column.numbering == Numbering::Always)
        {
            " OVERRIDING SYSTEM VALUE"
        } else {
            ""
        };
        format!(
            "INSERT INTO {} ({columns}){overriding} VALUES",
            self.table_ref
        )
    }

    /// The columns the target would number, and the script writes.
    fn numbered(&self) -> impl Iterator<Item = &ScriptColumn> {
        self.columns
            .iter()
            .filter(|column| column.insert && column.numbering != Numbering::No)
    }

    /// Whether MySQL needs other modes to take the values of `row`: by
    /// default it refuses zero dates, and numbers a new row given a 0.
    fn needs_sql_mode(&self, row: &DiffRow) -> bool {
        let has = |cells: &[Cell], test: &dyn Fn(&ScriptColumn, &Cell) -> bool| {
            self.columns
                .iter()
                .zip(cells)
                .any(|(c, cell)| test(c, cell))
        };
        let zero_date = |column: &ScriptColumn, cell: &Cell| {
            matches!(column.kind, Kind::Date | Kind::DateTime { .. })
                && matches!(cell, Cell::Text(text) if is_zero_date(text))
        };
        let zero_number = |column: &ScriptColumn, cell: &Cell| {
            column.insert
                && column.numbering != Numbering::No
                && decimal_of(cell).as_deref() == Some("0")
        };
        let source = row.source.as_deref().unwrap_or_default();
        let target = row.target.as_deref().unwrap_or_default();
        has(source, &zero_date)
            || has(target, &zero_date)
            || (row.kind == DiffKind::Insert && has(source, &zero_number))
    }

    /// A MySQL `TIMESTAMP` is written in the session's time zone, and the
    /// values here are UTC.
    fn sets_time_zone(&self) -> bool {
        self.dialect == ScriptDialect::Mysql
            && self
                .columns
                .iter()
                .any(|column| column.kind == Kind::DateTime { zoned: true })
    }
}

/// Digits after the decimal point of a number or a time.
fn fraction_digits(cell: &Cell, kind: Kind) -> usize {
    let text = match (kind, cell) {
        (Kind::Number | Kind::Float { .. }, _) => decimal_of(cell).unwrap_or_default(),
        (Kind::DateTime { .. } | Kind::Time, Cell::Text(text)) => text.to_string(),
        _ => return 0,
    };
    let fraction = text.split_once('.').map_or("", |(_, rest)| rest);
    let end = fraction.find(|c: char| !c.is_ascii_digit());
    let digits = &fraction[..end.unwrap_or(fraction.len())];
    digits.trim_end_matches('0').len()
}

/// Whether the nearest float is still the same number: it prints the same
/// digits, in its shortest form or up to the last digit given.
fn float_keeps(cell: &Cell, single: bool) -> bool {
    let (Some(value), Some(number)) = (float_of(cell), decimal_of(cell)) else {
        return false;
    };
    let digits = number.split_once('.').map_or(0, |(_, rest)| rest.len());
    // No double has more decimals, and formatting panics past 65535.
    let digits = digits.min(1100);
    let forms = if single {
        let value = value as f32;
        [format!("{value:e}"), format!("{value:.digits$}")]
    } else {
        [format!("{value:e}"), format!("{value:.digits$}")]
    };
    forms
        .iter()
        .any(|form| normalize_decimal(form).as_ref() == Some(&number))
}

/// Whether an `enum('a','b')` or `set('a','b')` stores `text` as it is. It
/// has every member named, and MySQL keeps those of a `SET` once and in the
/// order of the type. Digits that are no member are the position of one.
fn has_members(data_type: &str, text: &str) -> bool {
    let Some((name, members)) = data_type.split_once('(') else {
        return true;
    };
    let members = format!(",{},", members.trim_end_matches(')'));
    let position = |member: &str| {
        let quoted = format!(",'{}',", member.replace('\'', "''"));
        // MySQL reports a backslash as two.
        members
            .find(&quoted)
            .or_else(|| members.find(&quoted.replace('\\', "\\\\")))
    };
    if name.eq_ignore_ascii_case("enum") {
        position(text).is_some()
    } else if name.eq_ignore_ascii_case("set") {
        let positions: Option<Vec<usize>> = text.split(',').map(position).collect();
        text.is_empty() || positions.is_some_and(|p| p.windows(2).all(|two| two[0] < two[1]))
    } else {
        true
    }
}

/// `0044-03-15 BC`, `10000-01-01 00:00:00+00` and infinity, which only
/// PostgreSQL has. With an offset exactly when the column stores a moment.
fn is_far_date(text: &str, kind: Kind) -> bool {
    if matches!(text, "infinity" | "-infinity") {
        return true;
    }
    let text = text.strip_suffix(" BC").unwrap_or(text);
    match text.strip_suffix("+00") {
        Some(text) => matches!(kind, Kind::DateTime { .. }) && is_plain_moment(text, kind),
        None => kind != Kind::DateTime { zoned: true } && is_plain_moment(text, kind),
    }
}

/// `2024-00-00`, or with a time that isn't dropped: `2024-00-00 10:00:00`.
fn is_plain_moment(text: &str, kind: Kind) -> bool {
    let (date, clock) = match text.split_once(' ') {
        Some((date, clock)) => (date, Some(clock)),
        None => (text, None),
    };
    date.len() >= 10
        && date.matches('-').count() == 2
        && date.bytes().all(|b| b.is_ascii_digit() || b == b'-')
        && clock.is_none_or(|clock| kind != Kind::Date && canonical_time(clock).is_some())
}

fn is_json(text: &str) -> bool {
    serde_json::from_str::<&serde_json::value::RawValue>(text).is_ok()
}

/// Whether MySQL keeps every number of a document, in the form of
/// [`json_of`]: it has 64-bit integers and doubles for them.
fn is_mysql_json(document: &str) -> bool {
    let unescaped = document.replace("\\\\", "").replace("\\\"", "");
    // Every other part is inside a string.
    unescaped.split('"').step_by(2).all(|part| {
        part.split([',', ':', '[', ']', '{', '}'])
            .filter(|value| value.starts_with(|c: char| c == '-' || c.is_ascii_digit()))
            .all(|number| {
                number.parse::<i64>().is_ok()
                    || number.parse::<u64>().is_ok()
                    || float_keeps(&Cell::number(number), false)
            })
    })
}

/// What a SQLite column holds after `cell` is written to it. `None` when that
/// can't be told.
fn sqlite_stored(cell: &Cell, column: &ScriptColumn) -> Option<Cell> {
    let as_text = matches!(column.kind, Kind::Text | Kind::Char | Kind::Other);
    Some(match (cell, column.affinity) {
        (Cell::Bool(value), _) if as_text => Cell::text(value.to_string()),
        (Cell::Bool(value), _) => Cell::number(u8::from(*value).to_string()),
        (Cell::Number(text), Affinity::Text) => Cell::Text(text.clone()),
        (Cell::Real(_), Affinity::Text) => Cell::text(decimal_of(cell)?),
        // Only what is no 64-bit integer and no double is kept as text.
        (Cell::Number(text), Affinity::None) => match sqlite_number(text) {
            Some(number) if same_under(Rule::Number, cell, &number) => number,
            _ => Cell::Text(text.clone()),
        },
        (Cell::Number(text) | Cell::Text(text), Affinity::Numeric | Affinity::Real) => {
            match (sqlite_number(text), column.affinity) {
                (Some(number), Affinity::Real) => Cell::Real(float_of(&number)?),
                (Some(number), _) => number,
                (None, _) => Cell::Text(text.clone()),
            }
        }
        _ => cell.clone(),
    })
}

/// The number SQLite reads in a text, if it reads one.
fn sqlite_number(text: &str) -> Option<Cell> {
    let text = text.trim_matches([' ', '\t', '\n', '\x0b', '\x0c', '\r']);
    let plain = |b: u8| b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.' | b'e' | b'E');
    if !text.bytes().all(plain) {
        return None;
    }
    match text.parse::<i64>() {
        Ok(integer) => Some(Cell::number(integer.to_string())),
        Err(_) => text.parse().ok().map(Cell::Real),
    }
}

/// The modes MySQL needs to take every value as it is, or refuse it.
fn mysql_mode(zeros: bool, strict: bool) -> String {
    let (kept, zeros) = if zeros {
        (
            "REPLACE(REPLACE(REPLACE(@@session.sql_mode, 'TRADITIONAL', ''), \
             'NO_ZERO_IN_DATE', ''), 'NO_ZERO_DATE', '')",
            ",NO_AUTO_VALUE_ON_ZERO",
        )
    } else {
        ("@@session.sql_mode", "")
    };
    let strict = if strict { ",STRICT_ALL_TABLES" } else { "" };
    format!(
        "SET @tabularis_sql_mode = @@session.sql_mode;\n\
         SET sql_mode = CONCAT({kept}, '{zeros}{strict}');"
    )
}

/// Collects the script, up to a size when only a preview is wanted.
struct Writer {
    sql: String,
    max_bytes: usize,
    total: usize,
    cut: bool,
}

impl Writer {
    fn line(&mut self, text: &str) {
        self.total += text.len() + 1;
        if self.cut {
            return;
        }
        let room = self.max_bytes.saturating_sub(self.sql.len());
        if text.len() <= room {
            self.sql.push_str(text);
            self.sql.push('\n');
            return;
        }
        self.cut = true;
        // Whole lines of a long statement, as far as they fit.
        let mut end = room;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        if let Some(line_end) = text[..end].rfind('\n') {
            self.sql.push_str(&text[..=line_end]);
        }
    }
}

/// Deletes come first, then updates, then inserts: a unique value freed by a
/// row that goes away can be taken by a new one.
pub fn build_script(
    target: &ScriptTarget,
    rows: &[DiffRow],
    selection: &ScriptSelection,
    transaction: bool,
    max_bytes: usize,
) -> CompareScript {
    let mut out = Writer {
        sql: String::new(),
        max_bytes,
        total: 0,
        cut: false,
    };
    let selected = |kind: DiffKind| {
        rows.iter()
            .enumerate()
            .filter(move |(id, row)| row.kind == kind && selection.includes(kind, *id as u32))
            .map(|(_, row)| row)
    };
    let mut script = CompareScript {
        sql: String::new(),
        deletes: 0,
        updates: 0,
        inserts: 0,
        left_out: 0,
        total_bytes: 0,
        cut: false,
    };
    let any = [DiffKind::Delete, DiffKind::Update, DiffKind::Insert]
        .into_iter()
        .any(|kind| selected(kind).next().is_some());
    if !any {
        return script;
    }
    let zeros = target.dialect == ScriptDialect::Mysql
        && [DiffKind::Delete, DiffKind::Update, DiffKind::Insert]
            .into_iter()
            .any(|kind| selected(kind).any(|row| target.needs_sql_mode(row)));
    let strict = target.dialect == ScriptDialect::Mysql && target.lenient;
    if zeros || strict {
        out.line(&mysql_mode(zeros, strict));
    }
    let zone = target.sets_time_zone();
    if zone {
        out.line("SET @tabularis_time_zone = @@session.time_zone;");
        out.line("SET time_zone = '+00:00';");
    }
    if transaction {
        out.line(match target.dialect {
            ScriptDialect::Mysql => "START TRANSACTION;",
            _ => "BEGIN;",
        });
    }
    for row in selected(DiffKind::Delete) {
        match target.delete(row) {
            Ok(sql) => {
                script.deletes += 1;
                out.line(&sql);
            }
            Err(NotExact) => script.left_out += 1,
        }
    }
    for row in selected(DiffKind::Update) {
        match target.update(row) {
            Ok(sql) => {
                script.updates += 1;
                out.line(&sql);
            }
            Err(NotExact) => script.left_out += 1,
        }
    }
    let mut batch: Vec<String> = Vec::new();
    let mut batch_bytes = 0;
    let head = target.insert_head();
    let flush = |batch: &mut Vec<String>, out: &mut Writer| {
        if !batch.is_empty() {
            out.line(&format!("{head}\n{};", batch.join(",\n")));
            batch.clear();
        }
    };
    for row in selected(DiffKind::Insert) {
        match target.insert_values(row) {
            Ok(values) => {
                script.inserts += 1;
                batch_bytes += values.len();
                batch.push(values);
                if batch.len() >= INSERT_ROWS || batch_bytes >= INSERT_BYTES {
                    flush(&mut batch, &mut out);
                    batch_bytes = 0;
                }
            }
            Err(NotExact) => script.left_out += 1,
        }
    }
    flush(&mut batch, &mut out);
    if transaction {
        out.line("COMMIT;");
    }
    if zone {
        out.line("SET time_zone = @tabularis_time_zone;");
    }
    if zeros || strict {
        out.line("SET sql_mode = @tabularis_sql_mode;");
    }
    if script.deletes + script.updates + script.inserts == 0 {
        return script;
    }
    // A PostgreSQL sequence doesn't notice explicit values.
    let numbered: Vec<&ScriptColumn> = match target.dialect {
        ScriptDialect::Postgres => target.numbered().collect(),
        _ => Vec::new(),
    };
    // A line break in a name would end the comment, and run the rest of it.
    let is_one_line = |name: &str| !name.contains(['\n', '\r']);
    let named = is_one_line(&target.table_ref) && numbered.iter().all(|c| is_one_line(&c.name));
    if script.inserts > 0 && !numbered.is_empty() && named {
        out.line("");
        out.line("-- The new rows bring their own numbers, which the sequence doesn't notice.");
        out.line("-- To let it continue after them, run:");
        for column in numbered {
            out.line(&format!(
                "-- SELECT setval(pg_get_serial_sequence({}, {}), (SELECT MAX({}) FROM {}));",
                target.sql.escape_string(&target.table_ref),
                target.sql.escape_string(&column.name),
                target.sql.quote_identifier(&column.name),
                target.table_ref
            ));
        }
    }
    script.sql = out.sql;
    script.total_bytes = out.total;
    script.cut = out.cut;
    script
}
