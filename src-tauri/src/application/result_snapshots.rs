//! Bounded in-memory snapshots of read results, served in pages.
//!
//! A [`ResultSnapshot`] is the rows of one execution cut into fixed pages. A
//! [`SnapshotStore`] keeps snapshots behind opaque handles until they expire,
//! are closed, or have to make room for newer ones. Neither knows who asks:
//! the caller stores what it needs to check access again as the snapshot's
//! source, and checks it before serving a page.

use crate::models::QueryResult;
use serde::Serialize;
use serde_json::Value;
use std::collections::VecDeque;
use std::mem::size_of;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use uuid::Uuid;

mod measure;
#[cfg(test)]
mod tests;

/// Kept free on each page for the fields around the rows.
const ENVELOPE_BYTES: usize = 1024;
/// Text around the name of a skipped row's largest column.
const SKIPPED_ROW_BYTES: usize = 160;
/// Indent of an entry in a top-level list of the page.
const ROW_INDENT: usize = 4;
/// Ended handles remembered to tell the client why one stopped working.
const MAX_ENDED_HANDLES: usize = 64;

#[derive(Clone, Copy, Debug)]
pub struct CaptureLimits {
    /// Rows the caller asked for. Read one more from the driver, so that a
    /// result with exactly this many rows is not mistaken for a cut-off one.
    pub rows: usize,
    pub page_rows: usize,
    /// Text of one page, as encoded for the client.
    pub page_bytes: usize,
    /// Memory the rows and the page index may occupy.
    pub retained_bytes: usize,
}

/// Why a snapshot ends before the result does.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Truncation {
    /// The caller's row limit.
    Limit,
    /// The memory allowed for one snapshot.
    SnapshotSize,
    /// The driver returned fewer rows than asked and reported more.
    Driver,
}

/// A row too large for any page. It is reported in place and not kept.
#[derive(Debug, Serialize)]
pub struct SkippedRow {
    /// Position in the snapshot, starting at 1.
    pub row: usize,
    pub bytes: usize,
    pub largest_column: Option<String>,
}

enum CapturedRow {
    Kept(Vec<Value>),
    Skipped(SkippedRow),
}

/// The column names alone would fill a large part of every page.
#[derive(Debug, Eq, PartialEq)]
pub struct TooManyColumns;

pub struct ResultSnapshot {
    columns: Vec<String>,
    rows: Box<[CapturedRow]>,
    /// Index of the first row of each page. Fixed at capture, so a page never
    /// changes between requests.
    page_starts: Box<[usize]>,
    truncated_by: Option<Truncation>,
    omitted_result_sets: usize,
    retained_bytes: usize,
}

#[derive(Debug, Serialize)]
pub struct ResultPage<'a> {
    pub page: usize,
    pub total_pages: usize,
    /// Position of the page's first row in the snapshot, starting at 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_row: Option<usize>,
    /// Rows in the whole snapshot.
    pub snapshot_rows: usize,
    pub has_more: bool,
    /// This is the last page and nothing was cut off after it.
    pub end_of_results: bool,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated_by: Option<Truncation>,
    /// Further result sets of the same statement, which are not paged.
    #[serde(skip_serializing_if = "is_zero")]
    pub omitted_result_sets: usize,
    pub columns: &'a [String],
    pub rows: Vec<&'a [Value]>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped_rows: Vec<&'a SkippedRow>,
}

fn is_zero(count: &usize) -> bool {
    *count == 0
}

impl ResultSnapshot {
    pub fn capture(result: QueryResult, limits: &CaptureLimits) -> Result<Self, TooManyColumns> {
        let columns_bytes: usize = result
            .columns
            .iter()
            .map(|name| ROW_INDENT + 2 + measure::string_bytes(name))
            .sum();
        if columns_bytes > limits.page_bytes / 4 {
            return Err(TooManyColumns);
        }
        let page_budget = limits
            .page_bytes
            .saturating_sub(ENVELOPE_BYTES + columns_bytes);

        let driver_has_more =
            result.truncated || result.pagination.is_some_and(|page| page.has_more);
        let mut truncated_by = if result.rows.len() > limits.rows {
            Some(Truncation::Limit)
        } else {
            driver_has_more.then_some(Truncation::Driver)
        };

        let mut rows = Vec::new();
        let mut page_starts = vec![0];
        let mut retained_bytes = size_of::<usize>();
        let (mut page_rows, mut page_text) = (0, 0);
        for (index, row) in result.rows.into_iter().take(limits.rows).enumerate() {
            let mut text = ROW_INDENT + 2 + measure::array_bytes(&row, ROW_INDENT);
            let row = if text > page_budget {
                let skipped = skip_row(index, &row, text, &result.columns);
                let name = skipped.largest_column.as_deref().unwrap_or_default();
                text = SKIPPED_ROW_BYTES + measure::string_bytes(name);
                CapturedRow::Skipped(skipped)
            } else {
                CapturedRow::Kept(row)
            };

            let starts_page = page_rows == limits.page_rows || page_text + text > page_budget;
            let index_bytes = if starts_page { size_of::<usize>() } else { 0 };
            let retained = row.retained_bytes() + index_bytes;
            if retained_bytes + retained > limits.retained_bytes {
                truncated_by = Some(Truncation::SnapshotSize);
                break;
            }
            if starts_page {
                page_starts.push(index);
                (page_rows, page_text) = (0, 0);
            }
            retained_bytes += retained;
            page_rows += 1;
            page_text += text;
            rows.push(row);
        }

        Ok(Self {
            columns: result.columns,
            // Boxed to drop the spare capacity, which is not in `retained_bytes`.
            rows: rows.into_boxed_slice(),
            page_starts: page_starts.into_boxed_slice(),
            truncated_by,
            omitted_result_sets: result.additional_results.map_or(0, |sets| sets.len()),
            retained_bytes,
        })
    }

    pub fn total_pages(&self) -> usize {
        self.page_starts.len()
    }

    /// The page with this number, starting at 1. An empty result has one page.
    pub fn page(&self, number: usize) -> Option<ResultPage<'_>> {
        let index = number.checked_sub(1)?;
        let start = *self.page_starts.get(index)?;
        let next = self.page_starts.get(index + 1).copied();
        let mut rows = Vec::new();
        let mut skipped_rows = Vec::new();
        for row in &self.rows[start..next.unwrap_or(self.rows.len())] {
            match row {
                CapturedRow::Kept(row) => rows.push(row.as_slice()),
                CapturedRow::Skipped(row) => skipped_rows.push(row),
            }
        }
        Some(ResultPage {
            page: number,
            total_pages: self.total_pages(),
            first_row: (!self.rows.is_empty()).then_some(start + 1),
            snapshot_rows: self.rows.len(),
            has_more: next.is_some(),
            end_of_results: next.is_none() && self.truncated_by.is_none(),
            truncated: self.truncated_by.is_some(),
            truncated_by: self.truncated_by,
            omitted_result_sets: self.omitted_result_sets,
            columns: &self.columns,
            rows,
            skipped_rows,
        })
    }
}

impl CapturedRow {
    fn retained_bytes(&self) -> usize {
        size_of::<Self>()
            + match self {
                Self::Kept(row) => measure::heap_bytes(row),
                Self::Skipped(row) => row.largest_column.as_ref().map_or(0, String::capacity),
            }
    }
}

fn skip_row(index: usize, row: &[Value], bytes: usize, columns: &[String]) -> SkippedRow {
    let largest = row
        .iter()
        .enumerate()
        .max_by_key(|(_, value)| measure::text_bytes(value, ROW_INDENT + 2));
    SkippedRow {
        row: index + 1,
        bytes,
        largest_column: largest.and_then(|(column, _)| columns.get(column).cloned()),
    }
}

#[derive(Clone, Copy, Debug)]
pub struct StoreLimits {
    pub snapshots: usize,
    /// Memory of all snapshots together.
    pub retained_bytes: usize,
    /// Counted from the execution. Reading pages does not extend it.
    pub lifetime: Duration,
}

/// What happened to a snapshot that is gone.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Ended {
    Expired,
    Closed,
    /// Dropped to make room for a newer one.
    Evicted,
    /// The caller may no longer read its source.
    Revoked,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HandleError {
    Unknown,
    Ended(Ended),
}

/// A snapshot in the store, with what the caller stored next to it.
#[derive(Clone)]
pub struct HeldSnapshot<S> {
    pub source: S,
    pub snapshot: Arc<ResultSnapshot>,
    expires_at: Instant,
}

impl<S> HeldSnapshot<S> {
    pub fn expires_in(&self) -> Duration {
        self.expires_at.saturating_duration_since(Instant::now())
    }
}

/// Handles are random and only known to the store that issued them.
pub struct SnapshotStore<S> {
    limits: StoreLimits,
    state: Arc<Mutex<State<S>>>,
}

struct State<S> {
    /// Oldest first, which is also the order they expire in.
    held: VecDeque<(Uuid, HeldSnapshot<S>)>,
    ended: VecDeque<(Uuid, Ended)>,
    /// Whether [`release_expired`] is running.
    releasing: bool,
}

impl<S: Clone + Send + 'static> SnapshotStore<S> {
    pub fn new(limits: StoreLimits) -> Self {
        Self {
            limits,
            state: Arc::new(Mutex::new(State {
                held: VecDeque::new(),
                ended: VecDeque::new(),
                releasing: false,
            })),
        }
    }

    /// Keeps `snapshot` and returns its handle, dropping the oldest snapshots
    /// when there is no room. Must be called from a Tokio runtime, which
    /// releases the snapshot when it expires even if no request ever follows.
    pub fn insert(&self, source: S, snapshot: ResultSnapshot) -> (Uuid, HeldSnapshot<S>) {
        let handle = Uuid::new_v4();
        let now = Instant::now();
        let held = HeldSnapshot {
            source,
            snapshot: Arc::new(snapshot),
            expires_at: now + self.limits.lifetime,
        };

        let mut state = lock(&self.state);
        state.expire(now);
        let allowed = self
            .limits
            .retained_bytes
            .saturating_sub(held.snapshot.retained_bytes);
        while state.held.len() >= self.limits.snapshots || state.retained_bytes() > allowed {
            if !state.end_oldest(Ended::Evicted) {
                break;
            }
        }
        state.held.push_back((handle, held.clone()));
        if !state.releasing {
            state.releasing = true;
            tokio::spawn(release_expired(self.state.clone()));
        }
        (handle, held)
    }

    pub fn get(&self, handle: Uuid) -> Result<HeldSnapshot<S>, HandleError> {
        let mut state = lock(&self.state);
        state.expire(Instant::now());
        let index = state.position(handle)?;
        Ok(state.held[index].1.clone())
    }

    /// Releases the snapshot. Later requests for the handle get `reason`.
    pub fn end(&self, handle: Uuid, reason: Ended) -> Result<HeldSnapshot<S>, HandleError> {
        let mut state = lock(&self.state);
        state.expire(Instant::now());
        let index = state.position(handle)?;
        let (_, held) = state.held.remove(index).ok_or(HandleError::Unknown)?;
        state.remember(handle, reason);
        Ok(held)
    }

    /// Releases everything and forgets every handle.
    pub fn clear(&self) {
        let mut state = lock(&self.state);
        state.held.clear();
        state.ended.clear();
    }
}

impl<S> State<S> {
    fn retained_bytes(&self) -> usize {
        self.held
            .iter()
            .map(|(_, held)| held.snapshot.retained_bytes)
            .sum()
    }

    fn position(&self, handle: Uuid) -> Result<usize, HandleError> {
        if let Some(index) = self.held.iter().position(|(id, _)| *id == handle) {
            return Ok(index);
        }
        match self.ended.iter().find(|(id, _)| *id == handle) {
            Some((_, reason)) => Err(HandleError::Ended(*reason)),
            None => Err(HandleError::Unknown),
        }
    }

    fn expire(&mut self, now: Instant) {
        while self
            .held
            .front()
            .is_some_and(|(_, held)| held.expires_at <= now)
        {
            self.end_oldest(Ended::Expired);
        }
    }

    fn end_oldest(&mut self, reason: Ended) -> bool {
        let Some((handle, _)) = self.held.pop_front() else {
            return false;
        };
        self.remember(handle, reason);
        true
    }

    fn remember(&mut self, handle: Uuid, reason: Ended) {
        if self.ended.len() == MAX_ENDED_HANDLES {
            self.ended.pop_front();
        }
        self.ended.push_back((handle, reason));
    }
}

/// Releases snapshots as they expire and stops once none is left.
async fn release_expired<S>(state: Arc<Mutex<State<S>>>) {
    loop {
        let next = {
            let mut state = lock(&state);
            state.expire(Instant::now());
            match state.held.front() {
                Some((_, held)) => held.expires_at,
                None => {
                    state.releasing = false;
                    return;
                }
            }
        };
        tokio::time::sleep_until(next.into()).await;
    }
}

fn lock<S>(state: &Mutex<State<S>>) -> MutexGuard<'_, State<S>> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}
