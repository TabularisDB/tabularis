//! Team share: a copy of selected connections and their credentials kept on a
//! shared folder, encrypted with a master password the team agrees on.
//!
//! What it is for: a team that already shares a network folder wants to share
//! database connections — host, port, database, *and* the credentials —
//! without each member retyping them and without putting secrets in plain
//! text on the share.
//!
//! How it fits the rest of the app:
//!
//! - The vault file is the single source of truth for shared connections. See
//!   [`vault`] for its format and [`merge`] for the three-way merge.
//! - Shared records are materialized into the local files **without their
//!   secrets** and with `managed_by: "team-share"`, so every existing screen
//!   (the connection list, groups, tags) keeps working untouched.
//! - Core reaches the team share only through [`crate::managed`]: it asks
//!   [`TeamShareSource`] for credentials and tells it about local edits.
//! - The secrets live in memory only, for as long as the vault is unlocked.
//!   They are never written to the local files and never put in the OS
//!   keychain, so closing the app forgets them: the master password is asked
//!   again on the next launch.
//!
//! Concurrency: the unlocked secrets sit behind their own lock, which lookups
//! take for a map read and which is never held while the shared folder is
//! read or written. The share itself is touched only inside a sync, which runs
//! on a blocking thread, takes a lock file, reads, merges, writes when
//! something changed, and releases. Every local writer of the three connection
//! files holds the file's lock across its whole read-modify-write and bumps a
//! write count (see [`crate::persistence::file_generation`]); a
//! sync writes its result back only if no count moved since it read the files,
//! and merges again otherwise. A shared record missing from the local files is
//! only read as a deletion when this app deleted it (see [`LocalRemovals`]):
//! anything else that dropped it, such as another process writing a stale
//! copy, makes the next sync put it back rather than delete it for the team.
//!
//! Threat model, in short: whoever has the master password *and* read access
//! to the folder has every shared credential. There is no per-member access or
//! revocation — when someone leaves the team, change the master password (set
//! the share up again in a new vault) and rotate the credentials it held.
//! Deletions travel as tombstones that are kept for
//! [`merge::TOMBSTONE_RETENTION_DAYS`] days; a member who has not synced for
//! longer than that and still holds a deleted connection pushes it back.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant};

use once_cell::sync::Lazy;
use serde::Serialize;
use zeroize::Zeroizing;

use crate::application::tunnels::{with_k8s_profiles_exclusive, with_ssh_profiles_exclusive};
use crate::persistence;
use crate::runtime::RuntimeContext;

pub mod local;
mod membership;
pub mod merge;
pub mod secrets;
mod source;
pub mod vault;

#[cfg(test)]
mod tests;

use local::{is_team, LocalFiles, LocalRemovals, SecretMaps};
use merge::{MergeContext, MergeOutcome, TOMBSTONE_RETENTION_DAYS};
use vault::{VaultFile, VaultPayload};

pub use membership::{disable, set_connections_shared};
pub use secrets::{EntrySecrets, SshSecrets};
pub use source::TeamShareSource;

/// `managed_by` value of the records the team share owns.
pub const SOURCE_ID: &str = "team-share";

/// Event emitted after the local files were changed by a sync, so the
/// frontend reloads them.
pub const SYNCED_EVENT: &str = "team-share-synced";

/// Event emitted when something asked for a shared connection's credentials
/// while the vault was locked. The frontend opens the master-password prompt
/// on it, unless the user dismissed the prompt and has not asked for anything
/// since.
pub const LOCKED_EVENT: &str = "team-share-locked";

/// Event emitted when the share was set up, unlocked, locked or left, so every
/// screen showing its state refreshes.
pub const STATUS_EVENT: &str = "team-share-status";

/// Minimum gap between two [`LOCKED_EVENT`]s. Something resolving connections
/// in the background would otherwise fire one per lookup.
const LOCKED_PROMPT_INTERVAL: Duration = Duration::from_secs(5);

/// How many times a sync merges again when local edits keep landing while it
/// talks to the share, before giving up until the next change.
const SYNC_ATTEMPTS: usize = 3;

const LOCKED_MESSAGE: &str = "The team share is locked. Unlock it with the master password first.";

/// What an unlocked share exposes to the rest of the app.
///
/// Read on every lookup of a shared connection, so it sits behind its own lock
/// that is never held across share I/O.
struct Unlocked {
    secrets: SecretMaps,
    /// Bumped by every local write to `secrets` (a password typed in an edit
    /// form), so a sync can tell whether one landed while it ran.
    generation: u64,
    revision: u64,
    updated_at: String,
    updated_by: String,
    last_sync: Option<SyncReport>,
}

/// What a sync needs and nothing else reads: the master key and the merge base.
///
/// Wiped on drop — locking the vault, leaving the share or closing the app
/// must not leave the master key lying in freed memory.
pub(crate) struct Session {
    /// Derived once at unlock. Deriving it costs 64 MiB of Argon2, so it is
    /// not recomputed per sync.
    key: Zeroizing<[u8; 32]>,
    path: PathBuf,
    /// Payload of the last successful sync: the base of the three-way merge.
    base: VaultPayload,
}

/// Process-wide team share state. Holds no secrets until the vault is
/// unlocked.
#[derive(Default)]
pub struct TeamShareState {
    unlocked: RwLock<Option<Unlocked>>,
    /// Held for a whole sync, which may wait on a slow shared folder. Only
    /// sync paths take it, never a lookup. `unlocked` is only ever set to
    /// `Some` while this is held.
    session: Mutex<Option<Session>>,
    /// Shared records deleted here and not yet synced. Kept outside
    /// `unlocked` so a deletion made while the share is locked still goes out
    /// with the first sync after the unlock.
    removals: Mutex<LocalRemovals>,
    /// A background push is queued and has not started yet.
    push_queued: AtomicBool,
    last_locked_prompt: Mutex<Option<Instant>>,
}

impl TeamShareState {
    fn read(&self) -> RwLockReadGuard<'_, Option<Unlocked>> {
        self.unlocked.read().unwrap_or_else(PoisonError::into_inner)
    }

    fn write(&self) -> RwLockWriteGuard<'_, Option<Unlocked>> {
        self.unlocked
            .write()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn session(&self) -> MutexGuard<'_, Option<Session>> {
        self.session.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn removals(&self) -> MutexGuard<'_, LocalRemovals> {
        self.removals.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn is_unlocked(&self) -> bool {
        self.read().is_some()
    }
}

static STATE: Lazy<TeamShareState> = Lazy::new(TeamShareState::default);

/// The team share of this process.
///
/// ponytail: one share per process, matching the one config file it is
/// recorded in. Move it into `ApplicationState` if a process ever serves
/// several config directories.
pub fn state() -> &'static TeamShareState {
    &STATE
}

/// What a sync did, for the log and for the settings panel.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub pulled: usize,
    pub pushed: usize,
    pub conflicts: usize,
    pub removed: usize,
    pub revision: u64,
}

/// Snapshot handed to the settings panel and to the unlock gate.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamShareStatus {
    /// A vault path is recorded in the config.
    pub configured: bool,
    pub path: Option<String>,
    /// The vault file exists at that path.
    pub vault_exists: bool,
    pub unlocked: bool,
    pub revision: Option<u64>,
    pub updated_at: Option<String>,
    pub updated_by: Option<String>,
    /// Ids of the connections currently coming from the share.
    pub shared_connection_ids: Vec<String>,
    pub last_sync: Option<SyncReport>,
}

/// Why a sync failed, and whether it got as far as writing the vault. Once it
/// has, teammates may already hold what it wrote, so a caller must not undo
/// the local side of it (see [`membership`]).
#[derive(Debug)]
pub(crate) struct SyncFailure {
    pub message: String,
    pub vault_written: bool,
}

// ---------------------------------------------------------------------------
// Configuration and paths
// ---------------------------------------------------------------------------

/// Vault path recorded in `config.json`, if any.
pub fn configured_path(runtime: &RuntimeContext) -> Option<PathBuf> {
    crate::application::persistence::load_config(runtime)
        .team_share_path
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn set_configured_path(runtime: &RuntimeContext, path: Option<&Path>) -> Result<(), String> {
    crate::application::persistence::set_team_share_path(
        runtime,
        path.map(|p| p.to_string_lossy().into_owned()),
    )
}

/// The three local files a sync reads and writes.
pub(crate) struct LocalPaths {
    connections: PathBuf,
    ssh: PathBuf,
    k8s: PathBuf,
}

impl LocalPaths {
    pub(crate) fn new(runtime: &RuntimeContext) -> Self {
        let config_dir = runtime.paths.config_dir();
        Self {
            connections: runtime.paths.connections_file(),
            ssh: config_dir.join("ssh_connections.json"),
            k8s: config_dir.join("k8s_connections.json"),
        }
    }

    /// Run `work` with all three files locked, always in the same order as
    /// every other writer (connections, then SSH, then K8s).
    fn with_all_locked<T>(&self, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        persistence::with_connections_file_exclusive(|| {
            with_ssh_profiles_exclusive(|| with_k8s_profiles_exclusive(work))
        })
    }

    /// Read the three files. Call with [`Self::with_all_locked`] held.
    fn read_locked(&self) -> Result<LocalFiles, String> {
        Ok(LocalFiles {
            connections: persistence::read_connections_file(&self.connections)?,
            ssh: persistence::load_ssh_connections_file(&self.ssh)?,
            k8s: persistence::load_k8s_connections_file(&self.k8s)?,
        })
    }

    /// Write the three files. Call with [`Self::with_all_locked`] held.
    fn write_locked(&self, files: &LocalFiles) -> Result<(), String> {
        persistence::write_connections_file(&self.connections, &files.connections)?;
        persistence::write_ssh_connections_file(&self.ssh, &files.ssh)?;
        persistence::write_k8s_connections_file(&self.k8s, &files.k8s)
    }
}

fn base_cache_path(runtime: &RuntimeContext) -> PathBuf {
    runtime.paths.config_dir().join(vault::BASE_CACHE_FILENAME)
}

/// Persist the merge base for the next session. Best effort: a base that
/// could not be written only costs a redundant push next time.
fn write_base_cache(
    runtime: &RuntimeContext,
    key: &[u8; 32],
    revision: u64,
    payload: &VaultPayload,
) {
    let write = || -> Result<(), String> {
        let cache = vault::seal_base_cache(key, revision, payload)?;
        let json = serde_json::to_string_pretty(&cache).map_err(|e| e.to_string())?;
        persistence::write_private_file(&base_cache_path(runtime), json)
    };
    if let Err(e) = write() {
        log::warn!("[TeamShare] Could not cache the merge base: {e}");
    }
}

fn emit(runtime: &RuntimeContext, event: &str, payload: impl Serialize) {
    match serde_json::to_value(payload) {
        Ok(value) => {
            if let Err(e) = runtime.events.emit(event, value) {
                log::warn!("[TeamShare] Could not emit {event}: {e}");
            }
        }
        Err(e) => log::warn!("[TeamShare] Could not serialize {event}: {e}"),
    }
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

fn merge_context() -> MergeContext {
    let cutoff = chrono::Utc::now() - chrono::Duration::days(TOMBSTONE_RETENTION_DAYS);
    MergeContext {
        now: vault::now_timestamp(),
        actor: vault::current_actor(),
        tombstone_cutoff: cutoff.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    }
}

/// The local state a sync starts from, with the write counts it was read at.
struct Snapshot {
    files: LocalFiles,
    file_generations: [u64; 3],
    secret_generation: u64,
    removals: LocalRemovals,
    local: VaultPayload,
}

impl LocalPaths {
    fn generations(&self) -> [u64; 3] {
        [
            persistence::file_generation(&self.connections),
            persistence::file_generation(&self.ssh),
            persistence::file_generation(&self.k8s),
        ]
    }
}

fn take_snapshot(
    paths: &LocalPaths,
    state: &TeamShareState,
    base: &VaultPayload,
) -> Result<Snapshot, String> {
    // Read under the locks, so the counts recorded are the ones the content
    // belongs to.
    let (files, file_generations) =
        paths.with_all_locked(|| Ok((paths.read_locked()?, paths.generations())))?;
    let (secrets, secret_generation) = {
        let unlocked = state.read();
        let open = unlocked.as_ref().ok_or(LOCKED_MESSAGE)?;
        (open.secrets.clone(), open.generation)
    };
    let removals = state.removals().clone();
    let local = local::build_payload(&files, &secrets, base, &removals);
    Ok(Snapshot {
        files,
        file_generations,
        secret_generation,
        removals,
        local,
    })
}

/// What the share looked like after the read-merge-write.
struct Exchange {
    merged: VaultPayload,
    revision: u64,
    updated_at: String,
    updated_by: String,
    report: SyncReport,
    /// The vault file was rewritten.
    wrote: bool,
}

/// The part of a sync that touches the shared folder.
///
/// The lock file is held for the whole cycle, but the cycle is short: the
/// master key is already derived, so this is a file read, a symmetric
/// decrypt, an in-memory merge and at most one write. Waiting for the lock can
/// take up to ~10 s, which is why this only ever runs on a blocking thread.
fn exchange_with_share(session: &Session, local: &VaultPayload) -> Result<Exchange, String> {
    let lock = vault::VaultLock::acquire(&session.path)?;
    let mut file =
        vault::read(&session.path)?.ok_or("The shared vault file is no longer on the share.")?;
    if !vault::verify_key(&file, &session.key) {
        return Err(
            "The master password no longer opens this vault — it was re-created by a teammate."
                .to_string(),
        );
    }
    let remote = vault::open_payload(&file, &session.key)?;

    let (merged, notes) = merge::merge_payload(&session.base, &remote, local, &merge_context());

    let mut report = SyncReport::default();
    for note in &notes {
        match note.outcome {
            MergeOutcome::PulledFromShare => {
                report.pulled += 1;
                log::info!("[TeamShare] pulled {} {}", note.kind, note.id);
            }
            MergeOutcome::PushedFromLocal => {
                report.pushed += 1;
                log::info!("[TeamShare] pushed {} {}", note.kind, note.id);
            }
            MergeOutcome::ConflictLocalWins => {
                report.conflicts += 1;
                log::warn!(
                    "[TeamShare] {} {} changed here and on the share since the last sync; the local version wins",
                    note.kind,
                    note.id
                );
            }
            MergeOutcome::TombstonedLocally => report.removed += 1,
            MergeOutcome::TombstoneExpired => {}
        }
    }

    let wrote = merged != remote;
    if wrote {
        vault::reseal(&mut file, &session.key, &merged)?;
        vault::write(&session.path, &file)?;
        log::info!(
            "[TeamShare] Vault written: revision {}, {} shared connection(s)",
            file.revision,
            merged.entries.iter().filter(|e| !e.deleted).count()
        );
    }
    drop(lock);

    report.revision = file.revision;
    Ok(Exchange {
        merged,
        revision: file.revision,
        updated_at: file.updated_at,
        updated_by: file.updated_by,
        report,
        wrote,
    })
}

/// Write the merged payload into the local files and the in-memory secrets —
/// unless something local changed since `snapshot` was taken.
///
/// All three file locks and the secrets lock are held from the check to the
/// last write, so no local edit can slip in between. Returns `false` when the
/// snapshot is stale: the caller merges again rather than overwrite the edit.
fn apply_locally(
    state: &TeamShareState,
    paths: &LocalPaths,
    snapshot: &Snapshot,
    exchange: &Exchange,
) -> Result<bool, String> {
    let applied = paths.with_all_locked(|| {
        let mut unlocked = state.write();
        let open = unlocked
            .as_mut()
            .ok_or("The team share was locked during the sync.")?;
        if paths.generations() != snapshot.file_generations
            || open.generation != snapshot.secret_generation
        {
            return Ok(false);
        }

        let mut files = snapshot.files.clone();
        let secrets = local::apply_payload(&mut files, &exchange.merged);
        persistence::write_connections_file(&paths.connections, &files.connections)?;
        persistence::write_ssh_connections_file(&paths.ssh, &files.ssh)?;
        if files.k8s != snapshot.files.k8s {
            persistence::write_k8s_connections_file(&paths.k8s, &files.k8s)?;
        }

        open.secrets = secrets;
        open.revision = exchange.revision;
        open.updated_at = exchange.updated_at.clone();
        open.updated_by = exchange.updated_by.clone();
        open.last_sync = Some(exchange.report.clone());
        Ok(true)
    })?;
    if applied {
        // What this sync carried to the share no longer needs carrying.
        state.removals().forget(&snapshot.removals);
    }
    Ok(applied)
}

/// One sync: snapshot the local state, read-merge-write the share, write the
/// result back here. Runs on a blocking thread, with the session held.
pub(crate) fn sync_session(
    runtime: &RuntimeContext,
    state: &TeamShareState,
    session: &mut Session,
) -> Result<SyncReport, SyncFailure> {
    let paths = LocalPaths::new(runtime);
    let mut vault_written = false;
    let fail = |message: String, vault_written: bool| SyncFailure {
        message,
        vault_written,
    };
    for attempt in 1..=SYNC_ATTEMPTS {
        let snapshot =
            take_snapshot(&paths, state, &session.base).map_err(|e| fail(e, vault_written))?;
        let exchange =
            exchange_with_share(session, &snapshot.local).map_err(|e| fail(e, vault_written))?;
        vault_written |= exchange.wrote;
        if !apply_locally(state, &paths, &snapshot, &exchange)
            .map_err(|e| fail(e, vault_written))?
        {
            // The base stays where it was: what this attempt wrote to the
            // share is merged again, together with the new local edit.
            log::info!(
                "[TeamShare] A local change landed during sync attempt {attempt}; merging again"
            );
            continue;
        }

        write_base_cache(runtime, &session.key, exchange.revision, &exchange.merged);
        session.base = exchange.merged;
        let report = exchange.report;
        log::info!(
            "[TeamShare] Sync done: {} pulled, {} pushed, {} conflict(s), {} removed",
            report.pulled,
            report.pushed,
            report.conflicts,
            report.removed
        );
        emit(runtime, SYNCED_EVENT, &report);
        return Ok(report);
    }
    Err(fail(
        "Local changes kept arriving while syncing with the team share. They will be synced with the next change."
            .to_string(),
        vault_written,
    ))
}

/// Push local changes to the share from a thread of its own.
///
/// Coalesced: while a push is queued and has not started, further changes ride
/// along with it, since it snapshots the local state only once it runs.
pub(crate) fn schedule_push(runtime: &RuntimeContext) {
    let state = state();
    if state.push_queued.swap(true, Ordering::AcqRel) {
        return;
    }
    let runtime = runtime.clone();
    std::thread::spawn(move || {
        let state = self::state();
        let mut session = state.session();
        // Cleared only once the session is ours: a change recorded from here
        // on may be missed by this snapshot, so it queues a push of its own.
        state.push_queued.store(false, Ordering::Release);
        let Some(session) = session.as_mut() else {
            return;
        };
        if let Err(e) = sync_session(&runtime, state, session) {
            log::warn!(
                "[TeamShare] Could not push the local change to the share: {}",
                e.message
            );
        }
    });
}

/// Payload of [`LOCKED_EVENT`].
#[derive(Debug, Clone, Serialize)]
pub struct LockedPrompt {
    /// The user asked for this (an edit, an export), as opposed to a lookup
    /// that may come from the background. Only an explicit request reopens a
    /// prompt the user dismissed.
    pub explicit: bool,
}

/// Ask the frontend for the master password. Background lookups are
/// debounced to one event per [`LOCKED_PROMPT_INTERVAL`]; an explicit request
/// always goes through.
pub(crate) fn request_unlock_prompt(runtime: &RuntimeContext, explicit: bool) {
    let mut last = state()
        .last_locked_prompt
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if !explicit && last.is_some_and(|at| at.elapsed() < LOCKED_PROMPT_INTERVAL) {
        return;
    }
    *last = Some(Instant::now());
    drop(last);
    emit(runtime, LOCKED_EVENT, LockedPrompt { explicit });
}

// ---------------------------------------------------------------------------
// Commands (blocking: the transports run them off the async workers)
// ---------------------------------------------------------------------------

fn status_with(runtime: &RuntimeContext, state: &TeamShareState) -> TeamShareStatus {
    let configured = configured_path(runtime);
    let shared_connection_ids: Vec<String> =
        persistence::load_connections_file(&runtime.paths.connections_file())
            .map(|file| {
                file.connections
                    .iter()
                    .filter(|c| is_team(&c.managed_by))
                    .map(|c| c.id.clone())
                    .collect()
            })
            .unwrap_or_default();

    let unlocked = state.read();
    TeamShareStatus {
        configured: configured.is_some(),
        vault_exists: configured.as_deref().map(Path::is_file).unwrap_or(false),
        path: configured.map(|p| p.to_string_lossy().into_owned()),
        unlocked: unlocked.is_some(),
        revision: unlocked.as_ref().map(|u| u.revision),
        updated_at: unlocked.as_ref().map(|u| u.updated_at.clone()),
        updated_by: unlocked.as_ref().map(|u| u.updated_by.clone()),
        shared_connection_ids,
        last_sync: unlocked.as_ref().and_then(|u| u.last_sync.clone()),
    }
}

fn emit_status(runtime: &RuntimeContext, state: &TeamShareState) -> TeamShareStatus {
    let current = status_with(runtime, state);
    emit(runtime, STATUS_EVENT, &current);
    current
}

pub fn status(runtime: &RuntimeContext) -> TeamShareStatus {
    status_with(runtime, state())
}

/// Point Tabularis at a vault and unlock it with `master_password`.
///
/// When `path` has no vault yet a new one is created and sealed with that
/// password. When it does, the password must open it — a wrong one is
/// rejected here and nothing is shared.
pub fn setup(
    runtime: &RuntimeContext,
    path: &str,
    master_password: &str,
) -> Result<TeamShareStatus, String> {
    if master_password.trim().is_empty() {
        return Err("The master password must not be empty.".to_string());
    }
    let vault_path = vault::resolve_vault_path(Path::new(path));
    if !vault_path.is_absolute() {
        return Err("The shared folder must be an absolute path.".to_string());
    }
    let existing = vault::read(&vault_path)?;
    let (file, created) = match existing {
        Some(file) => (file, false),
        None => {
            let kdf = vault::KdfParams::default();
            let key = vault::derive_key(master_password, &kdf)?;
            let file = vault::create(kdf, &key, &VaultPayload::default())?;
            let _lock = vault::VaultLock::acquire(&vault_path)?;
            // Re-check under the lock: a teammate may have created the vault
            // between our read and now, and overwriting it would lock them out.
            match vault::read(&vault_path)? {
                Some(theirs) => (theirs, false),
                None => {
                    vault::write(&vault_path, &file)?;
                    (file, true)
                }
            }
        }
    };

    let key = vault::derive_key(master_password, &file.kdf)?;
    if !vault::verify_key(&file, &key) {
        return Err(
            "Wrong master password for this shared vault. The shared credentials stay locked."
                .to_string(),
        );
    }

    set_configured_path(runtime, Some(&vault_path))?;
    log::info!(
        "[TeamShare] {} vault at {}",
        if created { "Created" } else { "Joined" },
        vault_path.display()
    );
    open_session(runtime, state(), key, vault_path, &file)
}

/// Unlock the configured vault for this session.
pub fn unlock(runtime: &RuntimeContext, master_password: &str) -> Result<TeamShareStatus, String> {
    let path = configured_path(runtime).ok_or("No team share is configured.")?;
    let file = vault::read(&path)?.ok_or_else(|| {
        format!(
            "The shared vault was not found at {}. Check that the share is reachable.",
            path.display()
        )
    })?;
    let key = vault::derive_key(master_password, &file.kdf)?;
    if !vault::verify_key(&file, &key) {
        return Err("Wrong master password. The shared credentials stay locked.".to_string());
    }
    open_session(runtime, state(), key, path, &file)
}

/// Install a fresh session and run the first sync.
fn open_session(
    runtime: &RuntimeContext,
    state: &TeamShareState,
    key: Zeroizing<[u8; 32]>,
    path: PathBuf,
    file: &VaultFile,
) -> Result<TeamShareStatus, String> {
    let remote = vault::open_payload(file, &key)?;
    // Seed the credentials from the share before the first merge. The local
    // files never hold them, so without this seeding the first sync would see
    // every shared connection as "credentials removed here" and push that
    // emptiness back onto the team.
    let seeded = SecretMaps::from_payload(&remote);
    // The base written by the previous session is what makes a deletion
    // distinguishable from a teammate's addition. Losing it is not fatal: the
    // merge then treats both sides as new, which re-adds a connection deleted
    // while the vault was locked but never drops one.
    let base = vault::read_base_cache(&base_cache_path(runtime), &key).unwrap_or_default();

    let mut current = state.session();
    *state.write() = Some(Unlocked {
        secrets: seeded,
        generation: 0,
        revision: file.revision,
        updated_at: file.updated_at.clone(),
        updated_by: file.updated_by.clone(),
        last_sync: None,
    });
    let mut session = Session { key, path, base };
    if let Err(e) = sync_session(runtime, state, &mut session) {
        *state.write() = None;
        return Err(e.message);
    }
    *current = Some(session);
    drop(current);
    Ok(emit_status(runtime, state))
}

/// Forget the master key and the shared credentials for this session. The
/// shared connections stay in the list but cannot be used until the next
/// unlock.
pub fn lock(runtime: &RuntimeContext) -> TeamShareStatus {
    lock_with(state());
    log::info!("[TeamShare] Vault locked");
    emit_status(runtime, state())
}

fn lock_with(state: &TeamShareState) {
    // The credentials go first and at once: from here on a lookup is refused,
    // even while a sync still holds the session.
    *state.write() = None;
    let mut session = state.session();
    *session = None;
    // An unlock that held the session while the line above ran may have set
    // the credentials again; with the session held nothing can do that now.
    *state.write() = None;
}

/// Read the share, merge, and write back when something changed here.
pub fn sync(runtime: &RuntimeContext) -> Result<TeamShareStatus, String> {
    let state = state();
    {
        let mut session = state.session();
        let session = session.as_mut().ok_or(LOCKED_MESSAGE)?;
        sync_session(runtime, state, session).map_err(|e| e.message)?;
    }
    Ok(status_with(runtime, state))
}

/// The team share commands, for transports that dispatch by value (the web
/// RPC). The desktop app calls the functions above directly.
pub enum TeamShareCommand {
    GetStatus,
    Setup {
        path: PathBuf,
        master_password: Zeroizing<String>,
    },
    Unlock {
        master_password: Zeroizing<String>,
    },
    Lock,
    Sync,
    Disable {
        keep_connections: bool,
    },
    SetConnectionsShared {
        connection_ids: Vec<String>,
        shared: bool,
    },
}

/// Never prints the master password.
impl std::fmt::Debug for TeamShareCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::GetStatus => f.write_str("GetStatus"),
            Self::Setup { path, .. } => f
                .debug_struct("Setup")
                .field("path", path)
                .finish_non_exhaustive(),
            Self::Unlock { .. } => f.write_str("Unlock"),
            Self::Lock => f.write_str("Lock"),
            Self::Sync => f.write_str("Sync"),
            Self::Disable { keep_connections } => f
                .debug_struct("Disable")
                .field("keep_connections", keep_connections)
                .finish(),
            Self::SetConnectionsShared {
                connection_ids,
                shared,
            } => f
                .debug_struct("SetConnectionsShared")
                .field("connection_ids", connection_ids)
                .field("shared", shared)
                .finish(),
        }
    }
}

/// Run a [`TeamShareCommand`]. Blocking: call it off the async workers.
pub fn execute(
    runtime: &RuntimeContext,
    cache: &crate::credential_cache::CredentialCache,
    command: TeamShareCommand,
) -> Result<serde_json::Value, String> {
    let status = match command {
        TeamShareCommand::GetStatus => status(runtime),
        TeamShareCommand::Setup {
            path,
            master_password,
        } => setup(runtime, &path.to_string_lossy(), &master_password)?,
        TeamShareCommand::Unlock { master_password } => unlock(runtime, &master_password)?,
        TeamShareCommand::Lock => lock(runtime),
        TeamShareCommand::Sync => sync(runtime)?,
        TeamShareCommand::Disable { keep_connections } => {
            disable(runtime, cache, keep_connections)?
        }
        TeamShareCommand::SetConnectionsShared {
            connection_ids,
            shared,
        } => set_connections_shared(runtime, cache, connection_ids, shared)?,
    };
    serde_json::to_value(status).map_err(|e| e.to_string())
}
