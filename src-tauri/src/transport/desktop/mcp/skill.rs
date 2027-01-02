use crate::application::agent_skill::{
    self, SkillHome, SkillInstallResult, SkillRequest, SkillScope, SkillTarget,
};
use directories::BaseDirs;
use std::path::PathBuf;

// Embedded here rather than in `application/`: the web build (and its Docker
// context) does not carry the repository's `skills/` folder.
const DATABASE_SKILL: &str = include_str!("../../../../../skills/tabularis-database/SKILL.md");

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
        agent_skill::inspect(&home, &request, DATABASE_SKILL)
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
            DATABASE_SKILL,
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
        ))
    })
    .await
    .map_err(|error| format!("Failed to access the skill folder: {error}"))?
}
