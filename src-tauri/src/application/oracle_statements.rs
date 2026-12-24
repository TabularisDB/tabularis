//! Oracle statement boundaries shared by the query editor and SQL file import.

use crate::drivers::driver_trait::{DriverCapabilities, SqlDialect};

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
    SqlWithRoutine,
}

/// A batch entry is already split by the editor. Its final semicolon is part
/// of a PL/SQL unit, but is a client-side delimiter for ordinary SQL.
pub(super) fn prepare_for_execution(query: &mut String) {
    match statement_kind("", query) {
        StatementKind::Anonymous | StatementKind::PlSql => {}
        StatementKind::SqlWithRoutine => {
            let mut script = OracleScript::default();
            script.delimiter("", query, false);
            script.strip_routine_delimiter(query);
        }
        StatementKind::Sql => query.truncate(query.trim_end_matches(';').len()),
    }
}

#[derive(Default)]
pub(super) struct OracleScript {
    lexer: Lexer,
    kind: Option<StatementKind>,
    has_code: bool,
    trailing_semicolon: Option<usize>,
    block: AnonymousBlock,
}

/// Only anonymous blocks can end at their outer END. A stored unit may
/// contain several routines, each with its own END and semicolon.
#[derive(Default)]
struct AnonymousBlock {
    depth: usize,
    after_end: bool,
    local_routine: bool,
}

impl AnonymousBlock {
    fn observe(&mut self, token: &str) {
        // An optional block label can follow the outer END.
        if self.depth == 0 && self.after_end {
            return;
        }
        if self.depth == 0 && is_keyword(token, &["FUNCTION", "PROCEDURE"]) {
            // A local routine in DECLARE can finish before the outer BEGIN.
            self.local_routine = true;
        }
        if token.eq_ignore_ascii_case("END") {
            self.depth = self.depth.saturating_sub(1);
            self.after_end = true;
        } else if !std::mem::take(&mut self.after_end)
            && is_keyword(token, &["BEGIN", "IF", "LOOP", "CASE"])
        {
            self.depth += 1;
        }
    }

    fn ends_here(&self) -> bool {
        self.depth == 0 && self.after_end && !self.local_routine
    }
}

impl OracleScript {
    /// Oracle needs LF to end a line comment. Preserve CR inside quoted
    /// literals, where changing the line ending would change the data.
    pub(super) fn append_line(&self, pending: &mut String, line: &str) {
        if self.lexer.state == LexState::Code && line.ends_with('\r') {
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
        // A slash in unfinished SQL can be division. Never dispatch its prefix.
        if at_line_start
            && self.lexer.state == LexState::Code
            && (!self.has_code || self.trailing_semicolon.is_some())
            && line.trim() == "/"
        {
            return Some((0, line.len()));
        }

        let mut offset = 0;
        while let Some((start, token)) = self.lexer.next_token(line, &mut offset) {
            if token == ";" {
                let kind = *self
                    .kind
                    .get_or_insert_with(|| statement_kind(pending, &line[..start]));
                if kind == StatementKind::Sql {
                    return Some((start, offset));
                }
                if kind == StatementKind::Anonymous && self.block.ends_here() {
                    let end = if line[offset..].trim_start().starts_with("--") {
                        line.len()
                    } else {
                        offset
                    };
                    return Some((end, end));
                }
                self.block.after_end = false;
                self.trailing_semicolon = Some(pending.len() + start);
            } else {
                if self.kind.is_none() || self.kind == Some(StatementKind::Anonymous) {
                    self.block.observe(token);
                }
                self.has_code = true;
                self.trailing_semicolon = None;
            }
        }
        None
    }

    pub(super) fn finish(&mut self, mut pending: String) -> Option<String> {
        let statement = std::mem::take(self);
        if !statement.has_code {
            return None;
        }
        statement.strip_routine_delimiter(&mut pending);
        Some(pending)
    }

    fn strip_routine_delimiter(&self, sql: &mut String) {
        // The enclosing SELECT uses the SQL rule even though its local
        // routines contain semicolons.
        if let Some(position) = self
            .trailing_semicolon
            .filter(|_| self.kind == Some(StatementKind::SqlWithRoutine))
        {
            let start = sql[..position].trim_end_matches(';').len();
            sql.drain(start..=position);
        }
    }
}

fn statement_kind(prefix: &str, rest: &str) -> StatementKind {
    use StatementKind::{PlSql, Sql, SqlWithRoutine};

    let mut lexer = Lexer::default();
    let mut part = prefix;
    let mut remaining = Some(rest);
    let mut offset = 0;
    let mut next = || loop {
        if let Some((_, token)) = lexer.next_token(part, &mut offset) {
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
    if is_keyword(
        object,
        &["FUNCTION", "PROCEDURE", "TRIGGER", "PACKAGE", "CLASS"],
    ) || (object.eq_ignore_ascii_case("TYPE") && next().eq_ignore_ascii_case("BODY"))
        || (object.eq_ignore_ascii_case("JAVA")
            && is_keyword(next(), &["SOURCE", "CLASS", "RESOURCE"]))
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
    state: LexState,
}

#[derive(Default, PartialEq, Eq)]
enum LexState {
    #[default]
    Code,
    BlockComment,
    Quoted(char),
    AlternativeQuote(char),
}

impl Lexer {
    // Quoted tokens are reported at their opener. The lexer retains open
    // quotes/comments at a line break so an embedded slash is just text.
    fn next_token<'a>(&mut self, input: &'a str, offset: &mut usize) -> Option<(usize, &'a str)> {
        while *offset < input.len() {
            let start = *offset;
            let text = &input[start..];
            let resume = match self.state {
                LexState::BlockComment => text.find("*/").map(|index| index + 2),
                LexState::Quoted(quote) => quoted_end(text, quote),
                LexState::AlternativeQuote(close) => {
                    text.match_indices(close).find_map(|(index, _)| {
                        let end = index + close.len_utf8();
                        text[end..].starts_with('\'').then_some(end + 1)
                    })
                }
                LexState::Code => {
                    let ch = text.chars().next()?;
                    if ch.is_whitespace() {
                        *offset += ch.len_utf8();
                    } else if text.starts_with("--") {
                        *offset += text.find(['\r', '\n']).unwrap_or(text.len());
                    } else if text.starts_with("/*") {
                        self.state = LexState::BlockComment;
                        *offset += 2;
                    } else {
                        let width = if let Some((width, close)) = alternative_quote(text) {
                            self.state = LexState::AlternativeQuote(close);
                            width
                        } else if matches!(ch, '\'' | '"') {
                            self.state = LexState::Quoted(ch);
                            1
                        } else if text.starts_with("<<") || text.starts_with(">>") {
                            2
                        } else if is_word_byte(text.as_bytes()[0]) {
                            text.bytes().take_while(|byte| is_word_byte(*byte)).count()
                        } else {
                            ch.len_utf8()
                        };
                        *offset += width;
                        return Some((start, &input[start..*offset]));
                    }
                    continue;
                }
            };
            if let Some(width) = resume {
                *offset += width;
                self.state = LexState::Code;
            } else {
                *offset = input.len();
            }
        }
        None
    }
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$' | b'#') || !byte.is_ascii()
}

fn quoted_end(text: &str, quote: char) -> Option<usize> {
    let mut quotes = text.match_indices(quote).peekable();
    while let Some((index, _)) = quotes.next() {
        if quotes.peek().is_some_and(|(next, _)| *next == index + 1) {
            quotes.next();
        } else {
            return Some(index + 1);
        }
    }
    None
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
