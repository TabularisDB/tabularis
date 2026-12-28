//! Moving connections into the share and out of it, and leaving it.
//!
//! Each of these rewrites the local files and the keychain together. They
//! hold the session, so no sync runs meanwhile, and write the files only with
//! their locks held across the whole read-modify-write, so a local edit made
//! in the same moment is never overwritten by a stale copy.

use std::collections::{HashMap, HashSet};

use crate::credential_cache::{self, CredentialCache};
use crate::models::{ConnectionParams, SavedConnection, SshConnection};
use crate::runtime::RuntimeContext;

use super::local::{self, is_team, LocalFiles};
use super::secrets::{non_empty, EntrySecrets, SshSecrets};
use super::{
    emit, emit_status, LocalPaths, Session, SyncFailure, SyncReport, TeamShareState,
    TeamShareStatus, LOCKED_MESSAGE, SOURCE_ID, STATUS_EVENT, SYNCED_EVENT,
};

const DB_SUFFIX: &str = "db";
const SSH_SUFFIX: &str = "ssh";
const SSH_PASSPHRASE_SUFFIX: &str = "ssh_passphrase";
const CONNECTION_URI_SUFFIX: &str = "connection_uri";

fn account(id: &str, suffix: &str) -> String {
    format!("{id}:{suffix}")
}

/// The sync step of a membership change, swappable so tests can make it fail
/// before or after the vault is written.
pub(super) type SyncStep<'a> = dyn FnMut(&RuntimeContext, &TeamShareState, &mut Session) -> Result<SyncReport, SyncFailure>
    + 'a;

/// Move connections into the share, or take them back out.
///
/// Sharing reads the credentials each connection has right now (keychain
/// included) into the vault, and only once the vault holds them deletes the
/// local keychain entries: from then on the share is the only place those
/// credentials live, which is what makes the master password actually gate
/// them. Unsharing does the reverse and writes them to the keychain.
///
/// A sync that fails before writing the vault puts everything back as it was.
/// One that fails after does not: teammates may already hold what it wrote,
/// so the local side moves forward with it and the next sync finishes the job.
///
/// Takes a list rather than one id so a multi-selection costs a single
/// read-merge-write against the share instead of one per connection.
pub fn set_connections_shared(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    connection_ids: Vec<String>,
    shared: bool,
) -> Result<TeamShareStatus, String> {
    set_connections_shared_with(
        runtime,
        cache,
        super::state(),
        connection_ids,
        shared,
        &mut super::sync_session,
    )
}

/// What a membership change did locally, so it can be committed once the
/// share has it, or undone when the share never saw it.
#[derive(Default)]
struct MembershipChange {
    shared: bool,
    /// The records as they were before the change, by id.
    connections: HashMap<String, SavedConnection>,
    ssh: HashMap<String, SshConnection>,
    k8s: HashMap<String, Option<String>>,
    /// Keychain accounts written for records that left the share.
    written_accounts: Vec<String>,
    /// Ids whose credentials were recorded in memory for the share.
    recorded_connections: Vec<String>,
    recorded_ssh: Vec<String>,
}

impl MembershipChange {
    fn is_empty(&self) -> bool {
        self.connections.is_empty()
    }

    /// The share holds the change: drop the keychain copies of whatever
    /// joined it, so the vault is the only place left with them.
    fn commit(&self, runtime: &RuntimeContext, cache: &CredentialCache) {
        if !self.shared {
            return;
        }
        for id in self.connections.keys() {
            forget_connection_keychain(runtime, cache, id);
        }
        for id in &self.recorded_ssh {
            forget_ssh_keychain(runtime, cache, id);
        }
    }

    /// The share never saw the change: put the local side back. Goes through
    /// the same locks as every other writer and only reverts the records this
    /// change touched, so an edit made meanwhile survives.
    fn rollback(
        &self,
        runtime: &RuntimeContext,
        cache: &CredentialCache,
        state: &TeamShareState,
        paths: &LocalPaths,
    ) {
        let restored = paths.with_all_locked(|| {
            let mut files = paths.read_locked()?;
            for connection in &mut files.connections.connections {
                if let Some(original) = self.connections.get(&connection.id) {
                    connection.managed_by = original.managed_by.clone();
                    connection.params = original.params.clone();
                }
            }
            for profile in &mut files.ssh {
                if let Some(original) = self.ssh.get(&profile.id) {
                    profile.managed_by = original.managed_by.clone();
                    profile.password = original.password.clone();
                    profile.key_passphrase = original.key_passphrase.clone();
                    profile.save_in_keychain = original.save_in_keychain;
                }
            }
            for profile in &mut files.k8s {
                if let Some(original) = self.k8s.get(&profile.id) {
                    profile.managed_by = original.clone();
                }
            }
            paths.write_locked(&files)
        });
        if let Err(e) = restored {
            log::error!("[TeamShare] Could not restore the local files: {e}");
        }
        if let Some(open) = state.write().as_mut() {
            for id in &self.recorded_connections {
                open.secrets.connections.remove(id);
            }
            for id in &self.recorded_ssh {
                open.secrets.ssh.remove(id);
            }
            open.generation += 1;
        }
        // The share still holds these: a keychain copy would be a second place
        // for the same credentials.
        delete_accounts(runtime, &self.written_accounts);
        for id in self.connections.keys().chain(self.ssh.keys()) {
            credential_cache::invalidate_all_for_connection(cache, id);
        }
        if !self.shared {
            let mut removals = state.removals();
            for id in self.connections.keys() {
                removals.connections.remove(id);
            }
        }
    }
}

pub(super) fn set_connections_shared_with(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    state: &TeamShareState,
    connection_ids: Vec<String>,
    shared: bool,
    sync: &mut SyncStep<'_>,
) -> Result<TeamShareStatus, String> {
    let mut guard = state.session();
    let session = guard.as_mut().ok_or(LOCKED_MESSAGE)?;
    let paths = LocalPaths::new(runtime);

    let change = paths.with_all_locked(|| {
        let mut files = paths.read_locked()?;
        let mut change = MembershipChange {
            shared,
            ..MembershipChange::default()
        };
        let result = prepare_change(
            runtime,
            cache,
            state,
            &mut files,
            &connection_ids,
            &mut change,
        )
        .and_then(|()| {
            if change.is_empty() {
                Ok(())
            } else {
                paths.write_locked(&files)
            }
        });
        if let Err(e) = result {
            // Nothing reached the files: only the keychain and the memory
            // need putting back.
            if let Some(open) = state.write().as_mut() {
                for id in &change.recorded_connections {
                    open.secrets.connections.remove(id);
                }
                for id in &change.recorded_ssh {
                    open.secrets.ssh.remove(id);
                }
            }
            delete_accounts(runtime, &change.written_accounts);
            return Err(e);
        }
        Ok(change)
    })?;
    if change.is_empty() {
        drop(guard);
        return Ok(super::status_with(runtime, state));
    }
    if !shared {
        // Taking a connection out of the share is a removal the share must
        // hear about, not a copy that went missing.
        state
            .removals()
            .connections
            .extend(change.connections.keys().cloned());
    }

    match sync(runtime, state, session) {
        Ok(_) => change.commit(runtime, cache),
        Err(SyncFailure {
            message,
            vault_written: true,
        }) => {
            log::warn!(
                "[TeamShare] The membership change reached the share, but the sync did not finish: {message}"
            );
            change.commit(runtime, cache);
        }
        Err(SyncFailure { message, .. }) => {
            log::warn!(
                "[TeamShare] Membership change failed before the share was written, restoring the local state: {message}"
            );
            change.rollback(runtime, cache, state, &paths);
            drop(guard);
            return Err(message);
        }
    }
    drop(guard);
    Ok(emit_status(runtime, state))
}

/// Apply a membership change to `files` (and the keychain and the memory for
/// what moves between them), recording what it did in `change`.
fn prepare_change(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    state: &TeamShareState,
    files: &mut LocalFiles,
    connection_ids: &[String],
    change: &mut MembershipChange,
) -> Result<(), String> {
    let shared = change.shared;
    // Keep only the connections whose membership actually changes. A
    // connection owned by another source is never shared from here.
    let targets: Vec<String> = connection_ids
        .iter()
        .filter(|id| {
            files.connections.connections.iter().any(|c| {
                &c.id == *id
                    && if shared {
                        c.managed_by.is_none()
                    } else {
                        is_team(&c.managed_by)
                    }
            })
        })
        .cloned()
        .collect();
    if targets.is_empty() {
        return Ok(());
    }

    if shared {
        for connection in files
            .connections
            .connections
            .iter()
            .filter(|c| targets.contains(&c.id))
        {
            check_shareable(connection)?;
        }
    }

    for connection in files
        .connections
        .connections
        .iter_mut()
        .filter(|c| targets.contains(&c.id))
    {
        change
            .connections
            .insert(connection.id.clone(), connection.clone());
        if shared {
            // Read the credentials while the connection is still local, so
            // whatever is in the keychain travels with it.
            let mut resolved = connection.params.clone();
            crate::application::connections::restore_connection_secrets(
                runtime,
                &connection.id,
                &mut resolved,
            )?;
            if resolved.use_iam_auth.unwrap_or(false) {
                resolved.password = None;
            }
            record_connection_secrets(state, &connection.id, EntrySecrets::from_params(&resolved));
            change.recorded_connections.push(connection.id.clone());
            connection.managed_by = Some(SOURCE_ID.to_string());
            crate::managed::strip_connection_secrets(&mut connection.params);
        } else {
            let secrets = state
                .read()
                .as_ref()
                .and_then(|u| u.secrets.connections.get(&connection.id).cloned())
                .unwrap_or_default();
            connection.managed_by = None;
            store_connection_keychain(runtime, cache, connection, &secrets, change)?;
        }
    }

    // The SSH profiles and K8s tunnels follow the connections that use them.
    let (wanted_ssh, wanted_k8s) = local::wanted_profiles(&files.connections, &files.ssh);
    reconcile_ssh_profiles(runtime, cache, state, &mut files.ssh, &wanted_ssh, change)?;
    for profile in files.k8s.iter() {
        change
            .k8s
            .insert(profile.id.clone(), profile.managed_by.clone());
    }
    local::reconcile_k8s_flags(&mut files.k8s, &wanted_k8s);
    change.k8s.retain(|id, before| {
        files
            .k8s
            .iter()
            .any(|p| &p.id == id && &p.managed_by != before)
    });
    Ok(())
}

/// Refuse what the share cannot carry faithfully. Each of these keeps a
/// credential somewhere the vault does not reach, so the connection would
/// arrive at teammates (and come back here) without it.
fn check_shareable(connection: &SavedConnection) -> Result<(), String> {
    let name = &connection.name;
    if connection.managed {
        return Err(format!(
            "'{name}' is provisioned by an administrator and cannot be shared."
        ));
    }
    if connection.params.credential_profile_id.is_some() {
        return Err(format!(
            "'{name}' uses a credential profile, which the team share cannot carry. Give it its own credentials before sharing it."
        ));
    }
    if !connection.plugin_secret_keys.is_empty() {
        return Err(format!(
            "'{name}' keeps driver secrets the team share cannot carry yet, so it cannot be shared."
        ));
    }
    Ok(())
}

fn record_connection_secrets(state: &TeamShareState, id: &str, secrets: EntrySecrets) {
    if let Some(open) = state.write().as_mut() {
        open.secrets.connections.insert(id.to_string(), secrets);
        open.generation += 1;
    }
}

/// Bring the SSH profiles in line with which connections are shared.
///
/// A profile is shared exactly while at least one shared connection tunnels
/// through it (directly or as a jump host) — the user never toggles profiles
/// directly. Joining moves its secrets from the keychain into the session (the
/// keychain entries go once the vault holds them); leaving writes them back.
fn reconcile_ssh_profiles(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    state: &TeamShareState,
    profiles: &mut [SshConnection],
    wanted: &HashSet<String>,
    change: &mut MembershipChange,
) -> Result<(), String> {
    for profile in profiles.iter_mut() {
        let is_shared = is_team(&profile.managed_by);
        // A profile owned by another source is left alone.
        if profile.managed_by.is_some() && !is_shared {
            continue;
        }
        let should_share = wanted.contains(&profile.id);
        if should_share == is_shared {
            continue;
        }
        change.ssh.insert(profile.id.clone(), profile.clone());
        if should_share {
            let mut secrets = SshSecrets::from_profile(profile);
            if profile.save_in_keychain.unwrap_or(false) {
                secrets.password = non_empty(
                    runtime
                        .secrets
                        .get(&account(&profile.id, SSH_SUFFIX))?
                        .as_deref(),
                );
                secrets.key_passphrase = non_empty(
                    runtime
                        .secrets
                        .get(&account(&profile.id, SSH_PASSPHRASE_SUFFIX))?
                        .as_deref(),
                );
            }
            if let Some(open) = state.write().as_mut() {
                open.secrets.ssh.insert(profile.id.clone(), secrets);
                open.generation += 1;
            }
            change.recorded_ssh.push(profile.id.clone());
            profile.managed_by = Some(SOURCE_ID.to_string());
            crate::managed::strip_ssh_secrets(profile);
            log::info!("[TeamShare] SSH profile {} joined the share", profile.id);
        } else {
            let secrets = state
                .read()
                .as_ref()
                .and_then(|u| u.secrets.ssh.get(&profile.id).cloned())
                .unwrap_or_default();
            profile.managed_by = None;
            store_ssh_keychain(
                runtime,
                cache,
                profile,
                &secrets,
                &mut change.written_accounts,
            )?;
            log::info!("[TeamShare] SSH profile {} left the share", profile.id);
        }
    }
    Ok(())
}

/// Put the credentials of a connection leaving the share in the keychain.
///
/// Always the keychain, whatever the vault record says about
/// `save_in_keychain`: that flag reflects the choice of whoever shared it, and
/// honouring a `false` here would write the team's password in plain text
/// into this machine's file.
fn store_connection_keychain(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    connection: &mut SavedConnection,
    secrets: &EntrySecrets,
    change: &mut MembershipChange,
) -> Result<(), String> {
    write_connection_keychain(
        runtime,
        cache,
        &connection.id,
        &mut connection.params,
        secrets,
        &mut change.written_accounts,
    )
}

fn write_connection_keychain(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    id: &str,
    params: &mut ConnectionParams,
    secrets: &EntrySecrets,
    written: &mut Vec<String>,
) -> Result<(), String> {
    let iam = params.use_iam_auth.unwrap_or(false);
    for (suffix, value) in [
        (DB_SUFFIX, secrets.password.as_deref().filter(|_| !iam)),
        (SSH_SUFFIX, secrets.ssh_password.as_deref()),
        (SSH_PASSPHRASE_SUFFIX, secrets.ssh_key_passphrase.as_deref()),
        (CONNECTION_URI_SUFFIX, secrets.connection_uri.as_deref()),
    ] {
        if let Some(value) = value {
            let name = account(id, suffix);
            runtime.secrets.set(&name, value)?;
            written.push(name);
        }
    }
    params.save_in_keychain = Some(true);
    params.connection_uri_in_keychain = secrets.connection_uri.as_ref().map(|_| true);
    params.password = None;
    params.ssh_password = None;
    params.ssh_key_passphrase = None;
    params.connection_uri = None;
    credential_cache::invalidate_all_for_connection(cache, id);
    Ok(())
}

/// Same as [`store_connection_keychain`], for an SSH profile.
fn store_ssh_keychain(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    profile: &mut SshConnection,
    secrets: &SshSecrets,
    written: &mut Vec<String>,
) -> Result<(), String> {
    for (suffix, value) in [
        (SSH_SUFFIX, secrets.password.as_deref()),
        (SSH_PASSPHRASE_SUFFIX, secrets.key_passphrase.as_deref()),
    ] {
        if let Some(value) = value {
            let name = account(&profile.id, suffix);
            runtime.secrets.set(&name, value)?;
            written.push(name);
        }
    }
    profile.save_in_keychain = Some(true);
    profile.password = None;
    profile.key_passphrase = None;
    credential_cache::invalidate_ssh_password(cache, &profile.id);
    credential_cache::invalidate_ssh_key_passphrase(cache, &profile.id);
    Ok(())
}

fn delete_accounts(runtime: &RuntimeContext, accounts: &[String]) {
    for name in accounts {
        if let Err(e) = runtime.secrets.delete(name) {
            log::warn!("[TeamShare] Could not remove keychain entry {name}: {e}");
        }
    }
}

/// Delete the keychain entries of a connection that moved to the share.
fn forget_connection_keychain(runtime: &RuntimeContext, cache: &CredentialCache, id: &str) {
    delete_accounts(
        runtime,
        &[
            DB_SUFFIX,
            SSH_SUFFIX,
            SSH_PASSPHRASE_SUFFIX,
            CONNECTION_URI_SUFFIX,
        ]
        .map(|suffix| account(id, suffix)),
    );
    credential_cache::invalidate_all_for_connection(cache, id);
}

/// Delete the keychain entries of an SSH profile that moved to the share.
fn forget_ssh_keychain(runtime: &RuntimeContext, cache: &CredentialCache, id: &str) {
    delete_accounts(
        runtime,
        &[SSH_SUFFIX, SSH_PASSPHRASE_SUFFIX].map(|suffix| account(id, suffix)),
    );
    credential_cache::invalidate_ssh_password(cache, id);
    credential_cache::invalidate_ssh_key_passphrase(cache, id);
}

/// Stop using the team share on this machine.
///
/// The vault on the share is left untouched: other members keep working. When
/// `keep_connections` is set the shared records stay as ordinary local ones,
/// and — if the share is unlocked — get their credentials back, always in the
/// keychain. Otherwise they are removed.
pub fn disable(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    keep_connections: bool,
) -> Result<TeamShareStatus, String> {
    disable_with(runtime, cache, super::state(), keep_connections)
}

pub(super) fn disable_with(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    state: &TeamShareState,
    keep_connections: bool,
) -> Result<TeamShareStatus, String> {
    // No sync runs while the files are rewritten.
    let mut session = state.session();
    let secrets = state.read().as_ref().map(|u| u.secrets.clone());

    let paths = LocalPaths::new(runtime);
    let outcome = paths.with_all_locked(|| {
        let mut files = paths.read_locked()?;
        let outcome = local::leave_share(&mut files, keep_connections, secrets.as_ref());
        let mut written = Vec::new();
        let result = restore_left_credentials(runtime, cache, &mut files, &outcome, &mut written)
            .and_then(|()| paths.write_locked(&files));
        if let Err(e) = result {
            delete_accounts(runtime, &written);
            return Err(e);
        }
        Ok(outcome)
    })?;
    if outcome.kept_without_credentials > 0 {
        log::warn!(
            "[TeamShare] {} kept record(s) left without credentials: the share was locked",
            outcome.kept_without_credentials
        );
    }

    *session = None;
    *state.write() = None;
    *state.removals() = local::LocalRemovals::default();
    drop(session);
    // The base cache holds the shared credentials, encrypted. Nothing on this
    // machine should keep them once the share is no longer in use.
    let _ = std::fs::remove_file(super::base_cache_path(runtime));
    super::set_configured_path(runtime, None)?;
    log::info!("[TeamShare] Team share disabled on this machine");
    emit(runtime, SYNCED_EVENT, SyncReport::default());
    let status = super::status_with(runtime, state);
    emit(runtime, STATUS_EVENT, &status);
    Ok(status)
}

/// Move the credentials `leave_share` put back on the kept records into the
/// keychain, before the files are written, so none reaches them in plain text.
fn restore_left_credentials(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    files: &mut LocalFiles,
    outcome: &local::LeaveOutcome,
    written: &mut Vec<String>,
) -> Result<(), String> {
    for connection in files
        .connections
        .connections
        .iter_mut()
        .filter(|c| outcome.restored_connections.contains(&c.id))
    {
        let secrets = EntrySecrets::from_params(&connection.params);
        write_connection_keychain(
            runtime,
            cache,
            &connection.id,
            &mut connection.params,
            &secrets,
            written,
        )?;
    }
    for profile in files
        .ssh
        .iter_mut()
        .filter(|p| outcome.restored_ssh_profiles.contains(&p.id))
    {
        let secrets = SshSecrets::from_profile(profile);
        store_ssh_keychain(runtime, cache, profile, &secrets, written)?;
    }
    Ok(())
}
