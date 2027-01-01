use std::collections::{HashMap, HashSet};

use crate::drivers::common::parse_unsafe_bigint_string;

use super::{fetch_all_rows, mysql_row_str, mysql_row_str_opt, TextProto};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct DecimalPrecision {
    pub precision: u8,
    pub scale: u8,
}

impl DecimalPrecision {
    pub const MAX: Self = Self {
        precision: 65,
        scale: 30,
    };
}

#[derive(Default)]
pub(super) struct WhereColumnTypes {
    pub float_columns: HashSet<String>,
    pub decimal_columns: HashMap<String, DecimalPrecision>,
    pub text_columns: HashSet<String>,
    /// Lowercased, as MySQL column names ignore case. Read only when the
    /// caller asks for them (see `bit_values`).
    pub bit_columns: HashSet<String>,
}

pub(super) fn parse_decimal_precision(
    precision: Option<&str>,
    scale: Option<&str>,
) -> DecimalPrecision {
    let Some(p) = precision
        .and_then(|s| s.trim().parse::<u8>().ok())
        .filter(|&p| (1..=65).contains(&p))
    else {
        return DecimalPrecision::MAX;
    };
    let s = scale
        .and_then(|s| s.trim().parse::<u8>().ok())
        .filter(|&s| s <= 30 && s <= p)
        .unwrap_or(0);
    DecimalPrecision {
        precision: p,
        scale: s,
    }
}

fn looks_like_decimal_literal(s: &str) -> bool {
    let trimmed = s.trim();
    !trimmed.is_empty() && trimmed.parse::<f64>().is_ok()
}

const TEXT_DATA_TYPES: &[&str] = &[
    "char",
    "varchar",
    "tinytext",
    "text",
    "mediumtext",
    "longtext",
    "enum",
    "set",
];

pub(super) async fn get_where_column_types(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
    expected_values: Option<&HashMap<String, serde_json::Value>>,
    needs_bit: bool,
) -> Result<WhereColumnTypes, String> {
    let needs_float = pk_map
        .values()
        .chain(expected_values.into_iter().flat_map(|m| m.values()))
        .any(|v| v.as_f64().is_some_and(|f| f64::from(f as f32) != f));
    let needs_decimal = pk_map
        .values()
        .chain(expected_values.into_iter().flat_map(|m| m.values()))
        .any(|v| v.as_str().is_some_and(looks_like_decimal_literal) || v.as_f64().is_some());
    // Only these strings are bound as integers, which a text column must not be compared with.
    let needs_text = pk_map
        .values()
        .any(|v| v.as_str().is_some_and(|s| parse_unsafe_bigint_string(s).is_some()))
        || expected_values.is_some_and(|expected| {
        expected.iter().any(|(col, v)| {
            !pk_map.contains_key(col)
                && matches!(
                    v,
                    serde_json::Value::String(s)
                        if crate::drivers::common::decode_blob_wire_format(
                            s,
                            crate::drivers::common::DEFAULT_MAX_BLOB_SIZE,
                        )
                        .is_none()
                )
        })
    });
    if !needs_float && !needs_decimal && !needs_text && !needs_bit {
        return Ok(WhereColumnTypes::default());
    }
    let mut data_types: Vec<String> = Vec::new();
    if needs_float {
        data_types.push("'float'".to_string());
    }
    if needs_decimal {
        data_types.push("'decimal'".to_string());
        data_types.push("'numeric'".to_string());
    }
    if needs_text {
        data_types.extend(TEXT_DATA_TYPES.iter().map(|ty| format!("'{ty}'")));
    }
    if needs_bit {
        data_types.push("'bit'".to_string());
    }
    let prec_expr = if needs_decimal {
        "CAST(numeric_precision AS CHAR), CAST(numeric_scale AS CHAR)"
    } else {
        "NULL, NULL"
    };
    let sql = format!(
        "SELECT column_name, LOWER(data_type), {prec_expr} FROM information_schema.columns \
         WHERE table_schema = DATABASE() AND table_name = ? AND LOWER(data_type) IN ({})",
        data_types.join(", ")
    );
    let rows = fetch_all_rows(pool, text, &sql, &[table])
        .await
        .map_err(|error| format!("MySQL: Could not read column types for `{table}`: {error}"))?;
    let mut result = WhereColumnTypes::default();
    for row in &rows {
        let col_name = mysql_row_str(row, 0);
        let data_type = mysql_row_str(row, 1).to_ascii_lowercase();
        if data_type == "float" {
            result.float_columns.insert(col_name);
        } else if matches!(data_type.as_str(), "decimal" | "numeric") {
            let prec = mysql_row_str_opt(row, 2);
            let scale = mysql_row_str_opt(row, 3);
            result.decimal_columns.insert(
                col_name,
                parse_decimal_precision(prec.as_deref(), scale.as_deref()),
            );
        } else if TEXT_DATA_TYPES.contains(&data_type.as_str()) {
            result.text_columns.insert(col_name);
        } else if data_type == "bit" {
            result.bit_columns.insert(col_name.to_lowercase());
        }
    }
    Ok(result)
}
