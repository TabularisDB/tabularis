//! Installs the bundled `tabularis-database` agent skill into the folder a
//! coding agent reads it from. Only `SKILL.md` is ever written, and nothing
//! here touches MCP configuration or connection access.

use crate::application::linked_folder_git::native_git_path;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};

#[cfg(test)]
mod tests;

const SKILL_DIR: &str = "tabularis-database";
const SKILL_FILE: &str = "SKILL.md";
/// Far above any real skill; a project can put anything behind that name.
const MAX_SKILL_BYTES: u64 = 1024 * 1024;

/// Whether the skill is installed for every project or for one project folder.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum SkillScope {
    User,
    Project,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillState {
    Missing,
    /// Same content as the bundled skill, ignoring line endings.
    Current,
    /// A file is there with other content: edited, or from another version.
    Different,
}

#[derive(Clone, Debug, Serialize)]
pub struct SkillTarget {
    pub destination: String,
    /// Where the write really lands when a symlink is on the way.
    pub linked_to: Option<String>,
    pub state: SkillState,
    /// Hash of the existing file, sent back to confirm replacing that content.
    pub existing_digest: Option<String>,
}

impl SkillTarget {
    /// The path the user is told the file goes to.
    fn write_path(&self) -> &str {
        self.linked_to.as_deref().unwrap_or(&self.destination)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillOutcome {
    Installed,
    Unchanged,
    Replaced,
    /// Nothing was written: the existing file needs an explicit decision.
    Conflict,
}

#[derive(Clone, Debug, Serialize)]
pub struct SkillInstallResult {
    pub outcome: SkillOutcome,
    pub target: SkillTarget,
}

/// The directories user-level destinations are built from.
#[derive(Clone, Debug)]
pub struct SkillHome {
    pub home: PathBuf,
    /// `CLAUDE_CONFIG_DIR`, which replaces `~/.claude` when set.
    pub claude_config_dir: Option<PathBuf>,
}

impl SkillHome {
    pub fn from_env(home: PathBuf, claude_config_dir: Option<OsString>) -> Self {
        Self {
            home,
            claude_config_dir: claude_config_dir
                .map(PathBuf::from)
                .filter(|path| path.is_absolute()),
        }
    }
}

/// Sent to the UI, which shows its own translated message for it.
pub const SANDBOXED_HOME_ERROR: &str = "SKILL_SANDBOXED_HOME";

/// The Snap and Flatpak packages cannot write dot folders in the real home
/// folder (FlatPark's build has no home access), so a user-level skill would
/// land where no agent reads it. Each marker is compared with our own package:
/// a terminal from another sandboxed app hands its variables down.
pub fn check_sandbox(
    snap_name: Option<OsString>,
    flatpak_id: Option<OsString>,
    scope: SkillScope,
) -> Result<(), String> {
    let sandboxed = snap_name.is_some_and(|name| name == "tabularis")
        || flatpak_id.is_some_and(|id| id == "dev.tabularis.Tabularis");
    if scope == SkillScope::User && sandboxed {
        return Err(SANDBOXED_HOME_ERROR.to_string());
    }
    Ok(())
}

pub struct SkillRequest<'a> {
    pub client_id: &'a str,
    pub scope: SkillScope,
    pub project_dir: Option<&'a Path>,
}

/// Returns the folder the user picked (or already trusts) and the part below
/// it that the installer is responsible for.
fn destination(home: &SkillHome, request: &SkillRequest) -> Result<(PathBuf, PathBuf), String> {
    // https://code.claude.com/docs/en/skills
    // https://learn.chatgpt.com/docs/build-skills
    // https://docs.grok.com/build/agents-window/skills (Cursor)
    let client_dir = match request.client_id {
        "claude_code" => ".claude",
        "codex" => ".agents",
        "cursor" => ".cursor",
        other => return Err(format!("Skills are not supported for client: {other}")),
    };
    let skill = Path::new("skills").join(SKILL_DIR).join(SKILL_FILE);

    match request.scope {
        SkillScope::User => match &home.claude_config_dir {
            Some(config_dir) if request.client_id == "claude_code" => {
                Ok((config_dir.clone(), skill))
            }
            _ => Ok((home.home.clone(), Path::new(client_dir).join(skill))),
        },
        SkillScope::Project => {
            let project = request.project_dir.ok_or("Choose a project folder first")?;
            if !project.is_absolute() || !project.is_dir() {
                return Err(format!(
                    "Project folder does not exist: {}",
                    project.display()
                ));
            }
            Ok((project.to_path_buf(), Path::new(client_dir).join(skill)))
        }
    }
}

/// Resolves symlinks below `base`. `None` when there are none, so the plain
/// destination is also the real one.
fn resolve_links(base: &Path, relative: &Path) -> Result<Option<PathBuf>, String> {
    let mut current = base.to_path_buf();
    let mut resolved: Option<PathBuf> = None;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            continue;
        };
        current.push(name);
        if let Some(path) = resolved.as_mut() {
            path.push(name);
        }
        let real = resolved.clone().unwrap_or_else(|| current.clone());
        if fs::symlink_metadata(&real).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
            resolved = Some(fs::canonicalize(&real).map_err(|error| {
                format!("Failed to follow the link at {}: {error}", real.display())
            })?);
        }
    }
    Ok(resolved)
}

fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn without_carriage_returns(bytes: &[u8]) -> Vec<u8> {
    bytes
        .iter()
        .copied()
        .filter(|byte| *byte != b'\r')
        .collect()
}

/// Refuses devices, pipes and huge files: a link in a cloned project could
/// otherwise make inspecting it hang or exhaust memory.
fn read_skill(path: &Path) -> std::io::Result<Vec<u8>> {
    if !fs::metadata(path)?.is_file() {
        return Err(std::io::Error::other("Not a regular file"));
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(MAX_SKILL_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SKILL_BYTES {
        return Err(std::io::Error::other("The file is too large to be a skill"));
    }
    Ok(bytes)
}

pub fn inspect(
    home: &SkillHome,
    request: &SkillRequest,
    bundled: &str,
) -> Result<SkillTarget, String> {
    locate(home, request, bundled).map(|(target, _)| target)
}

/// Also returns the path to write, which the lossy strings in `SkillTarget`
/// cannot stand in for.
fn locate(
    home: &SkillHome,
    request: &SkillRequest,
    bundled: &str,
) -> Result<(SkillTarget, PathBuf), String> {
    let (base, relative) = destination(home, request)?;
    let path = base.join(&relative);
    let linked_to = resolve_links(&base, &relative)?;
    let real = linked_to.as_deref().unwrap_or(&path);

    let (state, existing_digest) = match read_skill(real) {
        Ok(bytes) => {
            let same =
                without_carriage_returns(&bytes) == without_carriage_returns(bundled.as_bytes());
            let state = if same {
                SkillState::Current
            } else {
                SkillState::Different
            };
            (state, Some(digest(&bytes)))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => (SkillState::Missing, None),
        Err(error) => return Err(format!("Failed to read {}: {error}", path.display())),
    };

    let target = SkillTarget {
        destination: path.to_string_lossy().into_owned(),
        // Drops the `\\?\` prefix that canonicalizing adds on Windows.
        linked_to: linked_to
            .as_deref()
            .map(|path| native_git_path(path).to_string_lossy().into_owned()),
        state,
        existing_digest,
    };
    Ok((target, linked_to.unwrap_or(path)))
}

/// Writes the bundled skill, only to the `reviewed_path` the user was shown (a
/// link may have moved since). An existing file is only replaced when
/// `replace_digest` matches its current content.
pub fn install(
    home: &SkillHome,
    request: &SkillRequest,
    bundled: &str,
    reviewed_path: &str,
    replace_digest: Option<&str>,
) -> Result<SkillInstallResult, String> {
    let (target, path) = locate(home, request, bundled)?;
    if target.write_path() != reviewed_path {
        return Ok(result(SkillOutcome::Conflict, target));
    }
    let replace = match target.state {
        SkillState::Current => return Ok(result(SkillOutcome::Unchanged, target)),
        SkillState::Missing => None,
        SkillState::Different => {
            let Some(approved) =
                replace_digest.filter(|digest| Some(*digest) == target.existing_digest.as_deref())
            else {
                return Ok(result(SkillOutcome::Conflict, target));
            };
            Some(approved)
        }
    };

    if !write_skill(&path, bundled, replace)? {
        // Another program wrote the file after it was inspected.
        let target = inspect(home, request, bundled)?;
        return Ok(result(SkillOutcome::Conflict, target));
    }

    let outcome = if replace.is_some() {
        SkillOutcome::Replaced
    } else {
        SkillOutcome::Installed
    };
    Ok(result(outcome, inspect(home, request, bundled)?))
}

fn result(outcome: SkillOutcome, target: SkillTarget) -> SkillInstallResult {
    SkillInstallResult { outcome, target }
}

/// Writes through a temporary file so a failure never leaves half a skill.
/// Returns `false`, writing nothing, if the file is not the expected one: there
/// already when a new one was wanted, or changed from the `replace` digest.
fn write_skill(path: &Path, content: &str, replace: Option<&str>) -> Result<bool, String> {
    let failed = |error: std::io::Error| format!("Failed to write {}: {error}", path.display());
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid destination: {}", path.display()))?;
    fs::create_dir_all(parent).map_err(failed)?;

    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(failed)?;
    file.write_all(content.as_bytes()).map_err(failed)?;
    file.as_file().sync_all().map_err(failed)?;
    set_permissions(file.path(), replace.and(Some(path))).map_err(failed)?;

    if let Some(approved) = replace {
        // Checked again right before the rename, to catch an editor's save.
        if !read_skill(path).is_ok_and(|bytes| digest(&bytes) == approved) {
            return Ok(false);
        }
        file.persist(path).map_err(|error| failed(error.error))?;
        return Ok(true);
    }
    match file.persist_noclobber(path) {
        Ok(_) => Ok(true),
        Err(error) if error.error.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(error) => Err(failed(error.error)),
    }
}

/// Temporary files are owner-only; give the skill the usual file mode, or keep
/// the mode of the file it replaces.
#[cfg(unix)]
fn set_permissions(temporary: &Path, existing: Option<&Path>) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let permissions = match existing {
        Some(path) => fs::metadata(path)?.permissions(),
        None => fs::Permissions::from_mode(0o644),
    };
    fs::set_permissions(temporary, permissions)
}

#[cfg(not(unix))]
fn set_permissions(_temporary: &Path, _existing: Option<&Path>) -> std::io::Result<()> {
    Ok(())
}
