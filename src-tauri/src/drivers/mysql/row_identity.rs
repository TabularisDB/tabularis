use std::collections::{HashMap, HashSet};

use super::{fetch_all_rows, mysql_row_str, TextProto};

#[derive(Default)]
pub(super) struct WhereColumnTypes {
    pub float_columns: HashSet<String>,
    pub decimal_columns: HashSet<String>,
}

fn looks_like_decimal_literal(s: &str) -> bool {
    let trimmed = s.trim();
    !trimmed.is_empty() && trimmed.parse::<f64>().is_ok()
}

pub(super) async fn get_where_column_types(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
) -> WhereColumnTypes {
    let needs_float = pk_map
        .values()
        .any(|v| v.as_f64().is_some_and(|f| f64::from(f as f32) != f));
    let needs_decimal = pk_map
        .values()
        .any(|v| v.as_str().is_some_and(looks_like_decimal_literal) || v.as_f64().is_some());
    if !needs_float && !needs_decimal {
        return WhereColumnTypes::default();
    }
    let sql = match (needs_float, needs_decimal) {
        (true, true) => {
            "SELECT column_name, LOWER(data_type) FROM information_schema.columns \
             WHERE table_schema = DATABASE() AND table_name = ? AND LOWER(data_type) IN ('float', 'decimal', 'numeric')"
        }
        (true, false) => {
            "SELECT column_name, LOWER(data_type) FROM information_schema.columns \
             WHERE table_schema = DATABASE() AND table_name = ? AND LOWER(data_type) = 'float'"
        }
        (false, true) => {
            "SELECT column_name, LOWER(data_type) FROM information_schema.columns \
             WHERE table_schema = DATABASE() AND table_name = ? AND LOWER(data_type) IN ('decimal', 'numeric')"
        }
        (false, false) => return WhereColumnTypes::default(),
    };
    match fetch_all_rows(pool, text, sql, &[table]).await {
        Ok(rows) => {
            let mut result = WhereColumnTypes::default();
            for row in &rows {
                let col_name = mysql_row_str(row, 0);
                let data_type = mysql_row_str(row, 1).to_ascii_lowercase();
                if data_type == "float" {
                    result.float_columns.insert(col_name);
                } else if matches!(data_type.as_str(), "decimal" | "numeric") {
                    result.decimal_columns.insert(col_name);
                }
            }
            result
        }
        Err(error) => {
            log::warn!("MySQL: Could not read FLOAT/DECIMAL columns for `{table}`: {error}");
            WhereColumnTypes::default()
        }
    }
}
