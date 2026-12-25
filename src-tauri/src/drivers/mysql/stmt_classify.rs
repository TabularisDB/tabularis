use once_cell::sync::Lazy;

use crate::drivers::driver_trait::SqlDialect;
use crate::drivers::sql_syntax::SqlSyntax;

/// Whether the MySQL driver's resolved syntax reads `#` as a line comment
/// (it does), so a leading `# note` line is skipped like `-- note`.
pub(super) static HASH_COMMENTS: Lazy<bool> =
    Lazy::new(|| SqlSyntax::preset(Some(SqlDialect::Mysql)).hash_comments);

/// Whether `query` is provably one statement: with the terminators at its end
/// set aside, it holds no `;` at all.
///
/// The prepared-statement protocol refuses a text of several statements,
/// while the text protocol runs every one of them. `;` is the only thing that
/// separates statements on the wire, so a text without one cannot carry a
/// second statement, whatever its quoting, its comments or the server's
/// `sql_mode`. A `;` inside a string or a comment fails the test as well:
/// that statement keeps the prepared protocol, at the price of a round trip.
pub(super) fn is_single_statement(query: &str) -> bool {
    !query
        .trim_end_matches(|c: char| c == ';' || c.is_whitespace())
        .contains(';')
}

/// For `CREATE [OR REPLACE] DEFINER = …` and `ALTER DEFINER = …`
/// statements the object-type keyword
/// (`PROCEDURE`/`FUNCTION`/`VIEW`/`TRIGGER`/`EVENT`/`TABLE`) follows the
/// definer clause. Returns the slice starting at that keyword, or `None` if the definer clause cannot be skipped.
///
/// The definer value is NOT always a single token: MySQL accepts spaced
/// quoted forms such as `'root' @ 'localhost'`, backtick-quoted
/// identifiers like `` `root`@`localhost` ``, bare `user@host`, and
/// `CURRENT_USER` / `CURRENT_USER()`. Splitting on the first whitespace
/// would stop inside a spaced definer and mistake the host part for the
/// object keyword, so we scan the remainder character by character —
/// tracking single-quote, double-quote, backtick and paren state — and
/// stop at the first top-level object-type keyword that appears outside
/// any quoting and outside parentheses. A keyword is only accepted when
/// followed by whitespace or end-of-string, so a username like
/// `procedure@localhost` is not mistaken for the `PROCEDURE` keyword.
pub(super) fn after_definer_clause(head: &str) -> Option<&str> {
    // `head` is already uppercased and known to start with
    // `CREATE [OR REPLACE] DEFINER` or `ALTER DEFINER`, so a plain `find`
    // is sufficient here — there is no risk of matching `DEFINER` inside
    // a quoted body before the clause itself.
    let definer_idx = head.find("DEFINER")?;
    let after_eq = head[definer_idx + "DEFINER".len()..]
        .trim_start()
        .strip_prefix('=')?
        .trim_start();
    find_first_top_level_object_keyword(after_eq)
}

/// Scans `s` character by character, tracking single-quote, double-quote,
/// backtick and paren depth, and returns the slice starting at the first
/// top-level object-type keyword (`PROCEDURE`, `FUNCTION`, `VIEW`,
/// `TRIGGER`, `EVENT`, `TABLE`) that is followed by whitespace or
/// end-of-string. Returns `None` when no such keyword appears at the top
/// level before the string ends. This keeps the scan focused on the
/// statement head and avoids re-introducing the full-statement
/// `contains` overmatching that would fire on `PROCEDURE`/`FUNCTION`
/// words appearing inside a VIEW's `SELECT` body.
pub(super) fn find_first_top_level_object_keyword(s: &str) -> Option<&str> {
    const KEYWORDS: &[&str] = &["PROCEDURE", "FUNCTION", "VIEW", "TRIGGER", "EVENT", "TABLE"];
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut paren: u32 = 0;
    let mut word_start: Option<usize> = None;

    while i < bytes.len() {
        let c = bytes[i];

        if in_single {
            if c == b'\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            if c == b'"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_backtick {
            if c == b'`' {
                in_backtick = false;
            }
            i += 1;
            continue;
        }

        if paren > 0 {
            match c {
                b'\'' => in_single = true,
                b'"' => in_double = true,
                b'`' => in_backtick = true,
                b'(' => paren += 1,
                b')' => paren -= 1,
                _ => {}
            }
            i += 1;
            continue;
        }

        match c {
            b'\'' => {
                in_single = true;
                i += 1;
                continue;
            }
            b'"' => {
                in_double = true;
                i += 1;
                continue;
            }
            b'`' => {
                in_backtick = true;
                i += 1;
                continue;
            }
            b'(' => {
                paren += 1;
                i += 1;
                continue;
            }
            b')' => {
                i += 1;
                continue;
            }
            _ => {}
        }

        if c.is_ascii_alphanumeric() || c == b'_' {
            if word_start.is_none() {
                word_start = Some(i);
            }
            i += 1;
            continue;
        }

        if let Some(start) = word_start.take() {
            let word = &s[start..i];
            if KEYWORDS.contains(&word) && is_keyword_boundary(bytes, i) {
                return Some(&s[start..]);
            }
        }
        i += 1;
    }

    if let Some(start) = word_start.take() {
        let word = &s[start..];
        if KEYWORDS.contains(&word) {
            return Some(&s[start..]);
        }
    }
    None
}

/// Returns `true` when the byte at `idx` is a valid terminator for an
/// object-type keyword (whitespace or end-of-string). This prevents
/// matching a username like `procedure@localhost` as the `PROCEDURE`
/// keyword, since `@` is not a keyword boundary.
fn is_keyword_boundary(bytes: &[u8], idx: usize) -> bool {
    idx >= bytes.len() || bytes[idx].is_ascii_whitespace()
}

/// Returns `true` when the object-type keyword of a
/// `CREATE [OR REPLACE] DEFINER = …` or `ALTER DEFINER = …` statement — the
/// first top-level object keyword after the definer clause — names a stored
/// program: `PROCEDURE`, `FUNCTION`, `TRIGGER` or `EVENT`. This is tighter
/// than `contains` over the full statement, which would overmatch when a
/// VIEW's `SELECT` body mentions one of those words, and it tolerates
/// spaced definer forms such as `'root' @ 'localhost'`.
pub(super) fn definer_stmt_is_stored_program(head: &str) -> bool {
    matches!(
        after_definer_clause(head).and_then(|rest| rest.split_whitespace().next()),
        Some("PROCEDURE" | "FUNCTION" | "TRIGGER" | "EVENT")
    )
}

/// Returns `true` when the leading whitespace-delimited tokens of `head`
/// match `keywords` in order. A token matches a keyword when it is exactly
/// the keyword, or begins with the keyword immediately followed by a
/// non-identifier character (e.g. `=` or `(`). This is whitespace-normalized
/// (so `CREATE  DEFINER` and `CREATE OR  REPLACE` route correctly) while
/// still accepting the common `DEFINER=\`root\`@\`localhost\`` form where
/// `=` is glued to `DEFINER` with no surrounding whitespace — a plain
/// `split_whitespace().eq(...)` would treat `DEFINER=…` as one token and
/// miss it. `DEFINERX` is rejected because `X` is an identifier character.
fn starts_with_keywords(head: &str, keywords: &[&str]) -> bool {
    let mut tokens = head.split_whitespace();
    for kw in keywords {
        let Some(tok) = tokens.next() else {
            return false;
        };
        if !token_matches(tok, kw) {
            return false;
        }
    }
    true
}

fn token_matches(tok: &str, kw: &str) -> bool {
    if tok == kw {
        return true;
    }
    match tok.strip_prefix(kw) {
        None => false,
        Some(rest) => rest
            .chars()
            .next()
            .map_or(true, |c| !(c.is_ascii_alphanumeric() || c == '_')),
    }
}

/// Whether running `query` may change the connection's current database.
///
/// A `USE` can also sit behind another statement of the same text, or in an
/// executable comment (`/*!50001 USE b */`). Telling it from a word in a
/// string would depend on the server's `sql_mode`, so in such a text any `USE`
/// counts. A wrong guess only costs a new connection.
pub(super) fn may_switch_database(query: &str) -> bool {
    let head = crate::drivers::common::strip_leading_sql_comments_for(query, *HASH_COMMENTS)
        .to_uppercase();
    if starts_with_keywords(&head, &["USE"]) {
        return true;
    }
    let hides_statements =
        !is_single_statement(query) || query.contains("/*!") || query.contains("/*M!");
    hides_statements
        && query
            .split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
            // The version of an executable comment may touch the keyword.
            .map(|word| word.trim_start_matches(|c: char| c.is_ascii_digit()))
            .any(|word| word.eq_ignore_ascii_case("USE"))
}

/// Whether `query` has to bypass the prepared-statement protocol, which
/// rejects it with server error 1295: transaction control, table locks, and
/// the DDL of stored programs (procedures, functions, triggers and events).
/// A `BEGIN … END` body holds inner `;`, so [`is_single_statement`] alone
/// would leave such DDL on the prepared protocol.
pub(super) fn is_text_protocol_stmt(query: &str) -> bool {
    let head = crate::drivers::common::strip_leading_sql_comments_for(query, *HASH_COMMENTS)
        .to_uppercase();
    // MariaDB allows `CREATE OR REPLACE [DEFINER = …]` for stored programs,
    // which is likewise rejected by the prepared-statement protocol. MySQL
    // does NOT support `OR REPLACE` for them, but the same text-protocol
    // routing applies whenever such a statement is submitted against a
    // MariaDB backend. `ALTER DEFINER = … EVENT` is valid on both.
    let is_definer_stored_program = (starts_with_keywords(&head, &["CREATE", "DEFINER"])
        || starts_with_keywords(&head, &["CREATE", "OR", "REPLACE", "DEFINER"])
        || starts_with_keywords(&head, &["ALTER", "DEFINER"]))
        && definer_stmt_is_stored_program(&head);

    head.starts_with("BEGIN")
        || head.starts_with("START TRANSACTION")
        || head.starts_with("COMMIT")
        || head.starts_with("ROLLBACK")
        || head.starts_with("SAVEPOINT")
        || head.starts_with("RELEASE SAVEPOINT")
        || head.starts_with("LOCK TABLES")
        || head.starts_with("UNLOCK TABLES")
        || head.starts_with("DROP PROCEDURE")
        || head.starts_with("CREATE PROCEDURE")
        || head.starts_with("ALTER PROCEDURE")
        || head.starts_with("DROP FUNCTION")
        || head.starts_with("CREATE FUNCTION")
        || head.starts_with("ALTER FUNCTION")
        // Token-based (whitespace-normalized) so repeated whitespace such
        // as `CREATE OR  REPLACE PROCEDURE` still routes correctly — the
        // fragile `starts_with` form would miss the double space.
        || starts_with_keywords(&head, &["CREATE", "OR", "REPLACE", "PROCEDURE"])
        || starts_with_keywords(&head, &["CREATE", "OR", "REPLACE", "FUNCTION"])
        || starts_with_keywords(&head, &["CREATE", "TRIGGER"])
        || starts_with_keywords(&head, &["CREATE", "OR", "REPLACE", "TRIGGER"])
        || starts_with_keywords(&head, &["DROP", "TRIGGER"])
        || starts_with_keywords(&head, &["CREATE", "EVENT"])
        || starts_with_keywords(&head, &["CREATE", "OR", "REPLACE", "EVENT"])
        || starts_with_keywords(&head, &["ALTER", "EVENT"])
        || starts_with_keywords(&head, &["DROP", "EVENT"])
        || is_definer_stored_program
}

fn skip_ws_and_mysql_comments(s: &str) -> &str {
    let mut rest = s;
    loop {
        rest = rest.trim_start();
        if let Some(after) = rest.strip_prefix("--") {
            let follows_space = after
                .chars()
                .next()
                .map_or(true, |c| c.is_whitespace() || c == '-');
            if follows_space {
                rest = match after.find('\n') {
                    Some(idx) => &after[idx + 1..],
                    None => "",
                };
                continue;
            }
        }
        if let Some(after) = rest.strip_prefix('#') {
            rest = match after.find('\n') {
                Some(idx) => &after[idx + 1..],
                None => "",
            };
            continue;
        }
        if let Some(after) = rest.strip_prefix("/*") {
            if let Some(end) = after.find("*/") {
                rest = &after[end + 2..];
                continue;
            }
            return "";
        }
        return rest;
    }
}

fn parse_mysql_ident_token(s: &str) -> Option<(String, &str)> {
    let rest = skip_ws_and_mysql_comments(s);
    let first = rest.chars().next()?;
    if first == '`' || first == '"' {
        let quote = first;
        let mut out = String::new();
        let mut chars = rest[quote.len_utf8()..].char_indices();
        while let Some((idx, ch)) = chars.next() {
            if ch == quote {
                let next_pos = quote.len_utf8() + idx + ch.len_utf8();
                if rest[next_pos..].starts_with(quote) {
                    out.push(quote);
                    let _ = chars.next();
                } else {
                    return Some((out, &rest[next_pos..]));
                }
            } else {
                out.push(ch);
            }
        }
        return None;
    }
    let end = rest
        .char_indices()
        .find(|&(_, c)| !(c.is_alphanumeric() || c == '_' || c == '$'))
        .map_or(rest.len(), |(idx, _)| idx);
    if end == 0 {
        None
    } else {
        Some((rest[..end].to_string(), &rest[end..]))
    }
}

fn strip_keyword_ci<'a>(s: &'a str, kw: &str) -> Option<&'a str> {
    let rest = skip_ws_and_mysql_comments(s);
    if rest.len() < kw.len() || !rest.is_char_boundary(kw.len()) {
        return None;
    }
    let (head, tail) = rest.split_at(kw.len());
    if !head.eq_ignore_ascii_case(kw) {
        return None;
    }
    if tail
        .chars()
        .next()
        .is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '$')
    {
        return None;
    }
    Some(tail)
}

/// Extracts `(optional_schema, table)` from a single-table DML statement
/// (`INSERT`, `REPLACE`, `UPDATE`, `DELETE`) for storage-engine preflight.
pub(super) fn extract_transactional_target_table(sql: &str) -> Option<(Option<String>, String)> {
    let mut rest = if let Some(t) = strip_keyword_ci(sql, "INSERT") {
        let mut r = t;
        for kw in ["LOW_PRIORITY", "DELAYED", "HIGH_PRIORITY", "IGNORE", "INTO"] {
            if let Some(next) = strip_keyword_ci(r, kw) {
                r = next;
            }
        }
        r
    } else if let Some(t) = strip_keyword_ci(sql, "REPLACE") {
        let mut r = t;
        for kw in ["LOW_PRIORITY", "DELAYED", "INTO"] {
            if let Some(next) = strip_keyword_ci(r, kw) {
                r = next;
            }
        }
        r
    } else if let Some(t) = strip_keyword_ci(sql, "UPDATE") {
        let mut r = t;
        for kw in ["LOW_PRIORITY", "IGNORE"] {
            if let Some(next) = strip_keyword_ci(r, kw) {
                r = next;
            }
        }
        r
    } else {
        let mut r = strip_keyword_ci(sql, "DELETE")?;
        for kw in ["LOW_PRIORITY", "QUICK", "IGNORE"] {
            if let Some(next) = strip_keyword_ci(r, kw) {
                r = next;
            }
        }
        strip_keyword_ci(r, "FROM")?
    };

    let (first_ident, after_first) = parse_mysql_ident_token(rest)?;
    rest = skip_ws_and_mysql_comments(after_first);
    if let Some(after_dot) = rest.strip_prefix('.') {
        let (table_ident, _) = parse_mysql_ident_token(after_dot)?;
        Some((Some(first_ident), table_ident))
    } else {
        Some((None, first_ident))
    }
}

/// Statements that cause an implicit commit on MySQL/MariaDB (§15.3.3),
/// breaking transactional batch atomicity if executed mid-transaction.
const MYSQL_IMPLICIT_COMMIT_KEYWORDS: &[&str] = &[
    "ALTER",
    "ANALYZE",
    "CACHE",
    "CHECK",
    "CLONE",
    "FLUSH",
    "GRANT",
    "IMPORT",
    "INSTALL",
    "LOAD",
    "LOCK",
    "OPTIMIZE",
    "PURGE",
    "RENAME",
    "REPAIR",
    "RESET",
    "REVOKE",
    "TRUNCATE",
    "UNINSTALL",
    "UNLOCK",
    "XA",
];

fn is_mysql_implicit_commit_statement(sql: &str) -> Option<&'static str> {
    for &kw in MYSQL_IMPLICIT_COMMIT_KEYWORDS {
        if strip_keyword_ci(sql, kw).is_some() {
            return Some(kw);
        }
    }
    if let Some(after_create) = strip_keyword_ci(sql, "CREATE") {
        if strip_keyword_ci(after_create, "TEMPORARY").is_none() {
            return Some("CREATE");
        }
    }
    if let Some(after_drop) = strip_keyword_ci(sql, "DROP") {
        if strip_keyword_ci(after_drop, "TEMPORARY").is_none() {
            return Some("DROP");
        }
    }
    if let Some(after_set) = strip_keyword_ci(sql, "SET") {
        if strip_keyword_ci(after_set, "PASSWORD").is_some() {
            return Some("SET PASSWORD");
        }
    }
    None
}

/// Rejects MySQL statements that would cause an implicit commit mid-transaction.
pub(super) fn validate_transactional_mysql_statements(queries: &[String]) -> Result<(), String> {
    for query in queries {
        if let Some(stmt_kw) = is_mysql_implicit_commit_statement(query) {
            return Err(format!(
                "MySQL `{stmt_kw}` causes an implicit commit and cannot run inside a transactional batch"
            ));
        }
    }
    Ok(())
}
