use crate::application::agent_skill::{
    self, BundledSkill, SkillHome, SkillInstallResult, SkillRequest, SkillScope, SkillTarget,
};
use crate::paths::get_app_config_dir;
use directories::BaseDirs;
use std::path::PathBuf;

// Embedded here rather than in `application/`: the web build (and its Docker
// context) does not carry the repository's `skills/` folder.
const DATABASE_SKILL: BundledSkill = BundledSkill {
    content: include_str!("../../../../../skills/tabularis-database/SKILL.md"),
    // Raise this whenever SKILL.md changes; a test below fails until you do.
    revision: 1,
};
const RECORDS_FILE: &str = "agent_skill_installs.json";

#[tauri::command]
pub async fn inspect_agent_skill(
    client_id: String,
    scope: SkillScope,
    project_dir: Option<PathBuf>,
) -> Result<SkillTarget, String> {
    blocking(scope, move |home| {
        let request = SkillRequest {
            client_id: &client_id,
            scope,
            project_dir: project_dir.as_deref(),
        };
        agent_skill::inspect(&home, &request, &DATABASE_SKILL)
    })
    .await
}

#[tauri::command]
pub async fn install_agent_skill(
    client_id: String,
    scope: SkillScope,
    project_dir: Option<PathBuf>,
    reviewed_path: String,
    replace_digest: Option<String>,
) -> Result<SkillInstallResult, String> {
    blocking(scope, move |home| {
        let request = SkillRequest {
            client_id: &client_id,
            scope,
            project_dir: project_dir.as_deref(),
        };
        agent_skill::install(
            &home,
            &request,
            &DATABASE_SKILL,
            &reviewed_path,
            replace_digest.as_deref(),
        )
    })
    .await
}

async fn blocking<T: Send + 'static>(
    scope: SkillScope,
    work: impl FnOnce(SkillHome) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(move || {
        agent_skill::check_sandbox(
            std::env::var_os("SNAP_NAME"),
            std::env::var_os("FLATPAK_ID"),
            scope,
        )?;
        let base = BaseDirs::new().ok_or("Could not determine the home directory")?;
        work(SkillHome::from_env(
            base.home_dir().to_path_buf(),
            std::env::var_os("CLAUDE_CONFIG_DIR"),
            get_app_config_dir().join(RECORDS_FILE),
        ))
    })
    .await
    .map_err(|error| format!("Failed to access the skill folder: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_changed_skill_needs_a_new_revision() {
        assert_eq!(
            (
                DATABASE_SKILL.revision,
                agent_skill::content_digest(DATABASE_SKILL.content.as_bytes()).as_str()
            ),
            (
                1,
                "dd41f0663d572f92b4a18092c98510ea24ef2fc9653fd9ffe122afeb8c9ea29f"
            ),
            "SKILL.md changed: raise its revision and update this digest"
        );
    }
}
