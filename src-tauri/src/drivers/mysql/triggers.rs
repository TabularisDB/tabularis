//! The triggers of a database dump.

use super::helpers::{escape_identifier, mysql_row_str, mysql_string_literal};
use super::{fetch_all_rows, fetch_one_row, resolve_text_proto};
use crate::models::ConnectionParams;
use crate::pool_manager::get_mysql_pool;

/// The part of a dump that creates the triggers of `tables` again, or an
/// empty string if they have none.
pub async fn dump_triggers(params: &ConnectionParams, tables: &[String]) -> Result<String, String> {
    let pool = get_mysql_pool(params).await?;
    let text = resolve_text_proto(&pool, params).await?;
    // With `lower_case_table_names` not 0 the server resolves table names
    // case-insensitively, so a dump can name a table in a different case than
    // the catalog stores (`ORDERS` for `orders`). Match the triggers the same
    // way, or every trigger of that table is dropped on restore and not remade.
    // `@@lower_case_table_names` is a BIGINT; cast it to text so the row reader,
    // which only decodes string columns, does not fall back to an empty string.
    let case_insensitive = fetch_one_row(
        &pool,
        text,
        "SELECT CAST(@@lower_case_table_names AS CHAR)",
        &[],
    )
    .await
    .ok()
    .and_then(|row| mysql_row_str(&row, 0).trim().parse::<i64>().ok())
    .is_some_and(|names| names != 0);
    // Triggers of the same event fire in `action_order`, which is the order
    // they are created in.
    let query = "SELECT trigger_name, event_object_table FROM information_schema.triggers \
                 WHERE trigger_schema = ? \
                 ORDER BY event_object_table, action_order, trigger_name";
    let rows = match fetch_all_rows(&pool, text, query, &[params.database.primary()]).await {
        Ok(rows) => rows,
        // Some servers that speak the MySQL protocol have no such view, and
        // no triggers either.
        Err(error) => {
            log::warn!("MySQL: could not list the triggers for a dump: {error}");
            let error = error.replace(['\r', '\n'], " ");
            return Ok(format!(
                "-- WARNING: could not list the triggers: {error}\n"
            ));
        }
    };
    let mut triggers = Vec::new();
    for row in &rows {
        let on_table = mysql_row_str(row, 1);
        if !table_requested(tables, &on_table, case_insensitive) {
            continue;
        }
        let name = mysql_row_str(row, 0);
        let query = format!("SHOW CREATE TRIGGER `{}`", escape_identifier(&name));
        let row = fetch_one_row(&pool, text, &query, &[])
            .await
            .map_err(|error| format!("Could not read the trigger {name}: {error}"))?;
        // `SHOW CREATE TRIGGER`: 1 sql_mode, 2 statement, 4 collation_connection.
        triggers.push(Trigger {
            name,
            sql_mode: mysql_row_str(&row, 1),
            statement: mysql_row_str(&row, 2),
            collation: mysql_row_str(&row, 4),
        });
    }
    Ok(render_triggers(&triggers))
}

/// Whether `on_table` (a table a trigger fires on, as the catalog spells it)
/// is one of the dumped `tables`. Matches case-insensitively when the server
/// resolves names that way (`lower_case_table_names` not 0), and exactly
/// otherwise, where two tables may differ only in case.
fn table_requested(tables: &[String], on_table: &str, case_insensitive: bool) -> bool {
    tables.iter().any(|table| {
        if case_insensitive {
            // MySQL folds names with a Unicode lowercasing, not ASCII-only, so
            // a non-Latin name (`ЗАКАЗЫ` vs `заказы`) has to match too.
            table.to_lowercase() == on_table.to_lowercase()
        } else {
            table == on_table
        }
    })
}

struct Trigger {
    name: String,
    sql_mode: String,
    /// `collation_connection` the trigger was created with.
    collation: String,
    /// `CREATE TRIGGER …`
    statement: String,
}

/// Writes the triggers as `mysqldump` does: between `DELIMITER` lines, because
/// a body holds `;`, and each in the `sql_mode` and `collation_connection` it
/// was created with, because the trigger keeps them.
fn render_triggers(triggers: &[Trigger]) -> String {
    if triggers.is_empty() {
        return String::new();
    }
    // The restored rows stay if the server refuses a trigger, as it may when
    // the account lacks the privilege for its DEFINER.
    let mut out = String::from(
        "COMMIT;\n\
         SET @tabularis_sql_mode = @@SESSION.sql_mode;\n\
         SET @tabularis_collation = @@SESSION.collation_connection;\n",
    );
    for trigger in triggers {
        // MySQL 5.7 and MariaDB keep the source database in the statement
        // (`CREATE TRIGGER src.trg ... ON src.tbl`); drop it so a restore lands
        // in the database that receives the dump, not the source.
        let statement = strip_database_qualifier(&trigger.statement);
        // MySQL 8 refuses this mode, which only concerns GRANT.
        let sql_mode = trigger
            .sql_mode
            .split(',')
            .filter(|mode| *mode != "NO_AUTO_CREATE_USER")
            .collect::<Vec<_>>()
            .join(",");
        // The body reaches the server as UTF-8, so `character_set_client` is
        // left as the session's; only the collation, which decides how the
        // body's string literals compare (e.g. `utf8mb4_bin` is
        // case-sensitive), is restored.
        let collation = collation_name(&trigger.collation)
            .map(|name| {
                format!(
                    "SET SESSION collation_connection = {};\n",
                    mysql_string_literal(name, false)
                )
            })
            .unwrap_or_default();
        let mut delimiter = ";;".to_string();
        while statement.contains(&delimiter) {
            delimiter.push(';');
        }
        // A table renamed since the dump still has the trigger. The delimiter
        // gets its own line, as a statement may end with a comment.
        out.push_str(&format!(
            "DROP TRIGGER IF EXISTS `{}`;\nSET SESSION sql_mode = {};\n{collation}DELIMITER {delimiter}\n{statement}\n{delimiter}\nDELIMITER ;\n",
            escape_identifier(&trigger.name),
            mysql_string_literal(&sql_mode, false),
        ));
    }
    out.push_str(
        "SET SESSION sql_mode = @tabularis_sql_mode;\n\
         SET SESSION collation_connection = @tabularis_collation;\n",
    );
    out
}

/// A `collation_connection` value is restored only when it is a plain
/// identifier, so a crafted value read from the server cannot inject SQL.
fn collation_name(value: &str) -> Option<&str> {
    let name = value.trim();
    let valid = !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
    valid.then_some(name)
}

/// Removes the source-database qualifier from a `CREATE TRIGGER` header, so a
/// dump restores into the database that receives it. MySQL 5.7 and MariaDB keep
/// `db.` before the trigger name and the `ON` table in `SHOW CREATE TRIGGER`;
/// MySQL 8 does not. Only the header, from `TRIGGER` to the table before
/// `FOR EACH ROW`, is read; `DEFINER` and the body are left byte for byte. The
/// statement is returned unchanged if the header does not parse.
fn strip_database_qualifier(statement: &str) -> String {
    unqualify_trigger_header(statement).unwrap_or_else(|| statement.to_string())
}

#[derive(Clone, Copy)]
enum Token {
    /// A bare keyword or identifier, `[start, end)`.
    Word(usize, usize),
    /// A `` `backtick` `` or `"ansi"` quoted identifier, `[start, end)`.
    Quoted(usize, usize),
    /// A `.` at `start`.
    Dot(usize),
    /// Any other single byte at `start`.
    Punct(usize),
}

impl Token {
    /// Where a name token begins, for `Word`/`Quoted`.
    fn name_start(self) -> Option<usize> {
        match self {
            Token::Word(start, _) | Token::Quoted(start, _) => Some(start),
            _ => None,
        }
    }
}

fn is_ident_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$') || byte >= 0x80
}

/// Advances past spaces and `/* */`, `-- ` and `#` comments.
fn skip_trivia(bytes: &[u8], mut at: usize) -> usize {
    loop {
        let Some(&byte) = bytes.get(at) else {
            return at;
        };
        if byte.is_ascii_whitespace() {
            at += 1;
        } else if byte == b'#' || (byte == b'-' && bytes.get(at + 1) == Some(&b'-')) {
            // A line comment (`#` or `-- `) runs to the end of the line.
            while bytes.get(at).is_some_and(|b| *b != b'\n') {
                at += 1;
            }
        } else if byte == b'/' && bytes.get(at + 1) == Some(&b'*') {
            at += 2;
            while at < bytes.len() && !(bytes[at] == b'*' && bytes.get(at + 1) == Some(&b'/')) {
                at += 1;
            }
            at = (at + 2).min(bytes.len());
        } else {
            return at;
        }
    }
}

/// Reads the end of a quoted run opened at `open` (`` ` `` or `"`), where the
/// quote is doubled to include it in the name.
fn quoted_end(bytes: &[u8], open: usize) -> usize {
    let quote = bytes[open];
    let mut at = open + 1;
    while at < bytes.len() {
        if bytes[at] == quote {
            if bytes.get(at + 1) == Some(&quote) {
                at += 2;
                continue;
            }
            return at + 1;
        }
        at += 1;
    }
    at
}

/// The next token at or after `at`, skipping trivia, and the byte after it.
fn next_token(bytes: &[u8], at: usize) -> Option<(Token, usize)> {
    let start = skip_trivia(bytes, at);
    let byte = *bytes.get(start)?;
    if byte == b'`' || byte == b'"' {
        let end = quoted_end(bytes, start);
        return Some((Token::Quoted(start, end), end));
    }
    if byte == b'.' {
        return Some((Token::Dot(start), start + 1));
    }
    if is_ident_byte(byte) {
        let mut end = start + 1;
        while bytes.get(end).is_some_and(|b| is_ident_byte(*b)) {
            end += 1;
        }
        return Some((Token::Word(start, end), end));
    }
    Some((Token::Punct(start), start + 1))
}

fn word_eq(bytes: &[u8], token: Token, keyword: &[u8]) -> bool {
    matches!(token, Token::Word(start, end) if bytes[start..end].eq_ignore_ascii_case(keyword))
}

/// Skips `IF NOT EXISTS` when it follows, otherwise leaves `at` as it was.
fn skip_if_not_exists(bytes: &[u8], at: usize) -> usize {
    let mut cursor = at;
    for keyword in [b"IF".as_slice(), b"NOT".as_slice(), b"EXISTS".as_slice()] {
        match next_token(bytes, cursor) {
            Some((token, next)) if word_eq(bytes, token, keyword) => cursor = next,
            _ => return at,
        }
    }
    cursor
}

/// Reads a (possibly `db.`-qualified) name starting at `at`. Returns the byte
/// after the name, and the `[start, name_start)` span of a database qualifier
/// to drop, if any. `None` when no name is there.
fn read_qualified_name(bytes: &[u8], at: usize) -> Option<(usize, Option<(usize, usize)>)> {
    let (first, after_first) = next_token(bytes, at)?;
    let first_start = first.name_start()?;
    if let Some((Token::Dot(_), after_dot)) = next_token(bytes, after_first) {
        let (name, after_name) = next_token(bytes, after_dot)?;
        let name_start = name.name_start()?;
        return Some((after_name, Some((first_start, name_start))));
    }
    Some((after_first, None))
}

/// Walks tokens until `ON`, stopping (with `None`) at `FOR` or the end, so the
/// `ON` of `FOR EACH ROW` trigger ordering is never mistaken for the table's.
fn advance_to_on(bytes: &[u8], mut at: usize) -> Option<usize> {
    while let Some((token, next)) = next_token(bytes, at) {
        if word_eq(bytes, token, b"ON") {
            return Some(next);
        }
        if word_eq(bytes, token, b"FOR") {
            return None;
        }
        at = next;
    }
    None
}

fn unqualify_trigger_header(statement: &str) -> Option<String> {
    let bytes = statement.as_bytes();
    // Find the TRIGGER keyword (after any DEFINER clause, which has no such
    // bare word).
    let mut at = 0;
    loop {
        let (token, next) = next_token(bytes, at)?;
        at = next;
        if word_eq(bytes, token, b"TRIGGER") {
            break;
        }
    }
    at = skip_if_not_exists(bytes, at);
    let (after_name, name_cut) = read_qualified_name(bytes, at)?;
    let table_cut = match advance_to_on(bytes, after_name) {
        Some(after_on) => read_qualified_name(bytes, after_on)?.1,
        None => None,
    };
    if name_cut.is_none() && table_cut.is_none() {
        return Some(statement.to_string());
    }
    let mut out = String::with_capacity(statement.len());
    let mut copied = 0;
    for (start, end) in [name_cut, table_cut].into_iter().flatten() {
        out.push_str(&statement[copied..start]);
        copied = end;
    }
    out.push_str(&statement[copied..]);
    Some(out)
}

#[cfg(test)]
#[path = "triggers_tests.rs"]
mod tests;
