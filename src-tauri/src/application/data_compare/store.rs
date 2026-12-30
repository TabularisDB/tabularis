//! Finished comparisons, kept in memory and served in pages, and the running
//! ones, to cancel them.

use crate::data_compare::engine::DiffRow;
use crate::data_compare::model::CompareRef;
use crate::data_compare::script::ScriptTarget;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Memory all kept comparisons may use together.
const MAX_BYTES: usize = 1024 * 1024 * 1024;
/// Comparisons one session may keep. The oldest go first.
const MAX_RESULTS: usize = 24;

pub const NOT_FOUND: &str = "This comparison is no longer in memory. Compare the tables again";

pub struct StoredCompare {
    /// What was compared. A request must name the same connections and
    /// databases.
    pub reference: CompareRef,
    pub rows: Vec<DiffRow>,
    /// `None` when no script can be written for the target.
    pub script: Option<ScriptTarget>,
}

impl StoredCompare {
    fn size(&self) -> usize {
        self.rows.iter().map(DiffRow::size).sum()
    }

    fn matches(&self, asked: &CompareRef) -> bool {
        let own = &self.reference;
        own.source_connection_id == asked.source_connection_id
            && own.source_database == asked.source_database
            && own.source_schema == asked.source_schema
            && own.target_connection_id == asked.target_connection_id
            && own.target_database == asked.target_database
            && own.target_schema == asked.target_schema
    }
}

struct Entry {
    session_id: Option<Uuid>,
    key: String,
    bytes: usize,
    compare: Arc<StoredCompare>,
}

#[derive(Default)]
pub struct CompareStore {
    running: Mutex<HashMap<String, CancellationToken>>,
    /// Oldest first.
    results: Mutex<VecDeque<Entry>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A browser session only ever reaches its own comparisons.
fn key(session_id: Option<Uuid>, compare_id: &str) -> String {
    format!("{}{compare_id}", prefix(session_id))
}

fn prefix(session_id: Option<Uuid>) -> String {
    match session_id {
        Some(session_id) => format!("web:{session_id}:"),
        None => "desktop:".to_string(),
    }
}

/// The result to drop next: the oldest of a session that keeps too many, or
/// else of the one that uses the most memory, so that nobody pushes out the
/// results of others. Never the newest of all.
fn one_too_many(results: &VecDeque<Entry>, max_bytes: usize, max_results: usize) -> Option<usize> {
    let mut sessions: HashMap<Option<Uuid>, (usize, usize)> = HashMap::new();
    for entry in results {
        let (count, bytes) = sessions.entry(entry.session_id).or_default();
        *count += 1;
        *bytes += entry.bytes;
    }
    let total: usize = results.iter().map(|entry| entry.bytes).sum();
    let mut older = results.iter().take(results.len() - 1);
    let crowded = older.position(|entry| sessions[&entry.session_id].0 > max_results);
    if crowded.is_some() || total <= max_bytes {
        return crowded;
    }
    let older = results.iter().enumerate().take(results.len() - 1);
    older
        .max_by_key(|(index, entry)| (sessions[&entry.session_id].1, std::cmp::Reverse(*index)))
        .map(|(index, _)| index)
}

/// Keeps a run cancellable. Dropping it, because the run ended or its caller
/// went away, cancels what is left.
pub struct Running {
    store: Arc<CompareStore>,
    session_id: Option<Uuid>,
    key: String,
    pub cancel: CancellationToken,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.cancel.cancel();
        lock(&self.store.running).remove(&self.key);
    }
}

impl CompareStore {
    pub fn start(
        self: &Arc<Self>,
        session_id: Option<Uuid>,
        compare_id: &str,
    ) -> Result<Running, String> {
        let key = key(session_id, compare_id);
        let cancel = CancellationToken::new();
        let mut running = lock(&self.running);
        if running.contains_key(&key) {
            return Err("A comparison with this id is already running".to_string());
        }
        running.insert(key.clone(), cancel.clone());
        Ok(Running {
            store: self.clone(),
            session_id,
            key,
            cancel,
        })
    }

    pub fn cancel(&self, session_id: Option<Uuid>, compare_id: &str) -> Result<(), String> {
        match lock(&self.running).get(&key(session_id, compare_id)) {
            Some(token) => {
                token.cancel();
                Ok(())
            }
            None => Err("No active comparison found".to_string()),
        }
    }

    /// Keeps the result of `running`, unless it was cancelled: its session may
    /// have ended, and nothing would release it. Returns whether it was kept.
    pub fn keep(&self, running: &Running, compare: StoredCompare) -> bool {
        self.keep_within(running, compare, MAX_BYTES, MAX_RESULTS)
    }

    pub(super) fn keep_within(
        &self,
        running: &Running,
        compare: StoredCompare,
        max_bytes: usize,
        max_results: usize,
    ) -> bool {
        let bytes = compare.size();
        let mut results = lock(&self.results);
        // Under the lock: `end_session` cancels first, then takes it.
        if running.cancel.is_cancelled() {
            return false;
        }
        results.retain(|entry| entry.key != running.key);
        results.push_back(Entry {
            session_id: running.session_id,
            key: running.key.clone(),
            bytes,
            compare: Arc::new(compare),
        });
        // The one just added always stays.
        while let Some(index) = one_too_many(&results, max_bytes, max_results) {
            results.remove(index);
        }
        true
    }

    pub fn get(
        &self,
        session_id: Option<Uuid>,
        asked: &CompareRef,
    ) -> Result<Arc<StoredCompare>, String> {
        let key = key(session_id, &asked.compare_id);
        lock(&self.results)
            .iter()
            .find(|entry| entry.key == key && entry.compare.matches(asked))
            .map(|entry| entry.compare.clone())
            .ok_or_else(|| NOT_FOUND.to_string())
    }

    /// Forgets a comparison. One that is gone already is fine.
    pub fn release(&self, session_id: Option<Uuid>, compare_id: &str) {
        let key = key(session_id, compare_id);
        lock(&self.results).retain(|entry| entry.key != key);
    }

    /// Cancels and forgets everything of a browser session that ended.
    pub fn end_session(&self, session_id: Uuid) {
        let prefix = prefix(Some(session_id));
        for (key, token) in lock(&self.running).iter() {
            if key.starts_with(&prefix) {
                token.cancel();
            }
        }
        lock(&self.results).retain(|entry| !entry.key.starts_with(&prefix));
    }
}
