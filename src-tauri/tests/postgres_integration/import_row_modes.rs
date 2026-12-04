//! Importing into an existing table by key (issue #1716) against a live
//! PostgreSQL: each test runs the statements the import builds, in one
//! transaction through the driver, in a schema of its own.

use crate::helpers::pg_params;
use tabularis_lib::application::import_row_modes::{
    count_existing, strategy, write_statements, Batch, RowMode, Strategy,
};
use tabularis_lib::drivers::driver_trait::{DatabaseDriver, SqlDialect};
use tabularis_lib::drivers::postgres::PostgresDriver;
use tabularis_lib::models::ConnectionParams;
use uuid::Uuid;

struct Items {
    driver: PostgresDriver,
    params: ConnectionParams,
    schema: String,
}

impl Items {
    /// `items` keyed by (org, code), holding (1, a, Old A) and (1, c, Old C).
    async fn setup() -> Option<Self> {
        if !crate::helpers::wait_for_pg().await {
            eprintln!("SKIPPING: PostgreSQL not available on port 54320");
            return None;
        }
        let items = Self {
            driver: PostgresDriver::new(),
            params: pg_params(),
            schema: format!("import_1716_{}", Uuid::new_v4().simple()),
        };
        for sql in [
            format!("CREATE SCHEMA \"{}\" AUTHORIZATION CURRENT_USER", items.schema),
            format!(
                "CREATE TABLE \"{}\".items (org INTEGER, code TEXT, name TEXT NOT NULL, PRIMARY KEY (org, code))",
                items.schema
            ),
            format!(
                "INSERT INTO \"{}\".items VALUES (1, 'a', 'Old A'), (1, 'c', 'Old C')",
                items.schema
            ),
        ] {
            items
                .driver
                .execute_query(&items.params, &sql, None, 1, None)
                .await
                .expect("set up the items table");
        }
        Some(items)
    }

    fn table(&self) -> String {
        format!("\"{}\".\"items\"", self.schema)
    }

    /// Writes `rows` (org, code, name literals) in `mode` and returns how many
    /// of them had a key that existed, as the import counts it.
    async fn import(
        &self,
        mode: RowMode,
        strategy: Strategy,
        rows: &[[&str; 3]],
    ) -> Result<usize, String> {
        let table = self.table();
        let columns: Vec<String> = ["org", "code", "name"]
            .iter()
            .map(|c| format!("\"{c}\""))
            .collect();
        let rows: Vec<Vec<String>> = rows
            .iter()
            .map(|r| r.iter().map(|v| v.to_string()).collect())
            .collect();
        let batch = Batch {
            table: &table,
            columns: &columns,
            key: &[0, 1],
            rows: &rows,
        };
        let mut statements = vec![count_existing(&batch)];
        statements.extend(write_statements(
            mode,
            strategy,
            Some(SqlDialect::Postgres),
            &batch,
        ));
        let results = self
            .driver
            .execute_in_transaction(&self.params, &statements, Some(&self.schema))
            .await?;
        let count = results[0].rows[0][0].clone();
        Ok(match count {
            serde_json::Value::Number(n) => n.as_u64().unwrap() as usize,
            serde_json::Value::String(s) => s.parse().unwrap(),
            other => panic!("unexpected count {other}"),
        })
    }

    async fn rows(&self) -> Vec<String> {
        let result = self
            .driver
            .execute_query(
                &self.params,
                &format!(
                    "SELECT org || '/' || code || '=' || name FROM {} ORDER BY org, code",
                    self.table()
                ),
                None,
                1,
                None,
            )
            .await
            .expect("read items");
        result
            .rows
            .iter()
            .map(|row| row[0].as_str().unwrap().to_string())
            .collect()
    }

    async fn teardown(&self) {
        let _ = self
            .driver
            .execute_query(
                &self.params,
                &format!("DROP SCHEMA IF EXISTS \"{}\" CASCADE", self.schema),
                None,
                1,
                None,
            )
            .await;
    }
}

// Quoted like every value the import sends for a column that is not boolean.
const NEW_ROWS: &[[&str; 3]] = &[["'1'", "'a'", "'New A'"], ["'1'", "'b'", "'New B'"]];

#[tokio::test]
#[ignore]
async fn on_conflict_updates_upserts_and_skips_on_a_composite_key() {
    assert_eq!(
        strategy(Some(SqlDialect::Postgres), false),
        Strategy::OnConflict
    );
    for (mode, want) in [
        (RowMode::Update, vec!["1/a=New A", "1/c=Old C"]),
        (RowMode::Upsert, vec!["1/a=New A", "1/b=New B", "1/c=Old C"]),
        (RowMode::Skip, vec!["1/a=Old A", "1/b=New B", "1/c=Old C"]),
    ] {
        let Some(items) = Items::setup().await else {
            return;
        };
        let existing = items.import(mode, Strategy::OnConflict, NEW_ROWS).await;
        let rows = items.rows().await;
        items.teardown().await;
        assert_eq!(existing, Ok(1), "{mode:?}");
        assert_eq!(rows, want, "{mode:?}");
    }
}

#[tokio::test]
#[ignore]
async fn a_failing_statement_rolls_back_the_whole_batch() {
    let Some(items) = Items::setup().await else {
        return;
    };
    // Update runs one statement per row: the second breaks NOT NULL after the
    // first was already written in the same transaction.
    let result = items
        .import(
            RowMode::Update,
            Strategy::OnConflict,
            &[["'1'", "'a'", "'New A'"], ["'1'", "'c'", "NULL"]],
        )
        .await;
    let rows = items.rows().await;
    items.teardown().await;
    assert!(result.is_err(), "the NULL name should fail the batch");
    assert_eq!(rows, vec!["1/a=Old A", "1/c=Old C"]);
}
