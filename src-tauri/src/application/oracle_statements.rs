//! Oracle statement boundaries shared by the query editor and SQL file import.

use crate::drivers::driver_trait::{DriverCapabilities, SqlDialect};
use crate::drivers::sql_syntax::SqlSyntax;
use crate::table_sql::{Scanner, SqlScanRules};

pub(super) fn uses_oracle_syntax(capabilities: &DriverCapabilities) -> bool {
    capabilities
        .sql_syntax
        .as_ref()
        .and_then(|syntax| syntax.extends)
        .or(capabilities.sql_dialect)
        == Some(SqlDialect::Oracle)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StatementKind {
    Sql,
    Anonymous,
    PlSql,
    Java,
    SqlWithRoutine,
}

/// A batch entry is already split by the editor. Its final semicolon is part
/// of a PL/SQL unit, but is a client-side delimiter for ordinary SQL.
pub(super) fn prepare_for_execution(query: &mut String, capabilities: &DriverCapabilities) {
    if !query.contains(';') {
        return;
    }
    let rules = SqlScanRules::from_syntax(&SqlSyntax::resolve(capabilities), None);
    if matches!(
        statement_kind(&rules, "", query),
        StatementKind::Anonymous | StatementKind::PlSql | StatementKind::Java
    ) {
        return;
    }

    let mut lexer = Lexer::default();
    let mut offset = 0;
    let mut terminator = None;
    while let Some((start, token)) = lexer.next_token(&rules, query, &mut offset) {
        terminator = (token == ";").then_some(start);
    }
    if let Some(position) = terminator {
        remove_terminator(query, position);
    }
}

fn remove_terminator(sql: &mut String, position: usize) {
    let start = sql[..position].trim_end_matches(';').len();
    sql.drain(start..=position);
}

pub(super) struct OracleScript {
    rules: SqlScanRules,
    state: StatementState,
}

#[derive(Default)]
struct StatementState {
    lexer: Lexer,
    kind: Option<StatementKind>,
    has_code: bool,
    trailing_semicolon: Option<usize>,
    pending_slash: Option<usize>,
    block: AnonymousBlock,
}

enum Frame {
    Declarations,
    Body,
    Control,
}

/// A local routine has its own declarations and body inside the outer
/// DECLARE. A CASE expression in either section can also have its own END.
#[derive(Default)]
struct AnonymousBlock {
    frames: Vec<Frame>,
    routine_header: bool,
    after_end: bool,
    outer_end: bool,
}

impl AnonymousBlock {
    fn observe(&mut self, token: &str) {
        if self.outer_end {
            // An optional block label can follow the outer END.
            return;
        }
        if std::mem::take(&mut self.after_end) && is_keyword(token, &["IF", "LOOP", "CASE"]) {
            return;
        }
        if token.eq_ignore_ascii_case("END") {
            self.outer_end =
                matches!(self.frames.pop(), Some(Frame::Body)) && self.frames.is_empty();
            self.after_end = true;
        } else if token.eq_ignore_ascii_case("DECLARE") {
            self.frames.push(Frame::Declarations);
        } else if token.eq_ignore_ascii_case("BEGIN") {
            if let Some(frame @ Frame::Declarations) = self.frames.last_mut() {
                *frame = Frame::Body;
            } else {
                self.frames.push(Frame::Body);
            }
        } else if is_keyword(token, &["IF", "LOOP", "CASE"]) {
            self.frames.push(Frame::Control);
        } else if matches!(self.frames.last(), Some(Frame::Declarations)) {
            if is_keyword(token, &["FUNCTION", "PROCEDURE"]) {
                self.routine_header = true;
            } else if self.routine_header && is_keyword(token, &["IS", "AS"]) {
                self.routine_header = false;
                self.frames.push(Frame::Declarations);
            }
        }
    }

    fn ends_here(&mut self) -> bool {
        // A forward declaration has no body.
        self.routine_header = false;
        self.after_end = false;
        self.outer_end
    }
}

impl OracleScript {
    pub(super) fn new(capabilities: &DriverCapabilities) -> Self {
        Self {
            rules: SqlScanRules::from_syntax(&SqlSyntax::resolve(capabilities), None),
            state: StatementState::default(),
        }
    }

    /// Oracle needs LF to end a line comment. Preserve CR inside quoted
    /// literals, where changing the line ending would change the data.
    pub(super) fn append_line(&self, pending: &mut String, line: &str) {
        if self.state.lexer.in_code() && line.ends_with('\r') {
            pending.push_str(&line[..line.len() - 1]);
            pending.push('\n');
        } else {
            pending.push_str(line);
        }
    }

    /// Returns the bytes to keep and consume when a delimiter is found.
    /// `pending` contains earlier lines of the current statement.
    pub(super) fn delimiter(
        &mut self,
        pending: &str,
        line: &str,
        at_line_start: bool,
    ) -> Option<(usize, usize)> {
        let state = &mut self.state;
        if at_line_start && state.lexer.in_code() && line.trim() == "/" {
            if !state.has_code
                || state.trailing_semicolon.is_some()
                || state.pending_slash.is_some()
            {
                return Some((0, line.len()));
            }
            // Java units can end in a brace or a resource name. Their slash
            // is a delimiter regardless of the following SQL statement.
            if state
                .kind
                .unwrap_or_else(|| statement_kind(&self.rules, pending, ""))
                == StatementKind::Java
            {
                return Some((0, line.len()));
            }
            // In unfinished SQL the slash may divide two operands. Keep it
            // until the next significant token or EOF resolves the ambiguity.
            state.pending_slash = Some(pending.len() + line.len() - line.trim_start().len());
            return None;
        }

        let mut offset = 0;
        while let Some((start, token)) = state.lexer.next_token(&self.rules, line, &mut offset) {
            if state.pending_slash.is_some() {
                if starts_statement(token) {
                    // Keep leading trivia with the next statement and rescan
                    // its first token, even if a block comment ended here.
                    return Some((start, start));
                }
                state.pending_slash = None;
            }
            if token == ";" {
                let kind = *state
                    .kind
                    .get_or_insert_with(|| statement_kind(&self.rules, pending, &line[..start]));
                if kind == StatementKind::Sql {
                    return Some((start, offset));
                }
                if kind == StatementKind::Anonymous && state.block.ends_here() {
                    let end = if line[offset..].trim_start().starts_with("--") {
                        line.len()
                    } else {
                        offset
                    };
                    return Some((end, end));
                }
                state.trailing_semicolon = Some(pending.len() + start);
            } else {
                if state.kind.is_none() || state.kind == Some(StatementKind::Anonymous) {
                    state.block.observe(token);
                }
                state.has_code = true;
                state.trailing_semicolon = None;
            }
        }
        None
    }

    pub(super) fn finish(&mut self, pending: &mut String) -> Option<String> {
        let state = std::mem::take(&mut self.state);
        let mut sql = std::mem::take(pending);
        if !state.has_code {
            return None;
        }
        if let Some(slash) = state.pending_slash {
            // Keep comments between the slash and the next statement.
            *pending = sql.split_off(slash + 1);
            sql.truncate(slash);
        }
        if state.kind == Some(StatementKind::SqlWithRoutine) {
            if let Some(position) = state.trailing_semicolon {
                remove_terminator(&mut sql, position);
            }
        }
        Some(sql)
    }
}

fn starts_statement(token: &str) -> bool {
    is_keyword(
        token,
        &[
            "SELECT",
            "WITH",
            "INSERT",
            "UPDATE",
            "DELETE",
            "MERGE",
            "CREATE",
            "ALTER",
            "DROP",
            "TRUNCATE",
            "GRANT",
            "REVOKE",
            "BEGIN",
            "DECLARE",
            "CALL",
            "COMMIT",
            "ROLLBACK",
            "SAVEPOINT",
            "COMMENT",
            "LOCK",
            "EXPLAIN",
            "RENAME",
            "<<",
        ],
    )
}

fn statement_kind(rules: &SqlScanRules, prefix: &str, rest: &str) -> StatementKind {
    use StatementKind::{PlSql, Sql, SqlWithRoutine};

    let mut lexer = Lexer::default();
    let mut part = prefix;
    let mut remaining = Some(rest);
    let mut offset = 0;
    let mut next = || loop {
        if let Some((_, token)) = lexer.next_token(rules, part, &mut offset) {
            return token;
        }
        let Some(tail) = remaining.take() else {
            return "";
        };
        part = tail;
        offset = 0;
    };

    let mut first = next();
    while first == "<<" {
        if next().is_empty() || next() != ">>" {
            return Sql;
        }
        first = next();
    }
    if is_keyword(first, &["BEGIN", "DECLARE"]) {
        return StatementKind::Anonymous;
    }
    if first.eq_ignore_ascii_case("WITH") {
        return if is_keyword(next(), &["FUNCTION", "PROCEDURE"])
            && !is_keyword(next(), &["AS", "(", ""])
        {
            SqlWithRoutine
        } else {
            Sql
        };
    }
    if !first.eq_ignore_ascii_case("CREATE") {
        return Sql;
    }

    let mut object = next();
    if object.eq_ignore_ascii_case("OR") && next().eq_ignore_ascii_case("REPLACE") {
        object = next();
    }
    if is_keyword(object, &["EDITIONABLE", "NONEDITIONABLE"]) {
        object = next();
    }
    if object.eq_ignore_ascii_case("AND") && is_keyword(next(), &["COMPILE", "RESOLVE"]) {
        object = next();
    }
    if object.eq_ignore_ascii_case("NOFORCE") {
        object = next();
    }
    if object.eq_ignore_ascii_case("JAVA") && is_keyword(next(), &["SOURCE", "CLASS", "RESOURCE"]) {
        return StatementKind::Java;
    }
    if is_keyword(
        object,
        &["FUNCTION", "PROCEDURE", "TRIGGER", "PACKAGE", "CLASS"],
    ) || (object.eq_ignore_ascii_case("TYPE") && next().eq_ignore_ascii_case("BODY"))
    {
        PlSql
    } else {
        Sql
    }
}

fn is_keyword(token: &str, choices: &[&str]) -> bool {
    choices
        .iter()
        .any(|keyword| token.eq_ignore_ascii_case(keyword))
}

#[derive(Default)]
struct Lexer {
    scanner: Scanner,
    alternative_close: Option<char>,
}

impl Lexer {
    fn in_code(&self) -> bool {
        self.alternative_close.is_none() && self.scanner.in_code()
    }

    // The shared scanner handles plugin quotes and comments. Oracle's q/nq
    // literals additionally choose their closing delimiter at the opener.
    fn next_token<'a>(
        &mut self,
        rules: &SqlScanRules,
        input: &'a str,
        offset: &mut usize,
    ) -> Option<(usize, &'a str)> {
        while *offset < input.len() {
            let start = *offset;
            let text = &input[start..];
            if let Some(close) = self.alternative_close {
                let end = text.match_indices(close).find_map(|(index, _)| {
                    let end = index + close.len_utf8();
                    text[end..].starts_with('\'').then_some(end + 1)
                });
                let Some(width) = end else {
                    *offset = input.len();
                    return None;
                };
                *offset += width;
                self.alternative_close = None;
                continue;
            }

            let in_code = self.scanner.in_code();
            if in_code {
                if let Some((width, close)) = alternative_quote(text) {
                    self.alternative_close = Some(close);
                    *offset += width;
                    return Some((start, &input[start..*offset]));
                }
            }
            let (width, code) = self.scanner.step(rules, input, start);
            *offset += width;
            if text.starts_with('\r') {
                self.scanner.end_line();
            }
            if !in_code || self.scanner.in_comment() || code.is_some_and(char::is_whitespace) {
                continue;
            }
            if code.is_some() {
                if text.starts_with("<<") || text.starts_with(">>") {
                    *offset += 1;
                } else if is_word_byte(text.as_bytes()[0]) {
                    *offset = start + text.bytes().take_while(|byte| is_word_byte(*byte)).count();
                }
            }
            return Some((start, &input[start..*offset]));
        }
        None
    }
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$' | b'#') || !byte.is_ascii()
}

fn alternative_quote(text: &str) -> Option<(usize, char)> {
    let prefix = match text.as_bytes() {
        [b'q' | b'Q', b'\'', ..] => 2,
        [b'n' | b'N', b'q' | b'Q', b'\'', ..] => 3,
        _ => return None,
    };
    let open = text[prefix..].chars().next()?;
    if open.is_whitespace() {
        return None;
    }
    let close = match open {
        '[' => ']',
        '{' => '}',
        '(' => ')',
        '<' => '>',
        other => other,
    };
    Some((prefix + open.len_utf8(), close))
}

#[cfg(test)]
#[path = "oracle_statements_tests.rs"]
mod tests;
