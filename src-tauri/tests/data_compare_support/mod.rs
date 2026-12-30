//! Shared by the "Compare data" tests that need a server: a runtime with the
//! given saved connections, and the calls the app makes for one comparison.

#![allow(dead_code)]

pub mod paged;

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tabularis_lib::application::data_compare::{self, CompareStore};
use tabularis_lib::data_compare::model::{
    CompareCounts, CompareRef, CompareRowsPage, CompareRowsRequest, CompareScript,
    CompareScriptRequest, CompareStatus, DataComparePlan, DataCompareRequest, DataCompareResult,
    DiffKind,
};
use tabularis_lib::models::{
    ConnectionParams, ConnectionsFile, DatabaseSelection, SavedConnection,
};
use tabularis_lib::pool_manager::get_sqlite_pool;
use tabularis_lib::runtime::events::RuntimeEvents;
use tabularis_lib::runtime::paths::FixedRuntimePaths;
use tabularis_lib::runtime::RuntimeContext;

struct NoSecrets;

impl tabularis_lib::runtime::secrets::RuntimeSecrets for NoSecrets {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _account: &str, _value: &str) -> Result<(), String> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

pub fn saved(id: &str, params: ConnectionParams) -> SavedConnection {
    SavedConnection {
        managed_by: None,
        id: id.to_string(),
        name: id.to_string(),
        params,
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
    }
}

/// Cancels the comparison once rows arrive, when armed.
#[derive(Default)]
pub struct CancelOnRows {
    store: Mutex<Option<Arc<CompareStore>>>,
}

impl CancelOnRows {
    pub fn arm(&self, store: &Arc<CompareStore>) {
        *self.store.lock().unwrap() = Some(store.clone());
    }

    pub fn disarm(&self) {
        *self.store.lock().unwrap() = None;
    }
}

impl RuntimeEvents for CancelOnRows {
    fn emit(&self, _name: &str, payload: Value) -> Result<(), String> {
        if payload["source_rows"].as_u64() > Some(0) {
            if let Some(store) = self.store.lock().unwrap().as_ref() {
                let _ = store.cancel(None, payload["compare_id"].as_str().unwrap_or_default());
            }
        }
        Ok(())
    }
}

/// A table as a request names it.
#[derive(Clone, Debug)]
pub struct Side {
    pub connection: String,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub table: String,
}

impl Side {
    pub fn new(connection: &str, table: &str) -> Self {
        Self {
            connection: connection.to_string(),
            database: None,
            schema: None,
            table: table.to_string(),
        }
    }

    pub fn database(mut self, database: &str) -> Self {
        self.database = Some(database.to_string());
        self
    }

    pub fn schema(mut self, schema: &str) -> Self {
        self.schema = Some(schema.to_string());
        self
    }
}

pub struct Harness {
    pub dir: tempfile::TempDir,
    pub runtime: RuntimeContext,
    pub store: Arc<CompareStore>,
    pub cancel: Arc<CancelOnRows>,
}

impl Harness {
    /// `prepare` gets the runtime's data directory before anything uses it.
    pub fn new(connections: Vec<SavedConnection>, prepare: impl FnOnce(&Path)) -> Self {
        let dir = tempfile::tempdir().unwrap();
        prepare(dir.path());
        let cancel = Arc::new(CancelOnRows::default());
        let runtime = RuntimeContext::new(
            Arc::new(FixedRuntimePaths::new(
                dir.path().to_path_buf(),
                dir.path().to_path_buf(),
            )),
            cancel.clone(),
            Arc::new(NoSecrets),
        );
        let harness = Self {
            dir,
            runtime,
            store: Arc::new(CompareStore::default()),
            cancel,
        };
        harness.save(connections);
        harness
    }

    pub fn save(&self, connections: Vec<SavedConnection>) {
        tabularis_lib::persistence::save_connections_file(
            &self.runtime.paths.connections_file(),
            &ConnectionsFile {
                connections,
                ..Default::default()
            },
        )
        .expect("save the test connections");
    }

    pub fn request(&self, source: &Side, target: &Side, extra: &Value) -> DataCompareRequest {
        let mut request = json!({
            "sourceConnectionId": source.connection,
            "sourceDatabase": source.database,
            "sourceSchema": source.schema,
            "sourceTable": source.table,
            "targetConnectionId": target.connection,
            "targetDatabase": target.database,
            "targetSchema": target.schema,
            "targetTable": target.table,
            "compareId": uuid::Uuid::new_v4().to_string(),
        });
        if let Some(extra) = extra.as_object() {
            for (key, value) in extra {
                request[key] = value.clone();
            }
        }
        serde_json::from_value(request).expect("a request")
    }

    pub async fn plan(&self, source: &Side, target: &Side, extra: &Value) -> DataComparePlan {
        data_compare::plan(&self.runtime, None, self.request(source, target, extra))
            .await
            .expect("a plan")
    }

    pub async fn try_compare(
        &self,
        source: &Side,
        target: &Side,
        extra: &Value,
    ) -> Result<(DataCompareResult, CompareRef), String> {
        let request = self.request(source, target, extra);
        let reference = request.reference(request.compare_id.as_deref().unwrap());
        data_compare::run(&self.runtime, &self.store, None, request)
            .await
            .map(|result| (result, reference))
    }

    pub async fn compare(
        &self,
        source: &Side,
        target: &Side,
        extra: &Value,
    ) -> (DataCompareResult, CompareRef) {
        self.try_compare(source, target, extra)
            .await
            .unwrap_or_else(|error| {
                panic!("comparing {} and {}: {error}", source.table, target.table)
            })
    }

    pub async fn error(&self, source: &Side, target: &Side, extra: &Value) -> String {
        match self.try_compare(source, target, extra).await {
            Ok((result, _)) => panic!("the comparison ran: {:?}", result.counts),
            Err(error) => error,
        }
    }

    /// The script for every difference, in one transaction.
    pub async fn script(&self, compare: &CompareRef) -> CompareScript {
        let request: CompareScriptRequest = serde_json::from_value(json!({
            "compare": {
                "compareId": compare.compare_id,
                "sourceConnectionId": compare.source_connection_id,
                "sourceDatabase": compare.source_database,
                "sourceSchema": compare.source_schema,
                "targetConnectionId": compare.target_connection_id,
                "targetDatabase": compare.target_database,
                "targetSchema": compare.target_schema,
            },
            "selection": {
                "insert": {"all": true},
                "update": {"all": true},
                "delete": {"all": true},
            },
            "transaction": true,
        }))
        .unwrap();
        data_compare::script(&self.store, None, request)
            .await
            .expect("a script")
    }

    /// The differences as the page shows them, for the message of a failure.
    pub fn rows(&self, compare: &CompareRef) -> CompareRowsPage {
        let request = CompareRowsRequest {
            compare: compare.clone(),
            kinds: vec![DiffKind::Insert, DiffKind::Update, DiffKind::Delete],
            offset: 0,
            limit: 20,
        };
        data_compare::rows(&self.store, None, &request).expect("a page")
    }

    /// Fails unless the comparison found the same rows on both sides.
    pub fn assert_identical(&self, what: &str, result: &DataCompareResult, compare: &CompareRef) {
        assert_eq!(result.status, CompareStatus::Completed, "{what}");
        let counts = result.counts;
        let same = CompareCounts {
            source_rows: counts.source_rows,
            target_rows: counts.source_rows,
            identical: counts.source_rows,
            ..CompareCounts::default()
        };
        if counts == same {
            return;
        }
        let names: Vec<_> = result
            .columns
            .iter()
            .map(|c| (&c.source_name, &c.source_type, &c.target_type))
            .collect();
        for row in self.rows(compare).rows {
            let differing: Vec<_> = row
                .changed
                .iter()
                .map(|&index| {
                    let value = |cells: &Option<Vec<_>>| {
                        cells
                            .as_ref()
                            .map(|cells| format!("{:?}", cells[index as usize]))
                    };
                    (
                        names[index as usize],
                        value(&row.source),
                        value(&row.target),
                    )
                })
                .collect();
            if differing.is_empty() {
                eprintln!("{what}: {row:?}");
            } else {
                eprintln!("{what}: row {}: {differing:#?}", row.id);
            }
        }
        panic!("{what}: the tables aren't identical: {counts:?}");
    }
}

pub fn differences(counts: CompareCounts) -> (u64, u64, u64) {
    (counts.insert, counts.update, counts.delete)
}

pub fn sqlite_params(file: PathBuf) -> ConnectionParams {
    ConnectionParams {
        driver: "sqlite".to_string(),
        database: DatabaseSelection::Single(file.to_string_lossy().into()),
        ..Default::default()
    }
}

/// Runs a script on a SQLite file through the app's pool.
pub async fn sqlite_execute(params: &ConnectionParams, sql: &str) {
    let pool = get_sqlite_pool(params).await.expect("a SQLite pool");
    sqlx::raw_sql(sql)
        .execute(&pool)
        .await
        .unwrap_or_else(|error| panic!("SQLite: {error}; SQL: {sql}"));
}
