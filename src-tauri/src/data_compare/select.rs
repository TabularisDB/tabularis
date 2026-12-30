//! The `SELECT` each side is read with, and the check on the filter in it.

use crate::table_sql::{has_executable_comment, Scanner, SqlScanRules};

/// The filter without a leading `WHERE`, or `None` when it is blank.
pub fn clean_filter(filter: Option<&str>) -> Option<&str> {
    let filter = filter?.trim();
    let filter = match filter.get(..5) {
        Some(word)
            if word.eq_ignore_ascii_case("where")
                && filter[5..].starts_with(|c: char| c.is_whitespace() || c == '(') =>
        {
            filter[5..].trim_start()
        }
        _ => filter,
    };
    (!filter.is_empty()).then_some(filter)
}

/// A filter is SQL the user typed, placed between parentheses in a `SELECT`.
/// It must stay there: one condition, closed parentheses, quotes and
/// comments, and no `;` that would start a second statement.
pub fn check_filter(filter: &str, rules: &SqlScanRules) -> Result<(), String> {
    if has_executable_comment(filter, rules) {
        return Err("A filter can't hold a comment the server would run".to_string());
    }
    let mut scanner = Scanner::new(rules);
    let (mut depth, mut separator, mut escaped) = (0i64, false, false);
    scanner.each_code_char(filter, |ch| match ch {
        '(' => depth += 1,
        ')' => {
            depth -= 1;
            escaped |= depth < 0;
        }
        ';' => separator = true,
        _ => {}
    });
    // The `SELECT` puts a line break after the filter, which ends a `--`.
    scanner.each_code_char("\n", |_| {});
    if separator {
        return Err("A filter is one condition: remove the ;".to_string());
    }
    if escaped || depth != 0 {
        return Err("The parentheses of the filter don't match".to_string());
    }
    if !scanner.in_code() {
        return Err("The filter has a quote or a comment that isn't closed".to_string());
    }
    Ok(())
}

/// `items` are ready expressions; `order` qualified column names.
pub fn select_sql(
    items: &[String],
    table_ref: &str,
    filter: Option<&str>,
    order: &[String],
) -> String {
    let mut sql = format!("SELECT {} FROM {table_ref}", items.join(", "));
    if let Some(filter) = filter {
        sql.push_str(&format!(" WHERE (\n{filter}\n)"));
    }
    if !order.is_empty() {
        sql.push_str(&format!(" ORDER BY {}", order.join(", ")));
    }
    sql
}
