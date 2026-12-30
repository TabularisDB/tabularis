//! A plugin without `table_copy`, which a comparison reads a page at a time: a
//! built-in driver under another name, which notes what it is asked.

use async_trait::async_trait;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tabularis_lib::drivers::driver_trait::{DatabaseDriver, DriverCapabilities, PluginManifest};
use tabularis_lib::models::*;

const NOT_USED: &str = "a comparison doesn't need this";

/// The statements it was asked to run, and which page of each.
pub type Asked = Arc<Mutex<Vec<(String, u32)>>>;
/// A statement of somebody else, run once before the next second page.
pub type Meanwhile = Arc<Mutex<Option<String>>>;

pub struct PagedDriver {
    manifest: PluginManifest,
    inner: Arc<dyn DatabaseDriver>,
    asked: Asked,
    meanwhile: Meanwhile,
    /// It can't tell them, like a plugin without the method.
    pub no_foreign_keys: bool,
}

impl PagedDriver {
    pub fn new(id: &str, inner: impl DatabaseDriver + 'static, asked: Asked) -> Self {
        let mut manifest = inner.manifest().clone();
        manifest.id = id.to_string();
        manifest.is_builtin = false;
        manifest.capabilities.table_copy = false;
        Self {
            manifest,
            inner: Arc::new(inner),
            asked,
            meanwhile: Meanwhile::default(),
            no_foreign_keys: false,
        }
    }

    /// Without a read that the database keeps from writing.
    #[allow(dead_code)]
    pub fn unprotected(mut self) -> Self {
        self.manifest.capabilities.read_only_queries = false;
        self
    }

    /// With capabilities of its own.
    #[allow(dead_code)]
    pub fn declaring(mut self, change: impl FnOnce(&mut DriverCapabilities)) -> Self {
        change(&mut self.manifest.capabilities);
        self
    }

    #[allow(dead_code)]
    pub fn meanwhile(&self) -> Meanwhile {
        self.meanwhile.clone()
    }
}

type Params = ConnectionParams;
type Schema<'a> = Option<&'a str>;
type Record = HashMap<String, Value>;

#[async_trait]
impl DatabaseDriver for PagedDriver {
    fn manifest(&self) -> &PluginManifest {
        &self.manifest
    }

    fn get_data_types(&self) -> Vec<DataTypeInfo> {
        self.inner.get_data_types()
    }

    fn build_connection_url(&self, params: &Params) -> Result<String, String> {
        self.inner.build_connection_url(params)
    }

    async fn get_columns(
        &self,
        params: &Params,
        table: &str,
        schema: Schema<'_>,
    ) -> Result<Vec<TableColumn>, String> {
        self.inner.get_columns(params, table, schema).await
    }

    async fn execute_query(
        &self,
        _: &Params,
        _: &str,
        _: Option<u32>,
        _: u32,
        _: Schema<'_>,
    ) -> Result<QueryResult, String> {
        Err("a comparison reads through execute_read_only_query".into())
    }

    async fn execute_read_only_query(
        &self,
        params: &Params,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Schema<'_>,
    ) -> Result<QueryResult, String> {
        let asked = (query.to_string(), page);
        self.asked.lock().expect("the queries").push(asked);
        let meanwhile = (page == 2)
            .then(|| self.meanwhile.lock().expect("a statement").take())
            .flatten();
        if let Some(sql) = meanwhile {
            self.inner
                .execute_query(params, &sql, None, 1, schema)
                .await?;
        }
        self.inner
            .execute_read_only_query(params, query, limit, page, schema)
            .await
    }

    async fn get_databases(&self, _: &Params) -> Result<Vec<String>, String> {
        Err(NOT_USED.into())
    }

    async fn get_schemas(&self, _: &Params) -> Result<Vec<String>, String> {
        Err(NOT_USED.into())
    }

    async fn get_tables(&self, _: &Params, _: Schema<'_>) -> Result<Vec<TableInfo>, String> {
        Err(NOT_USED.into())
    }

    async fn get_foreign_keys(
        &self,
        _: &Params,
        _: &str,
        _: Schema<'_>,
    ) -> Result<Vec<ForeignKey>, String> {
        Err(NOT_USED.into())
    }

    async fn get_indexes(&self, _: &Params, _: &str, _: Schema<'_>) -> Result<Vec<Index>, String> {
        Err(NOT_USED.into())
    }

    async fn get_views(&self, _: &Params, _: Schema<'_>) -> Result<Vec<ViewInfo>, String> {
        Err(NOT_USED.into())
    }

    async fn get_view_definition(
        &self,
        _: &Params,
        _: &str,
        _: Schema<'_>,
    ) -> Result<String, String> {
        Err(NOT_USED.into())
    }

    async fn get_view_columns(
        &self,
        _: &Params,
        _: &str,
        _: Schema<'_>,
    ) -> Result<Vec<TableColumn>, String> {
        Err(NOT_USED.into())
    }

    async fn create_view(&self, _: &Params, _: &str, _: &str, _: Schema<'_>) -> Result<(), String> {
        Err(NOT_USED.into())
    }

    async fn alter_view(&self, _: &Params, _: &str, _: &str, _: Schema<'_>) -> Result<(), String> {
        Err(NOT_USED.into())
    }

    async fn drop_view(&self, _: &Params, _: &str, _: Schema<'_>) -> Result<(), String> {
        Err(NOT_USED.into())
    }

    async fn get_routines(&self, _: &Params, _: Schema<'_>) -> Result<Vec<RoutineInfo>, String> {
        Err(NOT_USED.into())
    }

    async fn get_routine_parameters(
        &self,
        _: &Params,
        _: &str,
        _: Schema<'_>,
        _: Option<&str>,
    ) -> Result<Vec<RoutineParameter>, String> {
        Err(NOT_USED.into())
    }

    async fn get_routine_definition(
        &self,
        _: &Params,
        _: &str,
        _: &str,
        _: Schema<'_>,
        _: Option<&str>,
    ) -> Result<String, String> {
        Err(NOT_USED.into())
    }

    async fn insert_record(
        &self,
        _: &Params,
        _: &str,
        _: Record,
        _: Schema<'_>,
        _: u64,
    ) -> Result<u64, String> {
        Err(NOT_USED.into())
    }

    async fn update_record(
        &self,
        _: &Params,
        _: &str,
        _: &Record,
        _: &str,
        _: Value,
        _: Schema<'_>,
        _: u64,
    ) -> Result<u64, String> {
        Err(NOT_USED.into())
    }

    async fn delete_record(
        &self,
        _: &Params,
        _: &str,
        _: &Record,
        _: Schema<'_>,
    ) -> Result<u64, String> {
        Err(NOT_USED.into())
    }

    async fn get_schema_snapshot(
        &self,
        _: &Params,
        _: Schema<'_>,
    ) -> Result<Vec<TableSchema>, String> {
        Err(NOT_USED.into())
    }

    async fn get_all_columns_batch(
        &self,
        _: &Params,
        _: Schema<'_>,
    ) -> Result<HashMap<String, Vec<TableColumn>>, String> {
        Err(NOT_USED.into())
    }

    async fn get_all_foreign_keys_batch(
        &self,
        params: &Params,
        schema: Schema<'_>,
    ) -> Result<HashMap<String, Vec<ForeignKey>>, String> {
        if self.no_foreign_keys {
            return Err(NOT_USED.into());
        }
        self.inner.get_all_foreign_keys_batch(params, schema).await
    }
}
