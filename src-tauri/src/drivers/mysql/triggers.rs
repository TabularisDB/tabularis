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
    let case_insensitive = fetch_one_row(&pool, text, "SELECT @@lower_case_table_names", &[])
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
        let statement = &trigger.statement;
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

#[cfg(test)]
#[path = "triggers_tests.rs"]
mod tests;
