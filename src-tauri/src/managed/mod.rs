//! Connections owned by something other than this machine.
//!
//! A saved connection, SSH profile or K8s tunnel can carry
//! `managed_by: Some("<source id>")`. Its credentials then never come from the
//! OS keychain or the local files: core asks the source registered under that
//! id, through [`CredentialProvider`], and tells it about local edits through
//! [`ConnectionSource`]. Nothing in here knows what the source does with them —
//! the team share keeps them in an encrypted vault on a shared folder, a plugin
//! could keep them anywhere else.
//!
//! This is the whole surface core uses. Keeping it this narrow is what lets a
//! source move out of the core crate later (into a plugin, over RPC) without
//! touching the credential paths a second time.

use crate::models::{ConnectionParams, ConnectionsFile, SavedConnection, SshConnection};
use crate::runtime::RuntimeContext;

#[cfg(test)]
mod tests;

/// Which kind of record a change or a lookup is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagedKind {
    Connection,
    SshProfile,
    K8sTunnel,
}

/// Credentials the user just typed in an edit form, handed to the source.
///
/// Only what the form carries: an edit that leaves the password field
/// untouched sends no password, and the source keeps the one it has.
#[derive(Debug, Clone, Copy)]
pub enum TypedSecrets<'a> {
    Connection(&'a ConnectionParams),
    SshProfile {
        password: Option<&'a str>,
        key_passphrase: Option<&'a str>,
    },
}

/// What happened to a managed record on this machine.
#[derive(Debug, Clone, Copy)]
pub enum ManagedChange<'a> {
    /// The record was saved. `secrets` is `None` for a change that left the
    /// credentials alone: appearance, tags, the group it sits in, a K8s tunnel.
    Saved { secrets: Option<TypedSecrets<'a>> },
    /// The user deleted the record (or took it out of the source) here.
    Deleted,
}

/// Resolves the secrets of the records a source manages.
///
/// A source may be *unavailable* — the team share is locked until the master
/// password is typed. Every method then fails rather than letting core fall
/// back to the keychain or a stale local copy.
pub trait CredentialProvider: Send + Sync {
    /// Whether the secrets can be provided right now.
    fn is_available(&self) -> bool;

    /// Fill in the secrets of a managed connection.
    fn connection_secrets(
        &self,
        runtime: &RuntimeContext,
        connection: &mut SavedConnection,
    ) -> Result<(), String>;

    /// Fill in the secrets of a managed SSH profile.
    fn ssh_secrets(
        &self,
        runtime: &RuntimeContext,
        profile: &mut SshConnection,
    ) -> Result<(), String>;

    /// The error for an action that needs the secrets while they are
    /// unavailable. The source may also ask the user to make them available.
    fn unavailable_error(&self, runtime: &RuntimeContext, kind: ManagedKind) -> String;
}

/// Hears about local changes to the records a source manages.
pub trait ConnectionSource: Send + Sync {
    /// A managed record changed on this machine and is already on disk.
    ///
    /// Called from commands, so it must return quickly: any I/O the source
    /// needs to propagate the change runs on a thread of its own.
    fn local_change(
        &self,
        runtime: &RuntimeContext,
        kind: ManagedKind,
        id: &str,
        change: ManagedChange<'_>,
    );
}

/// A registered source: both halves.
pub trait ManagedSource: CredentialProvider + ConnectionSource {}

impl<T: CredentialProvider + ConnectionSource> ManagedSource for T {}

/// The source registered under `managed_by`.
///
/// ponytail: the team share is the only source, so the registry is a match.
/// Turn it into a map once a plugin can register one.
fn source(managed_by: &str) -> Result<&'static dyn ManagedSource, String> {
    match managed_by {
        crate::team_share::SOURCE_ID => Ok(&crate::team_share::TeamShareSource),
        other => Err(missing_source_message(other)),
    }
}

/// Error for a record whose source is not part of this build.
pub fn missing_source_message(managed_by: &str) -> String {
    format!(
        "This connection is managed by \"{managed_by}\", which is not available in this version of Tabularis."
    )
}

/// Fill in the secrets of a managed connection from its source. A connection
/// that is not managed is left untouched.
pub fn resolve_connection_secrets(
    runtime: &RuntimeContext,
    connection: &mut SavedConnection,
) -> Result<(), String> {
    let Some(managed_by) = connection.managed_by.clone() else {
        return Ok(());
    };
    source(&managed_by)?.connection_secrets(runtime, connection)?;
    // An IAM-auth connection's password is a 15-minute RDS token: whatever the
    // source holds is stale by the time it is read, so the caller supplies a
    // fresh one, as on the keychain path.
    if connection.params.use_iam_auth.unwrap_or(false) {
        connection.params.password = None;
    }
    Ok(())
}

/// Fill in the secrets of a managed SSH profile from its source. A profile
/// that is not managed is left untouched.
pub fn resolve_ssh_secrets(
    runtime: &RuntimeContext,
    profile: &mut SshConnection,
) -> Result<(), String> {
    let Some(managed_by) = profile.managed_by.clone() else {
        return Ok(());
    };
    source(&managed_by)?.ssh_secrets(runtime, profile)
}

/// Whether the source named by `managed_by` can provide secrets right now.
/// For best-effort reads (listings, redaction) that must not prompt the user.
pub fn is_available(managed_by: &str) -> bool {
    source(managed_by).is_ok_and(|source| source.is_available())
}

/// Fail unless the source of a managed record can take its secrets right now.
///
/// For edits: saving a form while the source is unavailable would drop the
/// credentials the user typed, so it is refused instead of silently succeeding.
pub fn require_available(
    runtime: &RuntimeContext,
    managed_by: Option<&str>,
    kind: ManagedKind,
) -> Result<(), String> {
    let Some(managed_by) = managed_by else {
        return Ok(());
    };
    let source = source(managed_by)?;
    if source.is_available() {
        Ok(())
    } else {
        Err(source.unavailable_error(runtime, kind))
    }
}

/// Tell the source of a managed record that it changed here.
///
/// The single place core reports local changes, so a call site does not need
/// to know which source — if any — owns the record. No-op for a record that is
/// not managed, or whose source is not part of this build.
pub fn notify_managed_change(
    runtime: &RuntimeContext,
    managed_by: Option<&str>,
    kind: ManagedKind,
    id: &str,
    change: ManagedChange<'_>,
) {
    let Some(managed_by) = managed_by else {
        return;
    };
    match source(managed_by) {
        Ok(source) => source.local_change(runtime, kind, id, change),
        Err(e) => log::warn!("[Managed] {kind:?} {id} changed: {e}"),
    }
}

/// `managed_by` of a connection in `file`, for call sites that only have its id.
pub fn connection_manager(file: &ConnectionsFile, id: &str) -> Option<String> {
    file.connections
        .iter()
        .find(|c| c.id == id)
        .and_then(|c| c.managed_by.clone())
}

/// Remove every secret from `params`, for the copy of a managed connection
/// that goes to disk.
pub fn strip_connection_secrets(params: &mut ConnectionParams) {
    params.password = None;
    params.ssh_password = None;
    params.ssh_key_passphrase = None;
    params.connection_uri = None;
    params.connection_uri_in_keychain = None;
}

/// Remove the secrets of an SSH profile, for the copy that goes to disk.
pub fn strip_ssh_secrets(profile: &mut SshConnection) {
    profile.password = None;
    profile.key_passphrase = None;
}

/// Error for a managed record used from outside the app (the MCP server runs
/// as its own process), where no source can be unlocked.
pub fn unavailable_outside_app_message(managed_by: &str, name: &str) -> String {
    match managed_by {
        crate::team_share::SOURCE_ID => format!(
            "Connection '{name}' is shared with your team: its credentials live in the team share, which only the Tabularis app can unlock. It cannot be used over MCP."
        ),
        other => format!(
            "Connection '{name}' is managed by \"{other}\": its credentials are only available inside the Tabularis app. It cannot be used over MCP."
        ),
    }
}
