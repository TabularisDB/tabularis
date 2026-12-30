//! Requests and responses of the data compare commands.

use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// One comparison: the source is the reference, the target is what a script
/// changes. Columns are matched by name.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DataCompareRequest {
    pub source_connection_id: String,
    #[serde(default)]
    pub source_database: Option<String>,
    #[serde(default)]
    pub source_schema: Option<String>,
    pub source_table: String,
    /// Condition of a `WHERE` clause, without the keyword.
    #[serde(default)]
    pub source_filter: Option<String>,
    pub target_connection_id: String,
    #[serde(default)]
    pub target_database: Option<String>,
    #[serde(default)]
    pub target_schema: Option<String>,
    pub target_table: String,
    #[serde(default)]
    pub target_filter: Option<String>,
    /// Source names of the columns that identify a row. Empty means the
    /// suggested key.
    #[serde(default)]
    pub key_columns: Vec<String>,
    /// Source names of the columns whose differences don't count.
    #[serde(default)]
    pub ignored_columns: Vec<String>,
    #[serde(default)]
    pub options: CompareOptions,
    /// Chosen by the caller, to follow and cancel the run.
    #[serde(default)]
    pub compare_id: Option<String>,
}

impl DataCompareRequest {
    /// Names the comparison this request starts, before the databases it
    /// leaves out are known.
    pub fn reference(&self, compare_id: &str) -> CompareRef {
        CompareRef {
            compare_id: compare_id.to_string(),
            source_connection_id: self.source_connection_id.clone(),
            source_database: self.source_database.clone(),
            source_schema: self.source_schema.clone(),
            target_connection_id: self.target_connection_id.clone(),
            target_database: self.target_database.clone(),
            target_schema: self.target_schema.clone(),
        }
    }
}

/// How text is compared. They apply to text columns only, keys included.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct CompareOptions {
    pub ignore_case: bool,
    pub trim_whitespace: bool,
    /// `NULL` and an empty string count as the same value.
    pub empty_equals_null: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareIssue {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<String>,
}

impl CompareIssue {
    pub fn new(code: &'static str, column: Option<&str>) -> Self {
        Self {
            code,
            column: column.map(str::to_string),
        }
    }
}

/// A pair of columns with the same name on both sides.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparedColumn {
    pub source_name: String,
    pub target_name: String,
    pub source_type: String,
    pub target_type: String,
    /// Part of the comparison key.
    pub is_key: bool,
    /// Shown, but its differences don't count.
    pub ignored: bool,
    /// Can identify a row: not a float, JSON or a computed column.
    pub can_be_key: bool,
}

/// Whether a script can be written for the target.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ScriptSupport {
    Available,
    /// The script can be written, but this connection refuses to run it.
    ReadOnlyConnection,
    /// The driver never writes.
    ReadOnlyDriver,
    /// No statements are written for this SQL dialect yet.
    UnsupportedDialect,
    /// Rows may have been matched wrongly: the driver may have changed values
    /// of the key, or skipped rows that can't be looked up.
    UncertainKey,
}

impl ScriptSupport {
    pub fn can_write(self) -> bool {
        matches!(self, Self::Available | Self::ReadOnlyConnection)
    }
}

/// What a comparison would do, before it reads any row.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataComparePlan {
    pub columns: Vec<ComparedColumn>,
    pub source_only: Vec<String>,
    pub target_only: Vec<String>,
    /// Computed by the server on either side, so left out.
    pub generated: Vec<String>,
    /// Reasons not to start.
    pub issues: Vec<CompareIssue>,
    pub warnings: Vec<CompareIssue>,
    pub script: ScriptSupport,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DiffKind {
    /// Only in the source.
    Insert,
    /// In both, with other values.
    Update,
    /// Only in the target.
    Delete,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareCounts {
    pub source_rows: u64,
    pub target_rows: u64,
    pub identical: u64,
    pub insert: u64,
    pub update: u64,
    pub delete: u64,
    /// Rows whose key holds a `NULL`.
    pub null_keys: u64,
    /// Keys that more than one row of a side has.
    pub duplicate_keys: u64,
    /// Rows found on the other side, but outside its filter.
    pub outside_filter: u64,
    /// Rows found on the other side only when it was asked for their keys.
    pub skipped: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CompareStatus {
    Completed,
    Cancelled,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataCompareResult {
    /// What every later request for the result has to name.
    pub reference: CompareRef,
    pub status: CompareStatus,
    pub columns: Vec<ComparedColumn>,
    pub counts: CompareCounts,
    /// Differences kept for display and for the script. Fewer than the
    /// counts say when there were too many to keep.
    pub kept: u64,
    /// Of the kept differences, how many each column differs in, by position
    /// in `columns`.
    pub changed: Vec<u64>,
    /// Key of the first row a duplicated key was found on, for the message.
    pub duplicate_sample: Option<Vec<String>>,
    pub warnings: Vec<CompareIssue>,
    pub script: ScriptSupport,
    pub finished_at: chrono::DateTime<chrono::Utc>,
    pub duration_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct DataCompareProgress {
    pub compare_id: String,
    pub phase: ComparePhase,
    pub source_rows: u64,
    pub target_rows: u64,
    pub differences: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ComparePhase {
    Reading,
    /// Looking for one-sided rows outside the other side's filter, or on none
    /// of its pages.
    CheckingMissing,
}

/// Names a finished comparison. The connections are repeated so that access
/// to them is checked on every request, and must match the ones compared. The
/// databases are the ones that were read: a default can change afterwards, and
/// access to the new one says nothing about these rows.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompareRef {
    pub compare_id: String,
    pub source_connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_schema: Option<String>,
    pub target_connection_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_schema: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompareRowsRequest {
    pub compare: CompareRef,
    pub kinds: Vec<DiffKind>,
    pub offset: usize,
    pub limit: usize,
}

/// One value for display. Numbers are text, so no digit is lost in
/// JavaScript.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayValue {
    pub text: String,
    /// Only the beginning of the value.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub cut: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareRow {
    pub id: u32,
    pub kind: DiffKind,
    pub source: Option<Vec<Option<DisplayValue>>>,
    pub target: Option<Vec<Option<DisplayValue>>>,
    /// Positions of the columns that differ.
    pub changed: Vec<u32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareRowsPage {
    pub total: usize,
    pub rows: Vec<CompareRow>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompareRowRequest {
    pub compare: CompareRef,
    pub id: u32,
}

/// The rows of one kind that go into the script: all of them but `except`,
/// or none but `except`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KindSelection {
    pub all: bool,
    #[serde(default)]
    pub except: BTreeSet<u32>,
}

impl KindSelection {
    pub fn includes(&self, id: u32) -> bool {
        self.all != self.except.contains(&id)
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScriptSelection {
    #[serde(default)]
    pub insert: KindSelection,
    #[serde(default)]
    pub update: KindSelection,
    #[serde(default)]
    pub delete: KindSelection,
}

impl ScriptSelection {
    pub fn includes(&self, kind: DiffKind, id: u32) -> bool {
        match kind {
            DiffKind::Insert => self.insert.includes(id),
            DiffKind::Update => self.update.includes(id),
            DiffKind::Delete => self.delete.includes(id),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompareScriptRequest {
    pub compare: CompareRef,
    pub selection: ScriptSelection,
    /// Wrap the statements in one transaction.
    pub transaction: bool,
    /// Stop writing text after about this many bytes, for a preview. The
    /// counts always cover the whole script.
    #[serde(default)]
    pub max_bytes: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareScript {
    pub sql: String,
    pub deletes: u64,
    pub updates: u64,
    pub inserts: u64,
    /// Rows with a value that can't be written exactly in the target's SQL, and
    /// deletes that would change rows to keep.
    pub left_out: u64,
    pub total_bytes: usize,
    /// `sql` is only the beginning.
    pub cut: bool,
}
