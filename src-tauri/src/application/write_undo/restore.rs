//! Puts the rows of a captured write back: all of them, or none.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use super::super::dml_preview::render::quote;
use super::target::{inspect, Target, Which, Write, SETTINGS};
use super::{is_supported, plain_error, refused_by_database, sql, Stop, Transaction};
use crate::ai_undo::{Captured, Change, NoUndo, Row, Table};
use crate::drivers::driver_trait::DatabaseDriver;
use crate::models::{ConnectionParams, QueryResult};

/// Enough to find the rows. The total is reported next to them.
const MAX_CONFLICT_KEYS: usize = 100;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UndoOutcome {
    Undone {
        rows: usize,
    },
    /// These rows changed since the write. Nothing was restored.
    Conflict {
        keys: Vec<String>,
        total: usize,
    },
    /// The write cannot be undone now. Nothing was restored.
    Refused {
        reason: NoUndo,
    },
}

#[derive(Debug)]
pub struct UndoError {
    pub message: String,
    /// The rows may have been restored: the commit had no clear answer.
    /// An `ERROR` from the database is a clear one.
    pub uncertain: bool,
}

pub async fn restore(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    captured: &Captured,
) -> Result<UndoOutcome, UndoError> {
    if !is_supported(driver.manifest()) {
        return Ok(UndoOutcome::Refused {
            reason: NoUndo::UnsupportedDriver,
        });
    }
    let mut transaction = Transaction::new(driver, params);
    let stopped = match apply(&mut transaction, captured).await {
        Ok(None) => {
            return match transaction.commit().await {
                Ok(()) => Ok(UndoOutcome::Undone {
                    rows: captured.before.len(),
                }),
                Err(error) => Err(UndoError {
                    uncertain: !refused_by_database(&error),
                    message: plain_error(error),
                }),
            }
        }
        Ok(Some(conflict)) => Ok(conflict),
        Err(Stop::Reason(reason)) => Ok(UndoOutcome::Refused { reason }),
        Err(Stop::Failed(error)) => Err(UndoError {
            message: plain_error(error),
            uncertain: false,
        }),
        Err(Stop::Ended) => Err(UndoError {
            message: "The driver ended the transaction of the undo unexpectedly.".to_string(),
            uncertain: true,
        }),
    };
    // Without a commit nothing was restored, whatever the rollback answers.
    if let Err(error) = transaction.rollback().await {
        log::warn!("The transaction of a stopped undo did not end cleanly: {error}");
    }
    stopped
}

/// Restores the rows without committing. `Some` names the rows in the way.
async fn apply(
    transaction: &mut Transaction<'_>,
    captured: &Captured,
) -> Result<Option<UndoOutcome>, Stop> {
    let Captured {
        table,
        settings,
        change,
        before,
    } = captured;
    // Values are read and written the way they were captured, and a row held
    // by someone else does not keep the user waiting for long.
    let set: Vec<String> = SETTINGS
        .iter()
        .filter_map(|name| Some((*name, settings.get(*name)?.as_str())))
        .chain([("xmloption", "content"), ("lock_timeout", "10s")])
        .map(|(name, value)| {
            format!(
                "pg_catalog.set_config('{name}', {}, true)",
                sql::literal(value)
            )
        })
        .collect();
    transaction
        .run(&format!("SELECT {}", set.join(", ")), None)
        .await?;

    let write = match change {
        Change::Update { assigned, .. } => Write::Update { assigned },
        Change::Delete => Write::Delete,
    };
    let found = match inspect(transaction, Which::Oid(table.oid), &write, &[]).await {
        // Not there any more, or no table any more.
        Err(Stop::Reason(NoUndo::UnsupportedTable)) => return Err(NoUndo::TableChanged.into()),
        found => found?,
    };
    if found.table != *table {
        return Err(NoUndo::TableChanged.into());
    }

    let conflicts = match change {
        Change::Update { assigned, after } => {
            let lock = format!("{} OF t", found.update_lock(assigned));
            let read = sql::read_by_key(table, after, &lock);
            let current = sql::decode(&transaction.run(&read, None).await?)?.rows;
            let mut conflicts = differing_keys(table, after, &current);
            if conflicts.is_empty() {
                conflicts = taken_by(transaction, &found, assigned, before).await?;
            }
            if conflicts.is_empty() {
                let update = sql::update(table, assigned, before);
                let result = transaction.run(&update, None).await?;
                if result.affected_rows != before.len() as u64 {
                    return Err(not_restored());
                }
            }
            conflicts
        }
        Change::Delete => {
            let result = transaction.run(&sql::insert(table, before), None).await?;
            let restored = inserted_keys(&result)?;
            before
                .iter()
                .map(|row| sql::key_of(table, row))
                .filter(|key| !restored.contains(key))
                .collect()
        }
    };
    if !conflicts.is_empty() {
        return Ok(Some(UndoOutcome::Conflict {
            total: conflicts.len(),
            keys: conflicts
                .iter()
                .take(MAX_CONFLICT_KEYS)
                .map(|key| describe_key(table, key))
                .collect(),
        }));
    }

    // The rows have to be exactly what they were, generated columns included.
    let read = sql::read_by_key(table, before, "");
    let restored = sql::decode(&transaction.run(&read, None).await?)?.rows;
    if !differing_keys(table, before, &restored).is_empty() {
        return Err(not_restored());
    }
    // Deferred constraints answer here instead of during the commit.
    transaction
        .run("SET CONSTRAINTS ALL IMMEDIATE", None)
        .await?;
    Ok(None)
}

fn not_restored() -> Stop {
    Stop::Failed(
        "The database did not take the saved values back unchanged, so nothing was restored."
            .to_string(),
    )
}

/// Keys of `expected` rows that are missing from `current` or differ there.
fn differing_keys(table: &Table, expected: &[Row], current: &[Row]) -> Vec<Row> {
    let current: HashMap<Row, &Row> = current
        .iter()
        .map(|row| (sql::key_of(table, row), row))
        .collect();
    expected
        .iter()
        .map(|row| (sql::key_of(table, row), row))
        .filter(|(key, row)| current.get(key) != Some(row))
        .map(|(key, _)| key)
        .collect()
}

/// Keys of other rows that hold a unique value the undo wants to put back.
async fn taken_by(
    transaction: &mut Transaction<'_>,
    target: &Target,
    assigned: &[String],
    before: &[Row],
) -> Result<Vec<Row>, Stop> {
    let table = &target.table;
    let own: HashSet<Row> = before.iter().map(|row| sql::key_of(table, row)).collect();
    let mut taken = Vec::new();
    for names in &target.uniques {
        if !names.iter().any(|name| assigned.contains(name)) {
            continue;
        }
        let columns = sql::columns_named(table, names);
        let wanted: Vec<Row> = before
            .iter()
            .map(|row| sql::values_of(table, &columns, row))
            .filter(|value| !value.contains(&None))
            .collect();
        let read = sql::read_by(table, &columns, &wanted, "");
        for row in sql::decode(&transaction.run(&read, None).await?)?.rows {
            let key = sql::key_of(table, &row);
            if !own.contains(&key) && !taken.contains(&key) {
                taken.push(key);
            }
        }
    }
    Ok(taken)
}

fn inserted_keys(result: &QueryResult) -> Result<HashSet<Row>, Stop> {
    result
        .rows
        .iter()
        .map(|row| {
            row.first()
                .and_then(|image| image.as_str())
                .and_then(|image| serde_json::from_str(image).ok())
                .ok_or_else(|| {
                    Stop::Failed("The driver returned rows that cannot be read".to_string())
                })
        })
        .collect()
}

/// `id = 42`, or `order_id = 7, line = 2`.
fn describe_key(table: &Table, key: &Row) -> String {
    let parts: Vec<String> = sql::key_columns(table)
        .iter()
        .zip(key)
        .map(|(column, value)| {
            let plain = column
                .name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
            let name = if plain {
                column.name.clone()
            } else {
                quote(&column.name)
            };
            format!("{name} = {}", value.as_deref().unwrap_or("NULL"))
        })
        .collect();
    parts.join(", ")
}
