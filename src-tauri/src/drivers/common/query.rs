use crate::ai_activity::{has_multiple_statements, has_multiple_statements_for_capabilities};
use crate::drivers::driver_trait::{DriverCapabilities, SqlDialect};
use crate::drivers::sql_syntax::SqlSyntax;

/// Check if a query is a SELECT statement.
///
/// Leading SQL comments are stripped before checking, matching
/// [`returns_result_set`] and [`is_explainable_query`] — drivers rely
/// on this to route commented-header SELECTs through the pagination
/// path.
pub fn is_select_query(query: &str) -> bool {
    is_select_query_for(query, false)
}

/// [`is_select_query`] for a driver whose resolved syntax has `#` line
/// comments (`hash_comments`). Must use the same flag as
/// [`returns_result_set_for`] so `# note\nSELECT 1` is paginated too.
pub fn is_select_query_for(query: &str, hash_comments: bool) -> bool {
    strip_leading_sql_comments_for(query, hash_comments)
        .trim_start()
        .to_uppercase()
        .starts_with("SELECT")
}

/// Strip leading SQL comments (`-- …` line comments and `/* … */` block
/// comments) and whitespace so the first statement keyword is at position 0.
///
/// A leading `#` is kept: it is code (or an error) outside MySQL-like
/// syntaxes. Drivers whose resolved syntax has `#` comments use
/// [`strip_leading_sql_comments_for`].
pub fn strip_leading_sql_comments(query: &str) -> &str {
    strip_leading_sql_comments_for(query, false)
}

/// [`strip_leading_sql_comments`] that also strips `# …` line comments when
/// `hash_comments` is set (the driver's resolved `SqlSyntax::hash_comments`,
/// e.g. MySQL / MariaDB).
pub fn strip_leading_sql_comments_for(query: &str, hash_comments: bool) -> &str {
    let mut s = query;
    loop {
        s = s.trim_start();
        if s.starts_with("--") || (hash_comments && s.starts_with('#')) {
            match s.find('\n') {
                Some(pos) => s = &s[pos + 1..],
                None => return "",
            }
        } else if s.starts_with("/*") {
            match s.find("*/") {
                Some(pos) => s = &s[pos + 2..],
                None => return "",
            }
        } else {
            break;
        }
    }
    s
}

/// Returns true if a SQLite statement produces a row stream.
/// Used by drivers to pick between the fetch-rows path and the
/// execute-and-collect-affected-rows path so INSERT/UPDATE/DELETE no
/// longer hardcode `affected_rows: 0`.
///
/// `CALL` is intentionally treated as result-set-bearing: a MySQL stored
/// procedure may or may not return one, and the fetch path degrades to
/// `(rows: [], affected_rows: 0)` for the no-result case without
/// erroring — losing accurate affected_rows for procs that mutate is the
/// lesser evil compared to misclassifying procedures that do return
/// rows.
///
/// MySQL's table maintenance statements (`ANALYZE`, `CHECK`, `CHECKSUM`,
/// `OPTIMIZE`, `REPAIR TABLE`) and its `HELP` return rows too. Where one
/// returns none (PostgreSQL's `ANALYZE`), the fetch path gives an empty
/// result, as for `CALL`. PostgreSQL's cursor `FETCH` stays on the execute
/// path: the fetch path stops reading at the editor's row limit, after the
/// cursor has already moved past every fetched row.
pub fn returns_result_set(query: &str) -> bool {
    classify_result_set(query, false, true)
}

/// [`returns_result_set`] for a driver whose resolved syntax has `#` line
/// comments (`hash_comments`), so `# note\nSELECT 1` still fetches rows.
///
/// A query in parentheses returns rows too: `(SELECT …) UNION ALL (SELECT …)`
/// is the form MySQL needs when each branch has its own `ORDER BY` / `LIMIT`.
/// With an `INTO` clause its rows go to variables or a file and the server
/// answers with a row count, so that statement stays on the execute path.
/// SQLite has no statement that starts with a parenthesis, so
/// [`returns_result_set`] does not look through one.
pub fn returns_result_set_for(query: &str, hash_comments: bool) -> bool {
    classify_result_set(query, hash_comments, false)
}

fn classify_result_set(query: &str, hash_comments: bool, sqlite_syntax: bool) -> bool {
    let body = strip_leading_sql_comments_for(query, hash_comments);
    // `hash_comments` is set for MySQL/MariaDB only, which is also the
    // one dialect whose `--` comments need a space after them and
    // whose strings read a backslash as an escape.
    let rules = ScanRules {
        hash_comments,
        line_comment_requires_space: hash_comments,
        backslash_escapes: hash_comments,
        dollar_quoting: false,
        negative_limit_unbounded: false,
        sqlite_syntax,
    };
    if !sqlite_syntax && body.starts_with('(') {
        return parenthesized_query_returns_rows(body, rules);
    }
    match leading_keyword(body).as_str() {
        "SELECT" | "WITH" | "SHOW" | "EXPLAIN" | "DESCRIBE" | "DESC" | "VALUES" | "TABLE"
        | "PRAGMA" | "CALL" | "ANALYZE" | "CHECK" | "CHECKSUM" | "OPTIMIZE" | "REPAIR" | "HELP" => {
            true
        }
        // `INSERT … RETURNING id` (PostgreSQL, SQLite, MariaDB) sends rows back
        // like a SELECT; executing it for a row count would drop them.
        "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "REPLACE" => has_returning_clause(body, rules),
        _ => false,
    }
}

/// The first word of a statement, uppercased; empty when the statement starts
/// with anything else.
fn leading_keyword(statement: &str) -> String {
    statement
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .next()
        .unwrap_or("")
        .to_uppercase()
}

/// Whether a statement that starts with `(` is a query in parentheses that
/// sends its rows back. Executed for a row count, it would lose them.
fn parenthesized_query_returns_rows(statement: &str, rules: ScanRules) -> bool {
    let query = strip_leading_parentheses_for(statement, rules.hash_comments);
    matches!(
        leading_keyword(query).as_str(),
        "SELECT" | "WITH" | "VALUES" | "TABLE"
    ) && !has_into_clause(statement, rules)
}

/// Strip the parentheses, whitespace and comments a statement starts with, in
/// whatever order they come, so the keyword of the query inside is at
/// position 0: `-- note\n( /* x */ (SELECT 1))` gives `SELECT 1))`.
///
/// `leadingKeyword` in `packages/web-ui/src/utils/sqlSplitter/classify.ts`
/// peels a statement the same way.
pub(super) fn strip_leading_parentheses_for(query: &str, hash_comments: bool) -> &str {
    let mut s = strip_leading_sql_comments_for(query, hash_comments);
    while let Some(rest) = s.strip_prefix('(') {
        s = strip_leading_sql_comments_for(rest, hash_comments);
    }
    s
}

/// Whether the statement has an `INTO` at any parenthesis depth, outside
/// comments, strings and quoted names: `(SELECT … INTO @t)` as much as
/// `(SELECT …) INTO @t`. Only the leading word of a token is compared, so
/// `INTO@t` is the clause while `o.into`, `@into` and `into_count` are names.
pub(super) fn has_into_clause(statement: &str, rules: ScanRules) -> bool {
    // The tokenizer keeps a parenthesized group as one token, so the inside
    // of each group is scanned in turn.
    let mut pending = vec![statement.to_string()];
    while let Some(text) = pending.pop() {
        for (token, _) in tokenize_sql_with_pos(&text, rules) {
            if let Some(group) = token.strip_prefix('(') {
                pending.push(group.strip_suffix(')').unwrap_or(group).to_string());
            } else if token[..leading_word_end(&token)].eq_ignore_ascii_case("INTO") {
                return true;
            }
        }
    }
    false
}

/// Where the leading word of a token ends: at its first ASCII character that
/// cannot be part of a name.
fn leading_word_end(token: &str) -> usize {
    token
        .find(|c: char| c.is_ascii() && !c.is_ascii_alphanumeric() && !matches!(c, '_' | '$'))
        .unwrap_or(token.len())
}

/// Whether the statement has a `RETURNING` clause of its own: a top-level
/// token, not one inside a comment, a string, a quoted name or a
/// parenthesized subquery. The keyword may touch punctuation
/// (`RETURNING*`), so only the leading word of a token is compared.
fn has_returning_clause(statement: &str, rules: ScanRules) -> bool {
    let tokens = tokenize_sql_with_pos(statement, rules);
    tokens.iter().enumerate().any(|(index, (token, _))| {
        let word_end = leading_word_end(token);
        if !token[..word_end].eq_ignore_ascii_case("RETURNING") {
            return false;
        }

        if !rules.hash_comments {
            return true;
        }

        // MySQL accepts RETURNING as an unquoted identifier. Look at the
        // neighbouring tokens, accounting for punctuation glued to a word.
        let previous = index.checked_sub(1).map_or("", |i| tokens[i].0.as_str());
        let next = if word_end < token.len() {
            &token[word_end..]
        } else {
            tokens.get(index + 1).map_or("", |(next, _)| next.as_str())
        };
        mysql_returning_clause_context(previous, next)
    })
}

fn mysql_returning_clause_context(previous: &str, next: &str) -> bool {
    // The keyword comes after a complete DML clause. These tokens still
    // expect an identifier or expression, so RETURNING may be part of it.
    const EXPECTS_OPERAND: &[&str] = &[
        "AND", "AS", "BETWEEN", "BY", "CASE", "DELETE", "DIV", "ELSE", "FROM", "HAVING", "IN",
        "INSERT", "INTO", "IS", "JOIN", "LIKE", "MOD", "NOT", "ON", "OR", "REGEXP", "REPLACE",
        "RLIKE", "SELECT", "SET", "THEN", "UPDATE", "USING", "WHEN", "WHERE", "XOR",
    ];
    if previous.ends_with(|ch| ",.=<>+-*/%|&^!~".contains(ch))
        || EXPECTS_OPERAND
            .iter()
            .any(|keyword| previous.eq_ignore_ascii_case(keyword))
    {
        return false;
    }

    // A clause needs a projection. Allow a wildcard and unary operators
    // (e.g. RETURNING -id) but reject punctuation that continues a name
    // or a binary comparison, as well as the next statement clause.
    const CONTINUES_STATEMENT: &[&str] = &[
        "AND", "ASC", "BETWEEN", "DESC", "FROM", "GROUP", "HAVING", "IN", "IS", "LIKE", "LIMIT",
        "ON", "OR", "ORDER", "REGEXP", "RLIKE", "SET", "USING", "VALUES", "WHERE", "XOR",
    ];
    let qualified_name = next
        .strip_prefix('.')
        .is_some_and(|suffix| !suffix.starts_with(|ch: char| ch.is_ascii_digit()));
    !next.is_empty()
        && !qualified_name
        && !next.starts_with(|ch| ",;=<>/%|&^".contains(ch))
        && !CONTINUES_STATEMENT
            .iter()
            .any(|keyword| next.eq_ignore_ascii_case(keyword))
}

/// Check if a query type supports EXPLAIN.
///
/// MySQL/MariaDB support EXPLAIN for DML statements only:
/// SELECT, INSERT, UPDATE, DELETE, REPLACE, and WITH (CTE).
/// PostgreSQL 15+ and Oracle also support EXPLAIN MERGE.
/// DDL statements (CREATE, DROP, ALTER, TRUNCATE, etc.) are not supported.
/// Leading SQL comments are stripped before checking.
///
/// Kept in sync with the TypeScript classifier in
/// `packages/web-ui/src/utils/sqlSplitter/classify.ts` (EXPLAINABLE_KEYWORDS) so the
/// editor's Explain UI cannot offer a statement the backend will refuse.
pub fn is_explainable_query(query: &str) -> bool {
    is_explainable_query_for(query, false)
}

/// [`is_explainable_query`] for a driver whose resolved syntax has `#` line
/// comments (`hash_comments`), so `# note\nSELECT 1` can be explained.
pub fn is_explainable_query_for(query: &str, hash_comments: bool) -> bool {
    let upper = strip_leading_sql_comments_for(query, hash_comments).to_uppercase();
    upper.starts_with("SELECT")
        || upper.starts_with("INSERT")
        || upper.starts_with("UPDATE")
        || upper.starts_with("DELETE")
        || upper.starts_with("REPLACE")
        || upper.starts_with("WITH")
        || upper.starts_with("TABLE")
        || upper.starts_with("MERGE")
}

/// Error returned when an EXPLAIN target holds more than one statement.
pub const EXPLAIN_MULTIPLE_STATEMENTS: &str =
    "EXPLAIN runs on a single statement. Remove the other statements and try again.";

/// Error returned when an EXPLAIN target is not a statement EXPLAIN accepts.
pub const EXPLAIN_NOT_EXPLAINABLE: &str = "EXPLAIN is only supported for DML statements (SELECT, INSERT, UPDATE, DELETE, REPLACE). DDL statements like CREATE, DROP, or ALTER cannot be explained.";

/// Check that `query` is exactly one statement that EXPLAIN accepts, as a
/// driver declaring `capabilities` would read it.
///
/// Drivers build their EXPLAIN by prefixing the query (`EXPLAIN … {query}`).
/// A second statement after a `;` would then run as itself on drivers that
/// execute every statement of a string (SQLite, MySQL over the text
/// protocol), and a target that starts with `ANALYZE` or `EXPLAIN` would turn
/// the prefix into `EXPLAIN ANALYZE`, which executes. Both are refused here,
/// before any driver sees the query. The statement count fails closed: a `;`
/// that any of the driver's lexer profiles sees as a separator counts.
pub fn check_explainable_statement(
    query: &str,
    capabilities: &DriverCapabilities,
) -> Result<(), String> {
    let hash_comments = SqlSyntax::resolve(capabilities).hash_comments;
    if has_multiple_statements_for_capabilities(query, Some(capabilities)) {
        return Err(EXPLAIN_MULTIPLE_STATEMENTS.to_string());
    }
    if !is_explainable_query_for(query, hash_comments) {
        return Err(EXPLAIN_NOT_EXPLAINABLE.to_string());
    }
    Ok(())
}

/// [`check_explainable_statement`] for a built-in driver that knows its own
/// `dialect` and comment rules but has no capabilities at hand.
pub fn check_explainable_statement_for_dialect(
    query: &str,
    dialect: SqlDialect,
    hash_comments: bool,
) -> Result<(), String> {
    if has_multiple_statements(query, Some(dialect)) {
        return Err(EXPLAIN_MULTIPLE_STATEMENTS.to_string());
    }
    if !is_explainable_query_for(query, hash_comments) {
        return Err(EXPLAIN_NOT_EXPLAINABLE.to_string());
    }
    Ok(())
}

/// Calculate offset for pagination
pub fn calculate_offset(page: u32, page_size: u32) -> u32 {
    (page - 1) * page_size
}

/// Read a quoted token (`'...'`, `"..."`, or `` `...` ``) starting at
/// `chars[*i]`, which must be the opening quote. The doubled-quote
/// escape (`''`, `""`, ` `` `) is consumed as a single literal quote.
/// On return `*i` points past the closing quote (or past end-of-input
/// for an unterminated literal — kept as-is for parity with the rest
/// of the tokenizer's lenient behaviour).
fn read_quoted(
    chars: &[(usize, char)],
    i: &mut usize,
    quote: char,
    backslash_escapes: bool,
) -> String {
    let len = chars.len();
    let mut token = String::new();
    token.push(quote);
    *i += 1;
    while *i < len {
        let ch = chars[*i].1;
        token.push(ch);
        if quote != '`' && backslash_escapes && ch == '\\' && *i + 1 < len {
            *i += 1;
            token.push(chars[*i].1);
        } else if ch == quote {
            if *i + 1 < len && chars[*i + 1].1 == quote {
                *i += 1;
                token.push(chars[*i].1);
            } else {
                *i += 1;
                break;
            }
        }
        *i += 1;
    }
    token
}

/// Whether the quote at `chars[i]` opens a PostgreSQL `E'...'` string, where a
/// backslash escapes the next character even with standard strings.
pub(super) fn is_e_string(chars: &[(usize, char)], i: usize) -> bool {
    chars[i].1 == '\''
        && i >= 1
        && matches!(chars[i - 1].1, 'E' | 'e')
        && (i < 2 || !(chars[i - 2].1.is_alphanumeric() || chars[i - 2].1 == '_'))
}

/// Whether a backslash escapes inside the quoted string opening at
/// `chars[i]`. `escape_string_end` is the index just past the last
/// single-quoted string that used backslash escapes: PostgreSQL continues a
/// string across whitespace (and `--` comments) that holds a newline, and
/// only the first part of a continued `E'...'` string carries the `E`.
fn string_escapes(
    chars: &[(usize, char)],
    i: usize,
    rules: ScanRules,
    escape_string_end: Option<usize>,
) -> bool {
    let continues = |end: usize| {
        if chars[i].1 != '\'' || end > i {
            return false;
        }
        let mut newline = false;
        let mut j = end;
        while j < i {
            match chars[j].1 {
                '-' if chars[j + 1].1 == '-' => {
                    while j < i && chars[j].1 != '\n' {
                        j += 1;
                    }
                }
                '\n' | '\r' => {
                    newline = true;
                    j += 1;
                }
                ch if ch.is_whitespace() => j += 1,
                _ => return false,
            }
        }
        newline
    };
    rules.backslash_escapes || is_e_string(chars, i) || escape_string_end.is_some_and(continues)
}

/// A driver's comment, string and quoted-name rules for
/// [`build_paginated_query_for`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ScanRules {
    /// `# …` is a line comment (MySQL/MariaDB; in PostgreSQL `#`, `#>`,
    /// `#>>`, `#-` are operators).
    pub hash_comments: bool,
    /// `--` starts a comment only before whitespace or the end (MySQL/MariaDB;
    /// PostgreSQL and SQLite accept `--note`).
    pub line_comment_requires_space: bool,
    /// A backslash escapes the next character in a quoted string
    /// (MySQL/MariaDB, and PostgreSQL with `standard_conforming_strings =
    /// off`). In SQLite and PostgreSQL standard strings it is an ordinary
    /// character; PostgreSQL `E'...'` strings still escape.
    pub backslash_escapes: bool,
    /// `$tag$...$tag$` and `$$...$$` are PostgreSQL string delimiters.
    pub dollar_quoting: bool,
    /// A negative `LIMIT` count means no limit (SQLite only; MySQL and
    /// PostgreSQL reject it, and that error must reach the user).
    pub negative_limit_unbounded: bool,
    /// `[...]` quotes a name, up to the first `]`; `?` or `?NNN` is a
    /// parameter that ends the word before it; and a parameter's Tcl-style
    /// suffix, as in `$name(text)`, is part of the parameter (SQLite only; in
    /// PostgreSQL `[` is an array subscript and `?` an operator, and MySQL
    /// has no bracket quoting).
    pub sqlite_syntax: bool,
}

/// The rules [`build_paginated_query`] and the public helpers use when no
/// driver is given: MySQL's, the most restrictive.
const DEFAULT_SCAN_RULES: ScanRules = ScanRules {
    hash_comments: true,
    line_comment_requires_space: true,
    backslash_escapes: true,
    dollar_quoting: false,
    negative_limit_unbounded: false,
    sqlite_syntax: false,
};

/// If a comment starts at `chars[i]`, returns the index just past it: past
/// the end of the line for `--` and `#`, past `*/` for `/* */` (or the end of
/// the input when either is not closed), following `rules` as
/// [`trailing_comment_start`] does.
fn comment_end(chars: &[(usize, char)], i: usize, rules: ScanRules) -> Option<usize> {
    let at = |index: usize| chars.get(index).map(|&(_, ch)| ch);
    let line_end = |from: usize| {
        let mut end = from;
        while end < chars.len() && chars[end].1 != '\n' {
            end += 1;
        }
        end
    };
    match (at(i), at(i + 1)) {
        (Some('-'), Some('-'))
            if !rules.line_comment_requires_space
                || !matches!(at(i + 2), Some(ch) if !ch.is_whitespace()) =>
        {
            Some(line_end(i + 2))
        }
        (Some('#'), _) if rules.hash_comments => Some(line_end(i + 1)),
        (Some('/'), Some('*')) => {
            let mut end = i + 2;
            while end < chars.len() && !(chars[end].1 == '*' && at(end + 1) == Some('/')) {
                end += 1;
            }
            Some((end + 2).min(chars.len()))
        }
        _ => None,
    }
}

/// If a PostgreSQL dollar-quoted string (`$$...$$`, `$tag$...$tag$`) starts
/// at `chars[i]`, the index just past its closing delimiter (or the end of the
/// input when it is not closed). A `$` right after an identifier character is
/// part of that identifier, and `$1` is a parameter, so neither opens one.
fn dollar_quote_end(chars: &[(usize, char)], i: usize) -> Option<usize> {
    if chars.get(i).map(|&(_, ch)| ch) != Some('$') {
        return None;
    }
    if i > 0 {
        let prev = chars[i - 1].1;
        if prev.is_alphanumeric() || prev == '_' || prev == '$' {
            return None;
        }
    }
    let mut j = i + 1;
    while j < chars.len() && (chars[j].1.is_alphanumeric() || chars[j].1 == '_') {
        if j == i + 1 && chars[j].1.is_ascii_digit() {
            return None;
        }
        j += 1;
    }
    if j >= chars.len() || chars[j].1 != '$' {
        return None;
    }
    let delimiter: Vec<char> = chars[i..=j].iter().map(|&(_, ch)| ch).collect();
    let mut k = j + 1;
    while k + delimiter.len() <= chars.len() {
        if chars[k..k + delimiter.len()]
            .iter()
            .map(|&(_, ch)| ch)
            .eq(delimiter.iter().copied())
        {
            return Some(k + delimiter.len());
        }
        k += 1;
    }
    Some(chars.len())
}

/// The index just past the SQLite `[...]` name that opens at `chars[start]`:
/// past its first `]`, or the end of the input when it is not closed.
fn sqlite_bracket_end(chars: &[(usize, char)], start: usize) -> usize {
    chars[start + 1..]
        .iter()
        .position(|&(_, ch)| ch == ']')
        .map_or(chars.len(), |offset| start + offset + 2)
}

/// If a SQLite named parameter starts at `chars[i]`, the index just past its
/// name and, when it has a Tcl-style suffix as in `$name(text)`, the index
/// just past the suffix's `)`. The name follows `$`, `:`, `@` or `#` and may
/// hold `::`. The suffix runs to the first `)` and holds no whitespace; its
/// text is the parameter's own, not SQL. A `$` inside a word opens nothing
/// (`a$b` is a name).
fn sqlite_parameter_end(chars: &[(usize, char)], i: usize) -> Option<(usize, Option<usize>)> {
    let is_name_char =
        |ch: char| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$' || !ch.is_ascii();
    let first = chars.get(i)?.1;
    if !matches!(first, '$' | ':' | '@' | '#') {
        return None;
    }
    if first == '$' && i > 0 && is_name_char(chars[i - 1].1) {
        return None;
    }
    let mut j = i + 1;
    let mut name_chars = 0;
    while let Some(&(_, ch)) = chars.get(j) {
        if is_name_char(ch) {
            name_chars += 1;
            j += 1;
        } else if ch == ':' && chars.get(j + 1).is_some_and(|&(_, next)| next == ':') {
            j += 2;
        } else {
            break;
        }
    }
    if name_chars == 0 {
        return None;
    }
    if chars.get(j).map(|&(_, ch)| ch) != Some('(') {
        return Some((j, None));
    }
    let mut end = j + 1;
    while let Some(&(_, ch)) = chars.get(end) {
        match ch {
            ')' => return Some((j, Some(end + 1))),
            ' ' | '\t' | '\n' | '\x0b' | '\x0c' | '\r' => break,
            _ => end += 1,
        }
    }
    Some((j, None))
}

/// Simple SQL tokenizer that respects:
/// - Single-quoted strings ('...')
/// - Double-quoted identifiers ("...")
/// - Backtick-quoted identifiers (`...`)
/// - PostgreSQL dollar-quoted strings (`$$...$$`) for drivers without `#`
///   comments
/// - SQLite's bracket-quoted identifiers (`[...]`), `?` / `?NNN` parameters
///   and parameter suffixes (`$name(...)`), with `rules.sqlite_syntax`
/// - Parenthesized groups (treated as single tokens)
/// - Whitespace as delimiter
///
/// This prevents keywords like LIMIT or OFFSET from being matched
/// inside string literals, quoted identifiers, or table names such as
/// `tapp_appointment_message_event_limit`. Each token is returned with
/// its starting byte offset so callers can slice the original input
/// instead of rebuilding it from tokens.
fn tokenize_sql_with_pos(sql: &str, rules: ScanRules) -> Vec<(String, usize)> {
    let mut tokens: Vec<(String, usize)> = Vec::new();
    let chars: Vec<(usize, char)> = sql.char_indices().collect();
    let len = chars.len();
    let mut escape_string_end = None;
    let mut i = 0;

    while i < len {
        let (start_byte, c) = chars[i];

        if c.is_whitespace() {
            i += 1;
            continue;
        }

        // A quote or parenthesis inside a comment must not open a token.
        if let Some(end) = comment_end(&chars, i, rules) {
            i = end;
            continue;
        }

        // A bracket, quote or parenthesis inside `$name(...)` is the
        // parameter's own text.
        if rules.sqlite_syntax {
            if let Some((_, Some(end))) = sqlite_parameter_end(&chars, i) {
                tokens.push((
                    chars[i..end].iter().map(|&(_, ch)| ch).collect(),
                    start_byte,
                ));
                i = end;
                continue;
            }
        }

        if rules.sqlite_syntax && matches!(c, '[' | '?') {
            let end = if c == '[' {
                sqlite_bracket_end(&chars, i)
            } else {
                // SQLite's positional parameters are `?` and `?NNN`.
                i + 1
                    + chars[i + 1..]
                        .iter()
                        .take_while(|(_, ch)| ch.is_ascii_digit())
                        .count()
            };
            tokens.push((
                chars[i..end].iter().map(|&(_, ch)| ch).collect(),
                start_byte,
            ));
            i = end;
            continue;
        }

        if c == '\'' || c == '"' || c == '`' {
            let escapes = string_escapes(&chars, i, rules, escape_string_end);
            let token = read_quoted(&chars, &mut i, c, escapes);
            escape_string_end = (c == '\'' && escapes).then_some(i);
            tokens.push((token, start_byte));
            continue;
        }

        // In MySQL `$` is an identifier character, so only the other drivers
        // read dollar quotes.
        if rules.dollar_quoting {
            if let Some(end) = dollar_quote_end(&chars, i) {
                tokens.push((
                    chars[i..end].iter().map(|&(_, ch)| ch).collect(),
                    start_byte,
                ));
                i = end;
                continue;
            }
        }

        if c == '(' {
            let mut token = String::new();
            let mut depth = 0;
            while i < len {
                if let Some(end) = comment_end(&chars, i, rules) {
                    token.extend(chars[i..end].iter().map(|&(_, ch)| ch));
                    i = end;
                    continue;
                }
                // A quote or parenthesis inside a dollar-quoted string
                // (`length($$a"b$$)`) is data.
                if rules.dollar_quoting {
                    if let Some(end) = dollar_quote_end(&chars, i) {
                        token.extend(chars[i..end].iter().map(|&(_, ch)| ch));
                        i = end;
                        continue;
                    }
                }
                let ch = chars[i].1;
                if rules.sqlite_syntax {
                    let end = match ch {
                        '[' => Some(sqlite_bracket_end(&chars, i)),
                        _ => sqlite_parameter_end(&chars, i)
                            .map(|(name_end, suffix_end)| suffix_end.unwrap_or(name_end)),
                    };
                    if let Some(end) = end {
                        token.extend(chars[i..end].iter().map(|&(_, ch)| ch));
                        i = end;
                        continue;
                    }
                }
                token.push(ch);
                if ch == '(' {
                    depth += 1;
                } else if ch == ')' {
                    depth -= 1;
                    if depth == 0 {
                        i += 1;
                        break;
                    }
                } else if ch == '\'' || ch == '"' || ch == '`' {
                    // A parenthesis inside a string or quoted identifier
                    // (`CONCAT(name, ")")`) must not change the depth.
                    let quote = ch;
                    // A backslash escapes the quote in the dialects that read
                    // it as an escape (`"a\"b"` in MySQL); a backtick
                    // identifier has no escapes.
                    let backslash_escapes = rules.backslash_escapes && quote != '`';
                    i += 1;
                    while i < len {
                        let inner = chars[i].1;
                        token.push(inner);
                        if backslash_escapes && inner == '\\' && i + 1 < len {
                            i += 1;
                            token.push(chars[i].1);
                        } else if inner == quote {
                            if i + 1 < len && chars[i + 1].1 == quote {
                                i += 1;
                                token.push(chars[i].1);
                            } else {
                                break;
                            }
                        }
                        i += 1;
                    }
                }
                i += 1;
            }
            tokens.push((token, start_byte));
            continue;
        }

        let mut token = String::new();
        while i < len {
            let ch = chars[i].1;
            if ch.is_whitespace()
                || ch == '('
                || ch == '\''
                || ch == '"'
                || ch == '`'
                || (rules.sqlite_syntax && matches!(ch, '[' | '?'))
                || comment_end(&chars, i, rules).is_some()
            {
                break;
            }
            if rules.sqlite_syntax {
                match sqlite_parameter_end(&chars, i) {
                    // With a suffix it is a token of its own.
                    Some((_, Some(_))) => break,
                    // Without one its name stays in the word, taken in one
                    // step so that it is read once.
                    Some((name_end, None)) => {
                        token.extend(chars[i..name_end].iter().map(|&(_, ch)| ch));
                        i = name_end;
                        continue;
                    }
                    None => {}
                }
            }
            token.push(ch);
            i += 1;
        }
        if !token.is_empty() {
            tokens.push((token, start_byte));
        }
    }

    tokens
}

/// A trailing `LIMIT <offset>, <count>`, the form MySQL and SQLite also accept,
/// with any spacing around the comma. Returns the index of the `LIMIT` token,
/// the offset and the row count.
/// The row count written after `LIMIT`: `Some(None)` for no limit, `None`
/// when `word` is not a count. With `negative_limit_unbounded` (SQLite) a
/// negative count is no limit: `LIMIT -1 OFFSET <n>` is how SQLite skips
/// rows without capping them.
fn limit_count(word: &str, negative_limit_unbounded: bool) -> Option<Option<u64>> {
    if let Ok(count) = word.parse::<u64>() {
        return Some(Some(count));
    }
    match word.parse::<i64>() {
        Ok(count) if count < 0 && negative_limit_unbounded => Some(None),
        _ => None,
    }
}

fn trailing_comma_limit(
    tokens: &[(String, usize)],
    negative_limit_unbounded: bool,
) -> Option<(usize, u64, Option<u64>)> {
    let limit_index = tokens
        .iter()
        .rposition(|(token, _)| token.eq_ignore_ascii_case("LIMIT"))?;
    let tail = &tokens[limit_index + 1..];
    if tail.is_empty() || tail.len() > 3 {
        return None;
    }
    let joined: String = tail.iter().map(|(token, _)| token.as_str()).collect();
    let (offset, count) = joined.split_once(',')?;
    Some((
        limit_index,
        offset.parse().ok()?,
        limit_count(count, negative_limit_unbounded)?,
    ))
}

/// The row-limiting clauses at the end of a query.
struct TrailingRowLimit {
    /// Index of the token that starts the first clause.
    start: usize,
    /// Row count, or `None` for no clause or `LIMIT ALL`.
    limit: Option<u64>,
    /// Rows to skip, or `None` for no clause.
    offset: Option<u64>,
}

/// One row-limiting clause ending just before token `end`.
enum RowLimitClause {
    /// `LIMIT <n>`, `LIMIT ALL`, SQLite's `LIMIT -1`, or
    /// `FETCH { FIRST | NEXT } [<n>] { ROW | ROWS } ONLY`.
    Limit(Option<u64>),
    /// `OFFSET <n>` or `OFFSET <n> { ROW | ROWS }`.
    Offset(u64),
}

fn row_limit_clause_before(
    tokens: &[(String, usize)],
    end: usize,
    negative_limit_unbounded: bool,
) -> Option<(usize, RowLimitClause)> {
    let word = |index: usize| tokens[index].0.as_str();
    let is = |index: usize, keyword: &str| word(index).eq_ignore_ascii_case(keyword);
    let is_row = |index: usize| is(index, "ROW") || is(index, "ROWS");
    let number = |index: usize| word(index).parse::<u64>().ok();

    // LIMIT <n> | LIMIT ALL | LIMIT -1
    if end >= 2 && is(end - 2, "LIMIT") {
        if is(end - 1, "ALL") {
            return Some((end - 2, RowLimitClause::Limit(None)));
        }
        if let Some(count) = limit_count(word(end - 1), negative_limit_unbounded) {
            return Some((end - 2, RowLimitClause::Limit(count)));
        }
    }
    // OFFSET <n> [ROW | ROWS]
    let offset_end = if end >= 1 && is_row(end - 1) {
        end - 1
    } else {
        end
    };
    if offset_end >= 2 && is(offset_end - 2, "OFFSET") {
        if let Some(offset) = number(offset_end - 1) {
            return Some((offset_end - 2, RowLimitClause::Offset(offset)));
        }
    }
    // FETCH { FIRST | NEXT } [<n>] { ROW | ROWS } ONLY
    if end >= 4 && is(end - 1, "ONLY") && is_row(end - 2) {
        let (count, first_index) = match number(end - 3) {
            Some(count) => (count, end - 4),
            None => (1, end - 3),
        };
        if first_index >= 1
            && (is(first_index, "FIRST") || is(first_index, "NEXT"))
            && is(first_index - 1, "FETCH")
        {
            return Some((first_index - 1, RowLimitClause::Limit(Some(count))));
        }
    }
    None
}

/// Finds the row-limiting clauses that end the query: `LIMIT <offset>, <count>`,
/// or a limit and an offset clause in either order, as PostgreSQL accepts them
/// (`LIMIT 5 OFFSET 10`, `OFFSET 10 LIMIT 5`, `LIMIT ALL`,
/// `OFFSET 10 ROWS FETCH FIRST 5 ROWS ONLY`).
fn trailing_row_limit(tokens: &[(String, usize)], rules: ScanRules) -> Option<TrailingRowLimit> {
    let negative_limit_unbounded = rules.negative_limit_unbounded;
    if let Some((start, offset, count)) = trailing_comma_limit(tokens, negative_limit_unbounded) {
        return Some(TrailingRowLimit {
            start,
            limit: count,
            offset: Some(offset),
        });
    }
    let mut start = tokens.len();
    let mut limit = None;
    let mut offset = None;
    let mut found_limit = false;
    while let Some((clause_start, clause)) =
        row_limit_clause_before(tokens, start, negative_limit_unbounded)
    {
        match clause {
            RowLimitClause::Limit(count) if !found_limit => {
                found_limit = true;
                limit = count;
            }
            RowLimitClause::Offset(rows) if offset.is_none() => offset = Some(rows),
            _ => break,
        }
        start = clause_start;
    }
    (start < tokens.len()).then_some(TrailingRowLimit {
        start,
        limit,
        offset,
    })
}

/// Remove trailing LIMIT and OFFSET clauses from a SQL query.
///
/// Returns a substring of the original input so leading comments and
/// internal whitespace are preserved verbatim. Rebuilding via
/// `tokens.join(" ")` would collapse newlines, fatal for queries that
/// begin with `--` headers — the appended pagination clause would land
/// on the same line as the `--` and be parsed as part of the comment.
pub fn strip_limit_offset(query: &str) -> String {
    strip_limit_offset_with(query, DEFAULT_SCAN_RULES)
}

fn strip_limit_offset_with(query: &str, rules: ScanRules) -> String {
    let trimmed = query.trim_end();
    let tokens = tokenize_sql_with_pos(trimmed, rules);
    match trailing_row_limit(&tokens, rules) {
        Some(row_limit) => trimmed[..tokens[row_limit.start].1].trim_end().to_string(),
        None => trimmed.to_string(),
    }
}

/// Extract the row count from the trailing LIMIT (or FETCH FIRST) clause, if
/// present.
///
/// Uses a token-aware scan so that `LIMIT` as a substring of a table name
/// (e.g. `tapp_appointment_message_event_limit`) is never misidentified.
pub fn extract_user_limit(query: &str) -> Option<u32> {
    trailing_row_limit_of(query, DEFAULT_SCAN_RULES)?
        .limit?
        .try_into()
        .ok()
}

/// Extract the numeric value from a trailing OFFSET clause, if present.
///
/// Mirrors [`extract_user_limit`] and recognises the same clauses that
/// [`strip_limit_offset`] removes. Uses a token-aware scan so `OFFSET` inside
/// an identifier or string literal is never misidentified.
pub fn extract_user_offset(query: &str) -> Option<u32> {
    trailing_row_limit_of(query, DEFAULT_SCAN_RULES)?
        .offset?
        .try_into()
        .ok()
}

fn trailing_row_limit_of(query: &str, rules: ScanRules) -> Option<TrailingRowLimit> {
    trailing_row_limit(&tokenize_sql_with_pos(query.trim(), rules), rules)
}

/// Whether the query ends in a `LIMIT` the scanner cannot read: one whose
/// count or offset is an expression (`LIMIT 2+3`, `LIMIT 5 OFFSET 1+1`), as
/// SQLite accepts. [`build_paginated_query_for`] leaves such a clause in
/// place and appends its own after it, and two LIMITs are a syntax error, so
/// a driver that can take the page while reading rows runs the query as
/// written instead.
///
/// The clauses are read from the end, so the test is a `LIMIT` keyword left
/// once the readable ones are taken off: `LIMIT 2*3 OFFSET 4` loses its
/// `OFFSET 4` and keeps the `LIMIT`.
///
/// Right for SQLite only. Under PostgreSQL's or MySQL's rules it also answers
/// true for clauses [`build_paginated_query_for`] pages correctly, such as
/// `LIMIT 5 FOR UPDATE`.
pub fn has_unread_row_limit(query: &str, rules: ScanRules) -> bool {
    let statement = trim_trailing_statement_terminator(query, rules);
    let base = strip_limit_offset_with(statement, rules);
    let tokens = tokenize_sql_with_pos(&base, rules);
    // SQLite ends the keyword at the first character that cannot be part of
    // a name, so a sign, a dot or a bind parameter can be written against it:
    // `LIMIT-1`, `LIMIT.5*2`, `LIMIT?1`. `$` and digits continue a name.
    let is_name_char =
        |ch: char| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$' || !ch.is_ascii();
    tokens.iter().any(|(token, _)| {
        let word_end = token
            .find(|ch: char| !is_name_char(ch))
            .unwrap_or(token.len());
        token[..word_end].eq_ignore_ascii_case("LIMIT")
    })
}

/// The byte offset where the row-locking clauses that end a query start:
/// `FOR { UPDATE | NO KEY UPDATE | SHARE | KEY SHARE } [OF <table>, ...]
/// [NOWAIT | SKIP LOCKED]`, possibly repeated, or MySQL's
/// `LOCK IN SHARE MODE`. MySQL accepts LIMIT only before them, and
/// PostgreSQL rejects a second LIMIT after them.
fn trailing_locking_clause_start(query: &str, rules: ScanRules) -> Option<usize> {
    let tokens = tokenize_sql_with_pos(query, rules);
    let is = |index: usize, keyword: &str| {
        tokens
            .get(index)
            .is_some_and(|(token, _)| token.eq_ignore_ascii_case(keyword))
    };
    // The index just past the locking clause starting at token `i`.
    let clause_end = |mut i: usize| -> Option<usize> {
        if is(i, "LOCK") && is(i + 1, "IN") && is(i + 2, "SHARE") && is(i + 3, "MODE") {
            return Some(i + 4);
        }
        if !is(i, "FOR") {
            return None;
        }
        i += 1;
        if is(i, "UPDATE") || is(i, "SHARE") {
            i += 1;
        } else if is(i, "NO") && is(i + 1, "KEY") && is(i + 2, "UPDATE") {
            i += 3;
        } else if is(i, "KEY") && is(i + 1, "SHARE") {
            i += 2;
        } else {
            return None;
        }
        if is(i, "OF") {
            let tables = i + 1;
            i = tables;
            // The table list ends at the next keyword. PostgreSQL also accepts
            // LIMIT/OFFSET/FETCH after the locking clause, so those end it too.
            while i < tokens.len()
                && !["NOWAIT", "SKIP", "FOR", "LIMIT", "OFFSET", "FETCH"]
                    .iter()
                    .any(|keyword| is(i, keyword))
            {
                i += 1;
            }
            if i == tables {
                return None;
            }
        }
        if is(i, "NOWAIT") {
            i += 1;
        } else if is(i, "SKIP") && is(i + 1, "LOCKED") {
            i += 2;
        }
        Some(i)
    };
    (0..tokens.len()).find_map(|start| {
        let mut i = clause_end(start)?;
        while i < tokens.len() {
            i = clause_end(i)?;
        }
        Some(tokens[start].1)
    })
}

/// Build a paginated query by stripping any user-supplied LIMIT/OFFSET and
/// appending pagination clauses directly. ORDER BY is left in place so that
/// table-qualified column references (e.g. `o.created_at`) remain valid —
/// wrapping the original query in a subquery would move those references out
/// of scope and cause "unknown column" errors.
///
/// When the user wrote an explicit LIMIT, it is honoured as a cap on the total
/// number of rows returned across all pages. A user-supplied OFFSET is honoured
/// too: it is added to the per-page offset so that pagination walks the result
/// set the user actually asked for (the rows after their OFFSET). Discarding it
/// silently collapsed `LIMIT 1 OFFSET 1` to `LIMIT 1 OFFSET 0` on page 1.
pub fn build_paginated_query(query: &str, page_size: u32, page: u32) -> String {
    build_paginated_query_for(query, page_size, page, DEFAULT_SCAN_RULES)
}

/// [`build_paginated_query`] with the driver's comment and string rules.
pub fn build_paginated_query_for(
    query: &str,
    page_size: u32,
    page: u32,
    rules: ScanRules,
) -> String {
    let page_offset = calculate_offset(page, page_size);
    let normalized = trim_trailing_statement_terminator(query, rules);
    let clause_source = match trailing_comment_start(normalized, rules) {
        Some(comment_start) => normalized[..comment_start].trim_end(),
        None => normalized,
    };
    // Row-locking clauses stay at the end, after the pagination clause.
    let locking_start = trailing_locking_clause_start(clause_source, rules);
    let (clause_source, locking) = match locking_start {
        Some(start) => (
            clause_source[..start].trim_end(),
            Some(&clause_source[start..]),
        ),
        None => (clause_source, None),
    };
    let row_limit = trailing_row_limit_of(clause_source, rules);
    let user_limit: Option<u32> = row_limit
        .as_ref()
        .and_then(|r| r.limit)
        .and_then(|l| l.try_into().ok());
    // Kept as `u64`: an offset above `u32::MAX` used to fall back to 0, so
    // `LIMIT -1 OFFSET 4294967296` showed the first rows instead of none.
    let user_offset: u64 = row_limit.as_ref().and_then(|r| r.offset).unwrap_or(0);
    // Cut at the clauses even when they set nothing (`LIMIT ALL`, `OFFSET 0`).
    let has_row_limit = row_limit.is_some();
    let base_source = if has_row_limit || locking.is_some() {
        clause_source
    } else {
        normalized
    };
    let base = strip_limit_offset_with(base_source, rules);

    let fetch_count = match user_limit {
        Some(ul) => {
            let remaining = ul.saturating_sub(page_offset);
            // +1 for has_more detection, but capped by user's LIMIT
            remaining.min(page_size + 1)
        }
        None => page_size + 1,
    };

    let offset = user_offset.saturating_add(u64::from(page_offset));
    let max_sqlite_offset = i64::MAX as u64;
    let (fetch_count, offset) = if rules.negative_limit_unbounded
        && user_offset <= max_sqlite_offset
        && offset > max_sqlite_offset
    {
        // The next page is beyond SQLite's largest valid OFFSET.
        (0, max_sqlite_offset)
    } else {
        (fetch_count, offset)
    };

    let separator = if trailing_comment_start(&base, rules).is_some() {
        "\n"
    } else {
        " "
    };

    let paginated = format!(
        "{}{}LIMIT {} OFFSET {}",
        base, separator, fetch_count, offset
    );
    match locking {
        Some(locking) => format!("{paginated} {locking}"),
        None => paginated,
    }
}

/// `SELECT COUNT(*)` over `query`. The `)` goes on its own line so a trailing
/// `--` or `#` comment cannot hide it.
pub fn build_count_query(query: &str) -> String {
    let body = query.trim().trim_end_matches(';');
    format!("SELECT COUNT(*) FROM ({body}\n) as count_wrapper")
}

fn trim_trailing_statement_terminator(query: &str, rules: ScanRules) -> &str {
    let original_end = query.trim_end().len();
    let mut end = query.len();

    loop {
        let trimmed = query[..end].trim_end();
        end = trimmed.len();

        if let Some(comment_start) = trailing_comment_start(trimmed, rules) {
            end = comment_start;
            continue;
        }

        break;
    }

    let without_trailing_space = query[..end].trim_end();
    match without_trailing_space.strip_suffix(';') {
        Some(without_semicolon) => without_semicolon.trim_end_matches([' ', '\t', '\r']),
        None => &query[..original_end],
    }
}

fn trailing_comment_start(sql: &str, rules: ScanRules) -> Option<usize> {
    scan_trailing_comment(sql, rules).0
}

/// Whether the query ends inside a `/*` comment that is never closed. SQLite
/// reads such a comment up to the end of the statement, so a page clause
/// appended by [`build_paginated_query_for`] would be part of the comment
/// and never read: every page would be the first one. A driver that can take
/// the page while reading rows runs the query as written instead.
///
/// For SQLite only. MySQL and PostgreSQL reject the statement, and that
/// error must reach the user.
pub fn ends_in_unclosed_block_comment(query: &str, rules: ScanRules) -> bool {
    scan_trailing_comment(query, rules).1
}

/// Where the comments that end `sql` start, and whether `sql` ends inside a
/// block comment that is never closed.
fn scan_trailing_comment(sql: &str, rules: ScanRules) -> (Option<usize>, bool) {
    #[derive(Clone, Copy)]
    enum State {
        Normal,
        SingleQuote,
        DoubleQuote,
        Backtick,
        LineComment,
        HashComment,
        BlockComment,
    }

    let chars: Vec<(usize, char)> = sql.char_indices().collect();
    let mut state = State::Normal;
    let mut candidate = None;
    let mut escapes = rules.backslash_escapes;
    let mut escape_string_end = None;
    let mut i = 0;

    while i < chars.len() {
        let (byte, ch) = chars[i];
        match state {
            State::Normal => {
                if ch.is_whitespace() {
                    i += 1;
                    continue;
                }

                if ch == '-'
                    && i + 1 < chars.len()
                    && chars[i + 1].1 == '-'
                    && (!rules.line_comment_requires_space
                        || i + 2 >= chars.len()
                        || chars[i + 2].1.is_whitespace())
                {
                    candidate.get_or_insert(byte);
                    state = State::LineComment;
                    i += 2;
                    continue;
                }

                if rules.hash_comments && ch == '#' {
                    candidate.get_or_insert(byte);
                    state = State::HashComment;
                    i += 1;
                    continue;
                }

                if ch == '/' && i + 1 < chars.len() && chars[i + 1].1 == '*' {
                    candidate.get_or_insert(byte);
                    state = State::BlockComment;
                    i += 2;
                    continue;
                }

                candidate = None;
                // A quote or a comment marker inside `[...]` is part of the
                // name, and inside `$name(...)` part of the parameter.
                if rules.sqlite_syntax {
                    let end = match ch {
                        '[' => Some(sqlite_bracket_end(&chars, i)),
                        _ => sqlite_parameter_end(&chars, i)
                            .map(|(name_end, suffix_end)| suffix_end.unwrap_or(name_end)),
                    };
                    if let Some(end) = end {
                        i = end;
                        continue;
                    }
                }
                escapes = string_escapes(&chars, i, rules, escape_string_end);
                state = match ch {
                    '\'' => State::SingleQuote,
                    '"' => State::DoubleQuote,
                    '`' => State::Backtick,
                    _ => State::Normal,
                };
                i += 1;
            }
            State::SingleQuote | State::DoubleQuote | State::Backtick => {
                let quote = match state {
                    State::SingleQuote => '\'',
                    State::DoubleQuote => '"',
                    State::Backtick => '`',
                    _ => unreachable!(),
                };
                if !matches!(state, State::Backtick) && escapes && ch == '\\' && i + 1 < chars.len()
                {
                    i += 2;
                } else if ch == quote {
                    if i + 1 < chars.len() && chars[i + 1].1 == quote {
                        i += 2;
                    } else {
                        if matches!(state, State::SingleQuote) && escapes {
                            escape_string_end = Some(i + 1);
                        }
                        state = State::Normal;
                        i += 1;
                    }
                } else {
                    i += 1;
                }
            }
            State::LineComment | State::HashComment => {
                if ch == '\n' {
                    state = State::Normal;
                }
                i += 1;
            }
            State::BlockComment => {
                if ch == '*' && i + 1 < chars.len() && chars[i + 1].1 == '/' {
                    state = State::Normal;
                    i += 2;
                } else {
                    i += 1;
                }
            }
        }
    }

    match state {
        State::Normal | State::LineComment | State::HashComment => (candidate, false),
        State::BlockComment => (None, true),
        State::SingleQuote | State::DoubleQuote | State::Backtick => (None, false),
    }
}

/// What a statement does to the surrounding transaction.
///
/// Drivers use this to decide whether the physical connection a batch ran
/// on must be held for the next batch (an explicit transaction is still
/// open) or may go back to the pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransactionEffect {
    /// Opens an explicit transaction (`BEGIN`, `START TRANSACTION`).
    Opens,
    /// Closes the current transaction (`COMMIT`, `ROLLBACK`, `END`).
    ///
    /// `ROLLBACK TO SAVEPOINT` does NOT close the transaction and is
    /// classified as [`TransactionEffect::None`].
    Closes,
    /// Ends the current transaction and opens a new one (`COMMIT AND CHAIN`).
    Chains,
    /// Leaves the transaction state as it was.
    None,
}

impl TransactionEffect {
    /// Whether a transaction is open after a statement with this effect ran.
    pub fn in_transaction_after(self, succeeded: bool, before: bool) -> bool {
        match (self, succeeded) {
            (TransactionEffect::Opens | TransactionEffect::Chains, true) => true,
            // PostgreSQL ends the transaction even when COMMIT itself fails, e.g. on a deferred constraint.
            (TransactionEffect::Closes, _) | (TransactionEffect::Chains, false) => false,
            _ => before,
        }
    }
}

/// Classify a statement's effect on the transaction state.
///
/// Only the leading keywords are inspected, on the statement the driver is
/// about to run, so a `BEGIN` inside a string literal or a later clause
/// cannot be mistaken for transaction control. PL/pgSQL `BEGIN ... END`
/// blocks are not a concern here: they arrive as part of a `DO` or
/// `CREATE FUNCTION` statement, whose leading keyword is not `BEGIN`.
pub fn transaction_effect(query: &str) -> TransactionEffect {
    // Six cover the longest form, `ROLLBACK TRANSACTION AND NO CHAIN`.
    let mut words = leading_keywords(query, 6).into_iter();
    let Some(first) = words.next() else {
        return TransactionEffect::None;
    };
    let mut rest: Vec<String> = words.collect();
    // `WORK` / `TRANSACTION` after a transaction-control verb is optional noise.
    if matches!(first.as_str(), "COMMIT" | "END" | "ROLLBACK" | "ABORT")
        && matches!(
            rest.first().map(String::as_str),
            Some("WORK" | "TRANSACTION")
        )
    {
        rest.remove(0);
    }
    let second = rest.first().map(String::as_str);
    let chains = rest.windows(2).any(|p| p[0] == "AND" && p[1] == "CHAIN");

    match first.as_str() {
        // `BEGIN` alone, `BEGIN TRANSACTION`, `BEGIN ISOLATION LEVEL …`.
        "BEGIN" => TransactionEffect::Opens,
        "START" if second == Some("TRANSACTION") => TransactionEffect::Opens,
        // Two-phase commit acts on a prepared transaction, not this session's.
        "COMMIT" | "ROLLBACK" if second == Some("PREPARED") => TransactionEffect::None,
        // `ROLLBACK [WORK] TO [SAVEPOINT] x` unwinds to a savepoint and leaves the transaction open.
        "ROLLBACK" if second == Some("TO") => TransactionEffect::None,
        "COMMIT" | "END" | "ROLLBACK" | "ABORT" if chains => TransactionEffect::Chains,
        "COMMIT" | "END" | "ROLLBACK" | "ABORT" => TransactionEffect::Closes,
        // `PREPARE TRANSACTION` dissociates the transaction from the session.
        "PREPARE" if second == Some("TRANSACTION") => TransactionEffect::Closes,
        _ => TransactionEffect::None,
    }
}

/// The first `n` keywords of `query`, uppercased. Every `--` and (nested)
/// `/* */` comment is skipped, wherever it appears, and reading stops at a
/// string literal, dollar quote or `;`, so no data is read as a keyword.
fn leading_keywords(query: &str, n: usize) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut chars = query.chars().peekable();
    let mut comment_depth = 0usize;
    while let Some(c) = chars.next() {
        if comment_depth > 0 {
            if c == '*' && chars.peek() == Some(&'/') {
                chars.next();
                comment_depth -= 1;
            } else if c == '/' && chars.peek() == Some(&'*') {
                chars.next();
                comment_depth += 1;
            }
            continue;
        }
        if c.is_ascii_alphanumeric() || c == '_' {
            word.push(c.to_ascii_uppercase());
            continue;
        }
        if !word.is_empty() {
            words.push(std::mem::take(&mut word));
            if words.len() == n {
                return words;
            }
        }
        match (c, chars.peek()) {
            ('-', Some('-')) => {
                for c in chars.by_ref() {
                    if c == '\n' {
                        break;
                    }
                }
            }
            ('/', Some('*')) => {
                chars.next();
                comment_depth = 1;
            }
            ('\'' | '"' | '$' | ';', _) => return words,
            _ => {}
        }
    }
    if !word.is_empty() && words.len() < n {
        words.push(word);
    }
    words
}

/// Calculates `(server_time_ms, fetch_time_ms)` from the total elapsed time and
/// the optional elapsed time until the first row was received.
///
/// If no rows were received (`first_row_elapsed_ms` is `None`), server execution
/// time equals the total elapsed time, and fetch time is 0.0.
pub fn calculate_query_timing(
    total_elapsed_ms: f64,
    first_row_elapsed_ms: Option<f64>,
) -> (Option<f64>, Option<f64>) {
    match first_row_elapsed_ms {
        Some(s_ms) => (Some(s_ms), Some((total_elapsed_ms - s_ms).max(0.0))),
        None => (Some(total_elapsed_ms), Some(0.0)),
    }
}

/// Computes query timing given a `start_instant` and the optional
/// first-row arrival time.
pub fn calculate_query_timing_from_start(
    start_instant: std::time::Instant,
    first_row_elapsed_ms: Option<f64>,
) -> (Option<f64>, Option<f64>) {
    let total_elapsed_ms = start_instant.elapsed().as_secs_f64() * 1000.0;
    calculate_query_timing(total_elapsed_ms, first_row_elapsed_ms)
}
