//! Matches the rows of two tables by key, as they arrive.
//!
//! Both sides are read at the same time and joined through a hash of the
//! canonical key, so the result doesn't depend on how either server sorts:
//! two collations can order the same keys differently. A row waits in memory
//! only until its match arrives. Read in key order, matches arrive close
//! together, and only the differences and one small hash per row are kept.

use super::model::{CompareCounts, CompareOptions, DiffKind};
use super::rules::Rule;
use super::value::{same_in_part, write_canonical, Cell};
use std::cmp::Ordering;
use std::collections::hash_map::RandomState;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::hash::BuildHasher;

pub type Row = Box<[Cell]>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Source,
    Target,
}

impl Side {
    pub fn other(self) -> Self {
        match self {
            Self::Source => Self::Target,
            Self::Target => Self::Source,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Target => "target",
        }
    }
}

#[derive(Clone, Debug)]
pub struct EngineColumn {
    pub rule: Rule,
    pub is_key: bool,
    pub ignored: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Rows of one side. More stops the comparison.
    pub rows: u64,
    /// Memory for the rows waiting for a match and the kept differences.
    pub bytes: usize,
    /// Differences kept for display and for the script. The rest is counted.
    pub differences: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            rows: 5_000_000,
            bytes: 512 * 1024 * 1024,
            differences: 200_000,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EngineError {
    TooManyRows(Side),
    TooMuchMemory,
}

impl EngineError {
    pub fn message(&self, limits: &Limits) -> String {
        match self {
            Self::TooManyRows(side) => format!(
                "The {} table has more than {} rows to compare. Add a filter to compare a part of it",
                side.label(),
                limits.rows
            ),
            Self::TooMuchMemory => format!(
                "Too much to keep in memory: more than {} MB of rows have no match yet or differ. \
                 Add a filter to compare a part of the tables",
                limits.bytes / (1024 * 1024)
            ),
        }
    }
}

/// One difference. `changed` holds the positions of the columns that differ.
#[derive(Clone, Debug, PartialEq)]
pub struct DiffRow {
    pub kind: DiffKind,
    pub source: Option<Row>,
    pub target: Option<Row>,
    pub changed: Box<[u32]>,
}

impl DiffRow {
    /// The side a key is read from: the target when it has the row.
    pub fn key_row(&self) -> &[Cell] {
        self.target
            .as_deref()
            .or(self.source.as_deref())
            .unwrap_or_default()
    }

    /// Memory the difference occupies.
    pub fn size(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.source.as_deref().map_or(0, row_size)
            + self.target.as_deref().map_or(0, row_size)
            + self.changed.len() * 4
    }
}

fn row_size(row: &[Cell]) -> usize {
    row.iter().map(Cell::size).sum()
}

#[derive(Default)]
struct SideState {
    rows: u64,
    null_keys: u64,
    /// Rows without a match so far, by key.
    pending: HashMap<u128, Row>,
    /// Memory of those rows.
    pending_bytes: usize,
    /// Every key met, to notice one that comes back.
    seen: HashSet<u128>,
    /// The first of them and a later one, which a search has to find.
    known: Option<(Vec<Cell>, Vec<Cell>)>,
    /// Differing keys met when the table was asked for them again.
    met: HashSet<u128>,
}

impl SideState {
    fn take(&mut self, key: u128) -> Option<Row> {
        let row = self.pending.remove(&key)?;
        self.pending_bytes -= row_size(&row);
        Some(row)
    }
}

struct Kept {
    key: u128,
    row: DiffRow,
}

/// Where a key to look up is.
#[derive(Clone, Copy, Debug)]
pub enum KeyAt {
    /// On a row of this side, without a match.
    Waiting(Side, u128),
    /// On a kept difference.
    Kept(usize),
}

/// Why a table is asked for its keys again.
#[derive(Clone, Copy, Debug)]
pub struct Again {
    /// It was read with a filter, and this time isn't.
    pub filtered: bool,
    /// A key that comes back twice belongs to a row that wasn't read.
    pub repeated: bool,
}

#[derive(Debug, PartialEq)]
pub struct Outcome {
    pub counts: CompareCounts,
    /// Sorted by key.
    pub rows: Vec<DiffRow>,
    pub duplicate_sample: Option<Vec<Cell>>,
    /// Columns with values called equal from a part of them.
    pub equal_in_part: BTreeSet<usize>,
    /// Columns with values the driver may have changed.
    pub inexact: BTreeSet<usize>,
    /// Rows may have been matched wrongly, or be missing by mistake. Nothing
    /// may be written from this result.
    pub uncertain: bool,
}

pub struct Engine {
    columns: Vec<EngineColumn>,
    key: Vec<usize>,
    options: CompareOptions,
    limits: Limits,
    hashers: (RandomState, RandomState),
    source: SideState,
    target: SideState,
    kept: Vec<Kept>,
    /// Keys whose rows differ, the ones past the limit of `kept` included.
    differing: HashSet<u128>,
    /// Memory of the kept differences.
    bytes: usize,
    /// Keys more than one row of a side has. They match nothing for sure.
    duplicates: HashSet<u128>,
    duplicate_sample: Option<Vec<Cell>>,
    equal_in_part: BTreeSet<usize>,
    inexact: BTreeSet<usize>,
    identical: u64,
    outside_filter: u64,
    skipped: u64,
    uncertain: bool,
    scratch: (Vec<u8>, Vec<u8>),
}

impl Engine {
    pub fn new(columns: Vec<EngineColumn>, options: CompareOptions, limits: Limits) -> Self {
        let key = columns
            .iter()
            .enumerate()
            .filter(|(_, column)| column.is_key)
            .map(|(index, _)| index)
            .collect();
        Self {
            columns,
            key,
            options,
            limits,
            hashers: (RandomState::new(), RandomState::new()),
            source: SideState::default(),
            target: SideState::default(),
            kept: Vec::new(),
            differing: HashSet::new(),
            bytes: 0,
            duplicates: HashSet::new(),
            duplicate_sample: None,
            equal_in_part: BTreeSet::new(),
            inexact: BTreeSet::new(),
            identical: 0,
            outside_filter: 0,
            skipped: 0,
            uncertain: false,
            scratch: (Vec::new(), Vec::new()),
        }
    }

    pub fn rows(&self, side: Side) -> u64 {
        self.side(side).rows
    }

    /// Differences found so far, not counting rows still without a match.
    pub fn differences(&self) -> u64 {
        self.differing.len() as u64
    }

    /// Memory of the rows of `side` that wait for a match.
    pub fn waiting_bytes(&self, side: Side) -> usize {
        self.side(side).pending_bytes
    }

    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    fn side(&self, side: Side) -> &SideState {
        match side {
            Side::Source => &self.source,
            Side::Target => &self.target,
        }
    }

    fn side_mut(&mut self, side: Side) -> &mut SideState {
        match side {
            Side::Source => &mut self.source,
            Side::Target => &mut self.target,
        }
    }

    /// The hash a key is matched by. `None` when it holds a `NULL`: in SQL
    /// that key equals nothing, not even itself.
    ///
    /// 128 bits of two independently seeded hashes: with five million rows a
    /// side, two keys share one with a chance below 1 in 10^24.
    fn key_hash<'a>(&mut self, key: impl Iterator<Item = (Rule, &'a Cell)>) -> Option<u128> {
        self.scratch.0.clear();
        for (rule, cell) in key {
            if cell.is_null() {
                return None;
            }
            write_canonical(cell, rule, self.options, &mut self.scratch.0);
        }
        let high = self.hashers.0.hash_one(&self.scratch.0);
        let low = self.hashers.1.hash_one(&self.scratch.0);
        Some(u128::from(high) << 64 | u128::from(low))
    }

    pub fn push(&mut self, side: Side, row: Row) -> Result<(), EngineError> {
        let limit = self.limits.rows;
        let state = self.side_mut(side);
        state.rows += 1;
        if state.rows > limit {
            return Err(EngineError::TooManyRows(side));
        }
        for (index, cell) in row.iter().enumerate() {
            if matches!(cell, Cell::Inexact(_)) {
                self.inexact.insert(index);
            }
        }
        let key: Vec<(Rule, usize)> = self
            .key
            .iter()
            .map(|&index| (self.columns[index].rule, index))
            .collect();
        // A key that isn't the one in the table can match the wrong row, and
        // leaves the right one without a match.
        self.uncertain |= key.iter().any(|&(_, index)| !is_certain(&row[index]));
        let Some(hash) = self.key_hash(key.iter().map(|&(rule, index)| (rule, &row[index]))) else {
            self.side_mut(side).null_keys += 1;
            return Ok(());
        };
        let cells = || -> Vec<Cell> { key.iter().map(|&(_, index)| row[index].clone()).collect() };
        let state = self.side_mut(side);
        match &mut state.known {
            Some((_, later)) if state.rows % 512 == 0 => *later = cells(),
            Some(_) => {}
            known => *known = Some((cells(), cells())),
        }
        if !self.side_mut(side).seen.insert(hash) {
            let key = || key.iter().map(|&(_, index)| row[index].clone()).collect();
            self.duplicate(side, hash, key);
            return Ok(());
        }
        if self.duplicates.contains(&hash) {
            return Ok(());
        }
        match self.side_mut(side.other()).take(hash) {
            Some(other) => {
                let (source, target) = match side {
                    Side::Source => (row, other),
                    Side::Target => (other, row),
                };
                self.compare(hash, source, target);
            }
            None => {
                let state = self.side_mut(side);
                state.pending_bytes += row_size(&row);
                state.pending.insert(hash, row);
            }
        }
        if self.bytes + self.source.pending_bytes + self.target.pending_bytes > self.limits.bytes {
            return Err(EngineError::TooMuchMemory);
        }
        Ok(())
    }

    /// A key came back on one side: which of its rows would match is
    /// anyone's guess, and an `UPDATE` by that key would change them all. It
    /// is taken out of the result, whatever was decided before.
    fn duplicate(&mut self, side: Side, hash: u128, key: impl FnOnce() -> Vec<Cell>) {
        if !self.duplicates.insert(hash) {
            return;
        }
        if self.duplicate_sample.is_none() {
            self.duplicate_sample = Some(key());
        }
        if self.side_mut(side).take(hash).is_none() && !self.differing.remove(&hash) {
            // It had matched, and wasn't a difference.
            self.identical -= 1;
        }
        // A kept difference is dropped in `finish`: removing it here would
        // shift every row after it.
    }

    fn compare(&mut self, key: u128, source: Row, target: Row) {
        let mut changed = Vec::new();
        for (index, column) in self.columns.iter().enumerate() {
            if column.is_key || column.ignored {
                continue;
            }
            if let (Cell::Partial(_), _) | (_, Cell::Partial(_)) = (&source[index], &target[index])
            {
                if same_in_part(&source[index], &target[index]) {
                    self.equal_in_part.insert(index);
                } else {
                    changed.push(index as u32);
                }
                continue;
            }
            if source[index] == target[index] {
                continue;
            }
            self.scratch.0.clear();
            self.scratch.1.clear();
            write_canonical(
                &source[index],
                column.rule,
                self.options,
                &mut self.scratch.0,
            );
            write_canonical(
                &target[index],
                column.rule,
                self.options,
                &mut self.scratch.1,
            );
            if self.scratch.0 != self.scratch.1 {
                changed.push(index as u32);
            }
        }
        if changed.is_empty() {
            self.identical += 1;
            return;
        }
        let row = DiffRow {
            kind: DiffKind::Update,
            source: Some(source),
            target: Some(target),
            changed: changed.into(),
        };
        self.differing.insert(key);
        if self.kept.len() >= self.limits.differences {
            return;
        }
        self.bytes += row.size();
        self.kept.push(Kept { key, row });
    }

    /// Whether `side` has rows without a match. Those may exist on the other
    /// side after all: outside its filter, or on none of its pages.
    pub fn has_unmatched(&self, side: Side) -> bool {
        !self.side(side).pending.is_empty()
    }

    /// Whether every row was matched by a key known to be right.
    pub fn is_certain(&self) -> bool {
        !self.uncertain
    }

    /// Nothing may be written from this result: see [`Outcome::uncertain`].
    pub fn doubt(&mut self) {
        self.uncertain = true;
    }

    /// Two keys the table of `side` had when it was read.
    pub fn known_keys(&self, side: Side) -> Option<&(Vec<Cell>, Vec<Cell>)> {
        self.side(side).known.as_ref()
    }

    /// The keys to look up in the table of `side`: with `missing`, those of the
    /// rows it doesn't seem to have; with `repeated`, those of its own rows that
    /// differ or have no match.
    pub fn keys_to_look_up(&self, side: Side, missing: bool, repeated: bool) -> Vec<KeyAt> {
        let waiting = |side: Side, wanted: bool| {
            let keys = wanted.then(|| self.side(side).pending.keys());
            keys.into_iter()
                .flatten()
                .map(move |&key| KeyAt::Waiting(side, key))
        };
        // The differences past the limit of `kept` never reach a script.
        let kept = if repeated { self.kept.len() } else { 0 };
        waiting(side.other(), missing)
            .chain(waiting(side, repeated))
            .chain((0..kept).map(KeyAt::Kept))
            .collect()
    }

    /// The values of a key, as `side` has them if it has the row.
    pub fn key_at(&self, at: KeyAt, side: Side) -> Option<Vec<Cell>> {
        let row = match at {
            KeyAt::Waiting(side, key) => self.side(side).pending.get(&key)?,
            KeyAt::Kept(index) => {
                let row = &self.kept[index].row;
                match side {
                    Side::Source => row.source.as_ref()?,
                    Side::Target => row.target.as_ref()?,
                }
            }
        };
        Some(self.key.iter().map(|&index| row[index].clone()).collect())
    }

    /// A key of the table of `side`, which was asked for it again. `key` holds
    /// the values of the key columns alone, in column order.
    ///
    /// When the other side has an unmatched row with it, that row is taken out
    /// of the result: inserting it would fail, and deleting it would lose a
    /// row the source has. A row that would change is taken out too when its
    /// key comes back: a statement finds its row by the key, and would also
    /// change the one that wasn't read.
    pub fn read_again(&mut self, side: Side, key: &[Cell], again: Again) {
        if let Some(hash) = self.hash_again(key) {
            self.found_again(side, hash, key, again);
        }
    }

    /// The rows of the table of `side` that a search for `keys` found. It may
    /// have found more: the table's own `=` can ignore the case. Those are left
    /// to the search for their own key, or they would be met twice.
    pub fn looked_up(&mut self, side: Side, keys: &[Vec<Cell>], found: &[Row], again: Again) {
        let wanted: HashSet<u128> = keys.iter().filter_map(|key| self.hash_again(key)).collect();
        for key in found {
            if let Some(hash) = self.hash_again(key).filter(|hash| wanted.contains(hash)) {
                self.found_again(side, hash, key, again);
            }
        }
    }

    /// Whether `key` is among the rows a search found.
    pub fn is_among(&mut self, key: &[Cell], found: &[Row]) -> bool {
        let wanted = self.hash_again(key);
        wanted.is_some() && found.iter().any(|row| self.hash_again(row) == wanted)
    }

    fn hash_again(&mut self, key: &[Cell]) -> Option<u128> {
        self.uncertain |= !key.iter().all(is_certain);
        let rules: Vec<Rule> = self.key.iter().map(|&i| self.columns[i].rule).collect();
        self.key_hash(rules.into_iter().zip(key))
    }

    fn found_again(&mut self, side: Side, hash: u128, key: &[Cell], again: Again) {
        if self.side_mut(side.other()).take(hash).is_some() {
            match again.filtered {
                true => self.outside_filter += 1,
                false => self.skipped += 1,
            }
        }
        let changes = self.side(side).pending.contains_key(&hash) || self.differing.contains(&hash);
        if again.repeated && changes && !self.side_mut(side).met.insert(hash) {
            self.duplicate(side, hash, || key.to_vec());
        }
    }

    pub fn finish(mut self) -> Outcome {
        let mut counts = CompareCounts {
            source_rows: self.source.rows,
            target_rows: self.target.rows,
            identical: self.identical,
            update: self.differing.len() as u64,
            null_keys: self.source.null_keys + self.target.null_keys,
            duplicate_keys: self.duplicates.len() as u64,
            outside_filter: self.outside_filter,
            skipped: self.skipped,
            ..CompareCounts::default()
        };
        let duplicates = &self.duplicates;
        let mut rows: Vec<DiffRow> = self
            .kept
            .into_iter()
            .filter(|kept| !duplicates.contains(&kept.key))
            .map(|kept| kept.row)
            .collect();
        for (side, kind) in [
            (std::mem::take(&mut self.source), DiffKind::Insert),
            (std::mem::take(&mut self.target), DiffKind::Delete),
        ] {
            let count = side.pending.len() as u64;
            match kind {
                DiffKind::Insert => counts.insert = count,
                _ => counts.delete = count,
            }
            rows.extend(side.pending.into_values().map(|row| match kind {
                DiffKind::Insert => DiffRow {
                    kind,
                    source: Some(row),
                    target: None,
                    changed: Box::default(),
                },
                _ => DiffRow {
                    kind,
                    source: None,
                    target: Some(row),
                    changed: Box::default(),
                },
            }));
        }
        let key = self.key;
        rows.sort_by(|a, b| compare_keys(&key, a.key_row(), b.key_row()));
        rows.truncate(self.limits.differences);
        Outcome {
            counts,
            rows,
            duplicate_sample: self.duplicate_sample,
            equal_in_part: self.equal_in_part,
            inexact: self.inexact,
            uncertain: self.uncertain,
        }
    }
}

/// Whether this is the value in the table, whole.
fn is_certain(cell: &Cell) -> bool {
    !matches!(cell, Cell::Inexact(_) | Cell::Partial(_))
}

/// Display order: numbers by value, everything else by its content.
fn compare_keys(key: &[usize], a: &[Cell], b: &[Cell]) -> Ordering {
    key.iter()
        .map(|&index| SortKey::of(&a[index]).compare(&SortKey::of(&b[index])))
        .find(|order| order.is_ne())
        .unwrap_or(Ordering::Equal)
}

/// A total order over values of any type, which sorting requires.
enum SortKey<'a> {
    /// The integer part breaks the tie between integers that share a double.
    Number(f64, i128),
    Bool(bool),
    Text(&'a str),
    Bytes(&'a [u8]),
    Null,
}

impl<'a> SortKey<'a> {
    fn of(cell: &'a Cell) -> Self {
        match cell {
            Cell::Number(text) => match text.parse::<f64>() {
                Ok(value) => Self::Number(value, text.parse().unwrap_or(value as i128)),
                Err(_) => Self::Text(text),
            },
            Cell::Real(value) => Self::Number(*value, *value as i128),
            Cell::Bool(value) => Self::Bool(*value),
            Cell::Text(text) | Cell::Partial(text) => Self::Text(text),
            Cell::RawText(bytes) | Cell::Bytes(bytes) => Self::Bytes(bytes),
            Cell::Null => Self::Null,
            Cell::Inexact(cell) => Self::of(cell),
        }
    }

    fn rank(&self) -> u8 {
        match self {
            Self::Number(..) => 0,
            Self::Bool(_) => 1,
            Self::Text(_) => 2,
            Self::Bytes(_) => 3,
            Self::Null => 4,
        }
    }

    fn compare(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Number(a, a_int), Self::Number(b, b_int)) => {
                a.total_cmp(b).then_with(|| a_int.cmp(b_int))
            }
            (Self::Bool(a), Self::Bool(b)) => a.cmp(b),
            (Self::Text(a), Self::Text(b)) => a.cmp(b),
            (Self::Bytes(a), Self::Bytes(b)) => a.cmp(b),
            _ => self.rank().cmp(&other.rank()),
        }
    }
}
