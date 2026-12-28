//! Structured classification of driver failures that otherwise collapse into
//! one string. A missing database (MySQL 1049/1046, Postgres SQLSTATE 3D000,
//! SQLite unable-to-open) has to stay distinct from a typo and from a server
//! that cannot be reached.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbErrorClass {
    /// The named database, catalog, or SQLite file is gone.
    /// `database` is `None` when the server did not name it (MySQL 1046,
    /// SQLite's unable-to-open). Callers then use the database the operation
    /// was aimed at.
    DatabaseNotFound {
        database: Option<String>,
    },
    Other,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DriverFamily {
    Mysql,
    Postgres,
    Sqlite,
    Other,
}

/// `mysql` / `mariadb`, `postgres` / `postgresql`, and `sqlite`. Anything else
/// is not classified: another driver's text must not be read with these rules.
fn driver_family(driver: &str) -> DriverFamily {
    match driver.trim().to_ascii_lowercase().as_str() {
        "mysql" | "mariadb" => DriverFamily::Mysql,
        "postgres" | "postgresql" => DriverFamily::Postgres,
        "sqlite" => DriverFamily::Sqlite,
        _ => DriverFamily::Other,
    }
}

/// Classify the string a driver already produced, using only that driver's
/// error fields.
///
/// MySQL/MariaDB: errno `1049` or `1046` in the leading code field
/// (`1049 (42000): …`). Postgres: `database "…" does not exist`, or SQLSTATE
/// `3D000` as a labeled field. SQLite: result code 14 (`SQLITE_CANTOPEN`), or
/// a payload that is exactly `unable to open database file`. A table or
/// relation name that happens to contain that text is not a missing database.
pub fn classify_message(driver: &str, message: &str) -> DbErrorClass {
    match driver_family(driver) {
        DriverFamily::Mysql => classify_mysql(message),
        DriverFamily::Postgres => classify_postgres(message),
        DriverFamily::Sqlite => classify_sqlite(message),
        DriverFamily::Other => DbErrorClass::Other,
    }
}

fn classify_mysql(message: &str) -> DbErrorClass {
    match mysql_errno_field(message) {
        Some(1049) => {
            return DbErrorClass::DatabaseNotFound {
                database: unknown_database_name(message),
            };
        }
        Some(1046) => return DbErrorClass::DatabaseNotFound { database: None },
        // Another errno already identifies the failure. A phrase inside that
        // message, such as a duplicate key or a missing table, is not 1049/1046.
        Some(_) => return DbErrorClass::Other,
        None => {}
    }
    if contains_ignore_ascii_case(message, "unknown database") {
        return DbErrorClass::DatabaseNotFound {
            database: unknown_database_name(message),
        };
    }
    if contains_ignore_ascii_case(message, "no database selected") {
        DbErrorClass::DatabaseNotFound { database: None }
    } else {
        DbErrorClass::Other
    }
}

fn classify_postgres(message: &str) -> DbErrorClass {
    if let Some(database) = database_does_not_exist(message) {
        return DbErrorClass::DatabaseNotFound {
            database: Some(database),
        };
    }
    if postgres_invalid_catalog(message) {
        DbErrorClass::DatabaseNotFound { database: None }
    } else {
        DbErrorClass::Other
    }
}

fn classify_sqlite(message: &str) -> DbErrorClass {
    if sqlite_cantopen(message) {
        DbErrorClass::DatabaseNotFound { database: None }
    } else {
        DbErrorClass::Other
    }
}

/// The MySQL/MariaDB errno when it occupies the error-code field.
///
/// sqlx renders that field as `{errno} ({sqlstate}):` or, without a SQLSTATE,
/// `{errno}:` at the start of the database error. A number that only appears
/// inside the message is left alone.
fn mysql_errno_field(message: &str) -> Option<u16> {
    let bytes = message.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if !bytes[index].is_ascii_digit() || (index > 0 && bytes[index - 1].is_ascii_digit()) {
            index += 1;
            continue;
        }
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        let Ok(errno) = message[start..index].parse::<u16>() else {
            continue;
        };
        if mysql_errno_is_code_field(message, start, &message[index..]) {
            return Some(errno);
        }
    }
    None
}

fn mysql_errno_is_code_field(message: &str, start: usize, after: &str) -> bool {
    let after = after.trim_start();
    if let Some(rest) = after.strip_prefix('(') {
        let Some(end) = rest.find("):") else {
            return false;
        };
        let sqlstate = &rest[..end];
        return sqlstate.len() == 5 && sqlstate.chars().all(|c| c.is_ascii_alphanumeric());
    }
    if after.starts_with(':') {
        let before = message[..start].trim_end();
        return before.is_empty() || before.ends_with("error returned from database:");
    }
    false
}

/// Postgres SQLSTATE `3D000` (`invalid_catalog_name`), only when it is labeled
/// as a SQLSTATE outside an identifier. `invalid_catalog_name` or `3D000`
/// appearing only as a relation or table name is not that field.
fn postgres_invalid_catalog(message: &str) -> bool {
    labeled_sqlstate_3d000(message)
}

fn labeled_sqlstate_3d000(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    let mut in_single = false;
    let mut in_double = false;
    let mut prev_alphanumeric = false;
    let mut rest = lower.as_str();
    while !rest.is_empty() {
        let ch = rest.chars().next().unwrap();
        let len = ch.len_utf8();
        if !in_double && ch == '\'' {
            in_single = !in_single;
            prev_alphanumeric = false;
            rest = &rest[len..];
            continue;
        }
        if !in_single && ch == '"' {
            in_double = !in_double;
            prev_alphanumeric = false;
            rest = &rest[len..];
            continue;
        }
        if !in_single && !in_double && !prev_alphanumeric && rest.starts_with("sqlstate") {
            if after_sqlstate_is_3d000(&rest["sqlstate".len()..]) {
                return true;
            }
        }
        prev_alphanumeric = ch.is_ascii_alphanumeric();
        rest = &rest[len..];
    }
    false
}

fn after_sqlstate_is_3d000(after: &str) -> bool {
    let Some(first) = after.chars().next() else {
        return false;
    };
    if first != ' ' && first != ':' && first != '=' {
        return false;
    }
    let after = after.trim_start_matches([' ', ':', '=']);
    let Some(code) = after.strip_prefix("3d000") else {
        return false;
    };
    code.chars()
        .next()
        .is_none_or(|ch| !ch.is_ascii_alphanumeric())
}

/// SQLite `SQLITE_CANTOPEN` (primary code 14, including extended codes).
///
/// sqlx reports that as `(code: 14)`. The ping has no code and its whole
/// payload is `unable to open database file`. A missing table whose name is
/// that sentence uses code 1, so the sentence inside the identifier is ignored.
fn sqlite_cantopen(message: &str) -> bool {
    if let Some(code) = sqlite_code_field(message) {
        return code & 0xff == 14;
    }
    let lower = message.trim().to_ascii_lowercase();
    let payload = lower
        .strip_prefix("error returned from database:")
        .map(str::trim)
        .unwrap_or(lower.as_str());
    payload == "unable to open database file"
}

fn sqlite_code_field(message: &str) -> Option<i64> {
    let lower = message.to_ascii_lowercase();
    let idx = lower.find("(code:")?;
    let rest = message[idx + "(code:".len()..].trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    let after = rest[digits.len()..].trim_start();
    if !after.starts_with(')') {
        return None;
    }
    digits.parse().ok()
}

/// The database a classified error refers to. A name inside the message wins
/// over `fallback`, so a query that mentions a database the session did not
/// select stays a typo. `fallback` is the operation's current database, used
/// when the server did not include a name.
pub fn database_from_message(
    driver: &str,
    message: &str,
    fallback: Option<&str>,
) -> Option<String> {
    match classify_message(driver, message) {
        DbErrorClass::Other => None,
        DbErrorClass::DatabaseNotFound { database } => database
            .filter(|name| !name.trim().is_empty())
            .or_else(|| non_empty(fallback)),
    }
}

/// Filesystem path a SQLite ping should stat. In-memory databases have no
/// file; those pings keep using the open handle.
pub fn sqlite_on_disk_path(database: &str) -> Option<&str> {
    let name = database.trim();
    if name.is_empty() {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    if lower == ":memory:" || lower.contains("mode=memory") {
        return None;
    }
    // `file:` URIs are not a plain path. The open handle still answers a
    // ping; callers leave those on the existing check.
    if lower.starts_with("file:") {
        return None;
    }
    Some(name)
}

/// Path the SQLite ping stats. `~/` and `~\` expand the same way the pool
/// opens the file (`expand_sqlite_filename`); anything else is unchanged.
pub fn sqlite_ping_path(database: &str) -> Option<std::path::PathBuf> {
    let logical = sqlite_on_disk_path(database)?;
    Some(crate::sqlite_database::expand_sqlite_filename(logical))
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack.to_ascii_lowercase().contains(needle)
}

fn unknown_database_name(message: &str) -> Option<String> {
    let lower = message.to_ascii_lowercase();
    let idx = lower.find("unknown database")?;
    let rest = message[idx + "unknown database".len()..].trim();
    let rest = rest.trim_start_matches(|c: char| c == ':' || c.is_whitespace());
    quoted_or_token(rest)
}

/// Postgres: `database "name" does not exist`, outside quotes.
///
/// The same quote tracking as [`labeled_sqlstate_3d000`] skips a phrase that
/// only appears inside a value, such as `"database orders does not exist"`.
/// Backtick-quoted names stay names: backticks are not string quotes here.
fn database_does_not_exist(message: &str) -> Option<String> {
    let lower = message.to_ascii_lowercase();
    let mut in_single = false;
    let mut in_double = false;
    let mut offset = 0;
    let mut rest = lower.as_str();
    while !rest.is_empty() {
        let ch = rest.chars().next().unwrap();
        let len = ch.len_utf8();
        if !in_double && ch == '\'' {
            in_single = !in_single;
            rest = &rest[len..];
            offset += len;
            continue;
        }
        if !in_single && ch == '"' {
            in_double = !in_double;
            rest = &rest[len..];
            offset += len;
            continue;
        }
        if !in_single && !in_double && rest.starts_with("database ") {
            let name_at = offset + "database ".len();
            let name_src = message[name_at..].trim_start();
            if let Some(name) = quoted_or_token(name_src) {
                let consumed = quoted_len(name_src).unwrap_or(name.len());
                let after = name_src[consumed..].trim_start();
                if after.to_ascii_lowercase().starts_with("does not exist") {
                    return Some(name);
                }
            }
        }
        rest = &rest[len..];
        offset += len;
    }
    None
}

fn quoted_len(text: &str) -> Option<usize> {
    let mut chars = text.chars();
    let quote = chars.next()?;
    if !matches!(quote, '\'' | '"' | '`') {
        return None;
    }
    let end = text[quote.len_utf8()..].find(quote)?;
    Some(quote.len_utf8() + end + quote.len_utf8())
}

fn quoted_or_token(text: &str) -> Option<String> {
    let mut chars = text.chars();
    let first = chars.next()?;
    if matches!(first, '\'' | '"' | '`') {
        let end = text[first.len_utf8()..].find(first)?;
        let name = &text[first.len_utf8()..first.len_utf8() + end];
        return (!name.is_empty()).then(|| name.to_string());
    }
    let name: String = text
        .chars()
        .take_while(|c| !c.is_whitespace() && *c != ',' && *c != ';')
        .collect();
    (!name.is_empty()).then_some(name)
}

#[cfg(test)]
#[path = "db_error_tests.rs"]
mod tests;
