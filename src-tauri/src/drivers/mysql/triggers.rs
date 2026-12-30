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
        if !tables.contains(&mysql_row_str(row, 1)) {
            continue;
        }
        let name = mysql_row_str(row, 0);
        let query = format!("SHOW CREATE TRIGGER `{}`", escape_identifier(&name));
        let row = fetch_one_row(&pool, text, &query, &[])
            .await
            .map_err(|error| format!("Could not read the trigger {name}: {error}"))?;
        triggers.push(Trigger {
            name,
            sql_mode: mysql_row_str(&row, 1),
            statement: mysql_row_str(&row, 2),
        });
    }
    Ok(render_triggers(&triggers))
}

struct Trigger {
    name: String,
    sql_mode: String,
    /// `CREATE TRIGGER …`
    statement: String,
}

/// Writes the triggers as `mysqldump` does: between `DELIMITER` lines, because
/// a body holds `;`, and each in the `sql_mode` it was created with, because
/// the trigger keeps that mode.
fn render_triggers(triggers: &[Trigger]) -> String {
    if triggers.is_empty() {
        return String::new();
    }
    // The restored rows stay if the server refuses a trigger, as it may when
    // the account lacks the privilege for its DEFINER.
    let mut out = String::from("COMMIT;\nSET @tabularis_sql_mode = @@SESSION.sql_mode;\n");
    for trigger in triggers {
        let statement = &trigger.statement;
        // MySQL 8 refuses this mode, which only concerns GRANT.
        let sql_mode = trigger
            .sql_mode
            .split(',')
            .filter(|mode| *mode != "NO_AUTO_CREATE_USER")
            .collect::<Vec<_>>()
            .join(",");
        let mut delimiter = ";;".to_string();
        while statement.contains(&delimiter) {
            delimiter.push(';');
        }
        // A table renamed since the dump still has the trigger. The delimiter
        // gets its own line, as a statement may end with a comment.
        out.push_str(&format!(
            "DROP TRIGGER IF EXISTS `{}`;\nSET SESSION sql_mode = {};\nDELIMITER {delimiter}\n{statement}\n{delimiter}\nDELIMITER ;\n",
            escape_identifier(&trigger.name),
            mysql_string_literal(&sql_mode, false)
        ));
    }
    out.push_str("SET SESSION sql_mode = @tabularis_sql_mode;\n");
    out
}

#[cfg(test)]
#[path = "triggers_tests.rs"]
mod tests;
