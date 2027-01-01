//! Identity values the grid cannot send in their stored type. A REAL infinity
//! reaches it as the text "Infinity" or "-Infinity", the same text a cell
//! holding that word has, and a whole number past 2^53 may be stored as that
//! integer or as the double it rounds to. Such a value matches its exact form
//! or, in a cell stored as REAL, the double; a lookup that would find both
//! kinds of row is refused, because the grid shows them the same way.

use super::{escape_identifier, sqlite_push_expected_where, sqlite_push_pk_where};
use crate::drivers::common::{parse_unsafe_bigint_string, JS_MAX_SAFE_UINT};
use std::collections::HashMap;

fn infinity_text(val: &serde_json::Value) -> Option<f64> {
    match val.as_str()? {
        "Infinity" => Some(f64::INFINITY),
        "-Infinity" => Some(f64::NEG_INFINITY),
        _ => None,
    }
}

fn large_integer(val: &serde_json::Value) -> Option<i64> {
    let i = match val {
        serde_json::Value::Number(n) => n.as_i64()?,
        serde_json::Value::String(s) => parse_unsafe_bigint_string(s)?,
        _ => return None,
    };
    (i.unsigned_abs() > JS_MAX_SAFE_UINT).then_some(i)
}

/// A REAL cell reaches the grid as the shortest digits of its double, so
/// only those digits can stand for one.
fn real_digits(i: i64) -> Option<f64> {
    let real = i as f64;
    (real.to_string() == i.to_string()).then_some(real)
}

/// The double a REAL cell would hold for `val`, when that differs in type.
pub(super) fn real_twin(val: &serde_json::Value) -> Option<f64> {
    infinity_text(val).or_else(|| large_integer(val).and_then(real_digits))
}

/// `(col = exact OR (typeof(col) = 'real' AND col = real))`. `typeof` keeps a
/// TEXT cell holding "Inf" apart, since SQLite counts it equal to infinity.
pub(super) fn push_twin_eq(
    qb: &mut sqlx::QueryBuilder<sqlx::Sqlite>,
    col: &str,
    val: &serde_json::Value,
    real: f64,
    text_collate: &str,
) {
    let col = format!("\"{}\"", escape_identifier(col));
    qb.push(format!("({col} = "));
    if let Some(i) = large_integer(val) {
        qb.push_bind(i);
    } else {
        qb.push_bind(val.as_str().unwrap_or_default().to_string());
        qb.push(text_collate);
    }
    qb.push(format!(" OR (typeof({col}) = 'real' AND {col} = "));
    qb.push_bind(real);
    qb.push("))");
}

/// Fails when a twin value in `pk_map` or `expected` matches rows stored both ways.
pub(super) async fn reject_ambiguous(
    conn: &mut sqlx::SqliteConnection,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
    expected: Option<&HashMap<String, serde_json::Value>>,
) -> Result<(), String> {
    let twins: HashMap<&String, &serde_json::Value> = pk_map
        .iter()
        .chain(expected.into_iter().flatten())
        .filter(|(_, v)| real_twin(v).is_some())
        .collect();
    for (col, val) in twins {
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
            .fetch_one(&mut *conn)
            .await
            .map_err(|e| e.to_string())?;
        if kinds > 1 {
            let shown = val.as_str().map_or_else(|| val.to_string(), str::to_string);
            return Err(format!(
                "Column \"{col}\" holds {shown} in rows that look the same here but are stored differently. Change them with an SQL query instead."
            ));
        }
    }
    Ok(())
}

/// Runs an UPDATE or DELETE built on `pk_map` and `expected`, after
/// `reject_ambiguous` in the same transaction when a twin value is involved.
pub(super) async fn execute_guarded(
    pool: &sqlx::SqlitePool,
    table: &str,
    pk_map: &HashMap<String, serde_json::Value>,
    expected: Option<&HashMap<String, serde_json::Value>>,
    mut statement: sqlx::QueryBuilder<'_, sqlx::Sqlite>,
) -> Result<u64, String> {
    let values = pk_map
        .values()
        .chain(expected.into_iter().flat_map(|e| e.values()));
    if !values.into_iter().any(|v| real_twin(v).is_some()) {
        let result = statement.build().execute(pool).await;
        return result.map(|r| r.rows_affected()).map_err(|e| e.to_string());
    }
    let mut tx = pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|e| e.to_string())?;
    reject_ambiguous(&mut tx, table, pk_map, expected).await?;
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
    fn only_infinity_words_and_large_integers_have_a_real_twin() {
        assert_eq!(real_twin(&"Infinity".into()), Some(f64::INFINITY));
        assert_eq!(real_twin(&"-Infinity".into()), Some(f64::NEG_INFINITY));
        let big = serde_json::json!(1_766_966_400_123_456_800_i64);
        assert_eq!(real_twin(&big), Some(1_766_966_400_123_456_768.0));
        assert_eq!(
            real_twin(&"-9007199254740992".into()),
            Some(-9_007_199_254_740_992.0)
        );
        // Not the shortest digits of any double: only the integer can match.
        assert_eq!(real_twin(&"9007199254740993".into()), None);
        assert_eq!(real_twin(&serde_json::json!(i64::MAX)), None);
        for other in ["Inf", "infinity", "+Infinity", " Infinity", "1e999", "42"] {
            assert_eq!(real_twin(&other.into()), None, "{other}");
        }
        for other in [
            serde_json::json!(9_007_199_254_740_991_i64),
            serde_json::json!(1.5),
        ] {
            assert_eq!(real_twin(&other), None, "{other}");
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
            push_twin_eq(&mut qb, "a\"b", &"Infinity".into(), f64::INFINITY, collate);
            assert_eq!(qb.sql(), sql);
        }
    }
}
