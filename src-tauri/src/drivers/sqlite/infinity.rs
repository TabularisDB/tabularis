//! A REAL infinity reaches the grid as the text "Infinity" or "-Infinity",
//! the same text a cell holding that word has. These helpers let such a
//! value find its row without mixing up the two.

use super::{escape_identifier, sqlite_push_expected_where, sqlite_push_pk_where};
use std::collections::HashMap;

pub(super) fn infinity_text(val: &serde_json::Value) -> Option<f64> {
    match val.as_str()? {
        "Infinity" => Some(f64::INFINITY),
        "-Infinity" => Some(f64::NEG_INFINITY),
        _ => None,
    }
}

/// Matches either the word or a stored infinity. `typeof` keeps a TEXT cell
/// holding "Inf" apart, since SQLite counts it equal to the double.
pub(super) fn push_infinity_eq(
    qb: &mut sqlx::QueryBuilder<sqlx::Sqlite>,
    col: &str,
    text: &str,
    inf: f64,
    text_collate: &str,
) {
    let col = format!("\"{}\"", escape_identifier(col));
    qb.push(format!("({col} = "));
    qb.push_bind(text.to_string());
    qb.push(format!(
        "{text_collate} OR (typeof({col}) = 'real' AND {col} = "
    ));
    qb.push_bind(inf);
    qb.push("))");
}

/// Runs an UPDATE or DELETE built on `pk_map` and `expected`. When an identity
/// value is an infinity word that matches both the word and a stored infinity,
/// it changes nothing and says why: the grid shows those rows the same way.
pub(super) async fn execute_guarded(
    pool: &sqlx::SqlitePool,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
    expected: Option<&HashMap<String, serde_json::Value>>,
    mut statement: sqlx::QueryBuilder<'_, sqlx::Sqlite>,
) -> Result<u64, String> {
    let words: Vec<&String> = pk_map
        .iter()
        .filter(|(_, val)| infinity_text(val).is_some())
        .map(|(col, _)| col)
        .collect();
    if words.is_empty() {
        let result = statement.build().execute(pool).await;
        return result.map(|r| r.rows_affected()).map_err(|e| e.to_string());
    }

    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|e| e.to_string())?;
    for col in words {
        let mut check = sqlx::QueryBuilder::<sqlx::Sqlite>::new(format!(
            "SELECT COUNT(DISTINCT typeof(\"{}\") = 'real') FROM \"{}\" WHERE ",
            escape_identifier(col),
            escape_identifier(table)
        ));
        sqlite_push_pk_where(&mut check, pk_map)?;
        if let Some(expected) = expected {
            sqlite_push_expected_where(&mut check, pk_map, expected)?;
        }
        let kinds: i64 = check
            .build_query_scalar()
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        if kinds > 1 {
            return Err(format!(
                "Column \"{col}\" holds both the text \"{}\" and an infinite number in rows that look the same here. Change them with an SQL query instead.",
                pk_map[col].as_str().unwrap_or_default()
            ));
        }
    }
    let affected = statement
        .build()
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?
        .rows_affected();
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(affected)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_two_infinity_words_are_recognized() {
        assert_eq!(infinity_text(&"Infinity".into()), Some(f64::INFINITY));
        assert_eq!(infinity_text(&"-Infinity".into()), Some(f64::NEG_INFINITY));
        for other in ["Inf", "infinity", "+Infinity", " Infinity", "1e999"] {
            assert_eq!(infinity_text(&other.into()), None, "{other}");
        }
    }

    #[test]
    fn predicate_escapes_the_column_and_takes_the_collation() {
        for (collate, sql) in [
            (
                "",
                r#"("a""b" = ? OR (typeof("a""b") = 'real' AND "a""b" = ?))"#,
            ),
            (
                " COLLATE BINARY",
                r#"("a""b" = ? COLLATE BINARY OR (typeof("a""b") = 'real' AND "a""b" = ?))"#,
            ),
        ] {
            let mut qb = sqlx::QueryBuilder::<sqlx::Sqlite>::new("");
            push_infinity_eq(&mut qb, "a\"b", "Infinity", f64::INFINITY, collate);
            assert_eq!(qb.sql(), sql);
        }
    }
}
