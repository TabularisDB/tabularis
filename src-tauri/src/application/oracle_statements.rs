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

#[derive(Default)]
pub(super) struct OracleScript {
    state: StatementState,
}

#[derive(Default)]
struct StatementState {
    lexer: Lexer,
    kind: Option<StatementKind>,
    first_code: Option<usize>,
    trailing_semicolon: Option<usize>,
    pending_slash: Option<PendingSlash>,
    block: AnonymousBlock,
}

struct PendingSlash {
    position: usize,
    // A nonreserved word can be an operand or the start of a command.
    // Keep its position across comments and physical lines.
    prefix: Option<Prefix>,
}

struct Prefix {
    start: usize,
    word: String,
    state: PrefixState,
}

#[derive(PartialEq, Eq)]
enum PrefixState {
    Command,
    CallTarget,
    Confirmed,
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
        rules: &SqlScanRules,
        pending: &str,
        line: &str,
        at_line_start: bool,
    ) -> Option<(usize, usize)> {
        let state = &mut self.state;
        if at_line_start && state.lexer.in_code() && line.trim() == "/" {
            let Some(first_code) = state.first_code else {
                return Some((0, line.len()));
            };
            // A second slash after an operand can start another division.
            if state.trailing_semicolon.is_some()
                || state
                    .pending_slash
                    .as_ref()
                    .is_some_and(|slash| slash.prefix.is_none())
            {
                return Some((0, line.len()));
            }
            // Java units can end in a brace or a resource name. Their slash
            // is a delimiter regardless of the following SQL statement.
            if state
                .kind
                .unwrap_or_else(|| statement_kind(rules, &pending[first_code..], ""))
                == StatementKind::Java
            {
                return Some((0, line.len()));
            }
            // In unfinished SQL the slash may divide two operands. Keep it
            // until the next significant token or EOF resolves the ambiguity.
            state.pending_slash = Some(PendingSlash {
                position: pending.len() + line.len() - line.trim_start().len(),
                prefix: None,
            });
            return None;
        }

        let mut offset = 0;
        while let Some((start, token)) = state.lexer.next_token(rules, line, &mut offset) {
            if let Some(slash) = &mut state.pending_slash {
                let boundary = match &slash.prefix {
                    Some(prefix) if prefix.state == PrefixState::CallTarget => {
                        Some(matches!(token, "(" | "." | "@"))
                    }
                    Some(prefix) => starts_statement(&prefix.word, Some(token)),
                    None => starts_statement(token, None),
                };
                match boundary {
                    Some(true) => {
                        if let Some(prefix) = &mut slash.prefix {
                            // CALL log(...) invokes a routine, but call LOG ERRORS
                            // can be a divisor followed by an error logging clause.
                            if prefix.state == PrefixState::Command
                                && prefix.word.eq_ignore_ascii_case("CALL")
                            {
                                prefix.state = PrefixState::CallTarget;
                                continue;
                            }
                            prefix.state = PrefixState::Confirmed;
                        }
                        // Keep the prefix and any intervening comments with
                        // the next statement. Rescan the confirming token.
                        return Some((start, start));
                    }
                    Some(false) => state.pending_slash = None,
                    None => {
                        slash.prefix = Some(Prefix {
                            start: pending.len() + start,
                            word: token.to_owned(),
                            state: PrefixState::Command,
                        });
                        continue;
                    }
                }
            }
            if token == ";" {
                let kind = *state
                    .kind
                    .get_or_insert_with(|| statement_kind(rules, pending, &line[..start]));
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
                state.first_code.get_or_insert(pending.len() + start);
                state.trailing_semicolon = None;
            }
        }
        None
    }

    pub(super) fn finish(&mut self, pending: &mut String) -> Option<String> {
        let state = std::mem::take(&mut self.state);
        let mut sql = std::mem::take(pending);
        state.first_code?;
        if let Some(slash) = state.pending_slash {
            // An unconfirmed word at EOF can still be the divisor.
            if slash
                .prefix
                .as_ref()
                .is_some_and(|prefix| prefix.state != PrefixState::Confirmed)
            {
                return Some(sql);
            }
            // Keep comments between the slash and the next statement.
            *pending = sql.split_off(slash.position + 1);
            sql.truncate(slash.position);
            if let Some(prefix) = slash.prefix {
                self.state.first_code = Some(prefix.start - slash.position - 1);
                self.state.block.observe(&prefix.word);
            }
        }
        if state.kind == Some(StatementKind::SqlWithRoutine) {
            if let Some(position) = state.trailing_semicolon {
                remove_terminator(&mut sql, position);
            }
        }
        Some(sql)
    }
}

/// A reserved opener is sufficient. For a nonreserved word, wait for
/// the next token before dispatching a potentially destructive SQL prefix.
fn starts_statement(token: &str, next: Option<&str>) -> Option<bool> {
    if is_keyword(
        token,
        &[
            "SELECT", "WITH", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP", "GRANT",
            "REVOKE", "LOCK", "RENAME", "AUDIT", "NOAUDIT", "SET", "<<",
        ],
    ) {
        return Some(true);
    }
    const COMMANDS: &[(&str, &[&str])] = &[
        ("ANALYZE", &["TABLE", "INDEX", "CLUSTER"]),
        ("MERGE", &["INTO"]),
        ("TRUNCATE", &["TABLE", "CLUSTER"]),
        ("COMMENT", &["ON"]),
        ("EXPLAIN", &["PLAN"]),
        ("FLASHBACK", &["TABLE", "DATABASE", "ARCHIVE"]),
        (
            "PURGE",
            &[
                "TABLE",
                "INDEX",
                "RECYCLEBIN",
                "DBA_RECYCLEBIN",
                "TABLESPACE",
            ],
        ),
        ("ASSOCIATE", &["STATISTICS"]),
        ("DISASSOCIATE", &["STATISTICS"]),
        ("COMMIT", &["WORK", "WRITE", "COMMENT", "FORCE"]),
        ("ROLLBACK", &["WORK", "TO", "FORCE"]),
    ];
    if let Some((_, expected)) = COMMANDS
        .iter()
        .find(|(word, _)| token.eq_ignore_ascii_case(word))
    {
        return Some(is_keyword(next?, expected));
    }
    if is_keyword(token, &["BEGIN", "DECLARE", "CALL", "SAVEPOINT"]) {
        let next = next?;
        if is_keyword(
            next,
            &[
                "WHERE",
                "FROM",
                "AND",
                "OR",
                "IS",
                "IN",
                "BETWEEN",
                "LIKE",
                "AS",
                "GROUP",
                "ORDER",
                "HAVING",
                "RETURNING",
            ],
        ) {
            return Some(false);
        }
        return Some(next.starts_with('"') || next.as_bytes()[0].is_ascii_alphabetic());
    }
    Some(false)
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
                } else if is_word_byte(text.as_bytes()[0], rules) {
                    *offset = start
                        + text
                            .bytes()
                            .take_while(|byte| is_word_byte(*byte, rules))
                            .count();
                }
            }
            return Some((start, &input[start..*offset]));
        }
        None
    }
}

fn is_word_byte(byte: u8, rules: &SqlScanRules) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(byte, b'_' | b'$')
        || (byte == b'#' && !rules.hash_comments())
        || !byte.is_ascii()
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
