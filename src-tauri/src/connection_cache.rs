use std::collections::HashMap;
use std::sync::Mutex;

use crate::models::SavedConnection;

pub enum CacheLookup {
    Hit(SavedConnection),
    Miss,
    Cold,
}

/// In-memory cache for saved connections, keyed by connection ID.
///
/// Uses `std::sync::Mutex` (not `tokio::sync::Mutex`) because all critical
/// sections are pure HashMap operations (nanoseconds) and are never held
/// across `.await` points.
///
/// Entries remember the `connections.json` write count they were read at, so
/// a write that forgot to [`ConnectionCache::invalidate`] (a background team
/// share sync has no handle on the cache) still turns the next lookup cold.
pub struct ConnectionCache {
    entries: Mutex<Option<Entries>>,
}

type Entries = (Option<Source>, HashMap<String, SavedConnection>);

/// The file cached entries were read from, and its write count at the time.
struct Source {
    path: std::path::PathBuf,
    generation: u64,
}

impl Default for ConnectionCache {
    fn default() -> Self {
        Self {
            entries: Mutex::new(None),
        }
    }
}

impl ConnectionCache {
    /// Atomically look up a connection by ID.
    /// Returns Cold when the cache has never been populated, Miss when it has
    /// been populated but the ID is absent, Hit when found.
    pub fn lookup(&self, id: &str) -> CacheLookup {
        let guard = self.entries.lock().unwrap();
        match guard.as_ref() {
            None => CacheLookup::Cold,
            Some((Some(source), _))
                if source.generation != crate::persistence::file_generation(&source.path) =>
            {
                CacheLookup::Cold
            }
            Some((_, map)) => match map.get(id) {
                Some(conn) => CacheLookup::Hit(conn.clone()),
                None => CacheLookup::Miss,
            },
        }
    }

    /// Fill the cache from a full connection list (called on Cold miss).
    pub fn populate(&self, connections: &[SavedConnection]) {
        self.fill(connections, None);
    }

    /// [`Self::populate`] from the file at `path`, given its write count read
    /// *before* the connections were loaded: a write landing in between makes
    /// the entries stale rather than cached for good.
    pub fn populate_from(
        &self,
        connections: &[SavedConnection],
        path: &std::path::Path,
        generation: u64,
    ) {
        self.fill(
            connections,
            Some(Source {
                path: path.to_path_buf(),
                generation,
            }),
        );
    }

    fn fill(&self, connections: &[SavedConnection], source: Option<Source>) {
        let map = connections
            .iter()
            .map(|c| (c.id.clone(), c.clone()))
            .collect();
        *self.entries.lock().unwrap() = Some((source, map));
    }

    /// Discard cached data. Must be called after any write to the connections file.
    pub fn invalidate(&self) {
        *self.entries.lock().unwrap() = None;
    }
}
