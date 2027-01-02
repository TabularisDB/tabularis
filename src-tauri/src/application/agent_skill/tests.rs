use super::*;
use tempfile::TempDir;

const BUNDLED: &str = "---\nname: tabularis-database\n---\n\nBundled.\n";

fn home(directory: &TempDir) -> SkillHome {
    SkillHome::from_env(directory.path().to_path_buf(), None)
}

fn user(client_id: &str) -> SkillRequest<'_> {
    SkillRequest {
        client_id,
        scope: SkillScope::User,
        project_dir: None,
    }
}

fn project<'a>(client_id: &'a str, project_dir: &'a Path) -> SkillRequest<'a> {
    SkillRequest {
        client_id,
        scope: SkillScope::Project,
        project_dir: Some(project_dir),
    }
}

fn write(path: &Path, content: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

fn review_and_install(
    home: &SkillHome,
    request: &SkillRequest,
    bundled: &str,
    replace_digest: Option<&str>,
) -> Result<SkillInstallResult, String> {
    let shown = inspect(home, request, bundled)?;
    install(home, request, bundled, shown.write_path(), replace_digest)
}

#[test]
fn each_client_and_scope_has_its_documented_destination() {
    let user_home = TempDir::new().unwrap();
    let workspace = TempDir::new().unwrap();
    for (client, folder) in [
        ("claude_code", ".claude"),
        ("codex", ".agents"),
        ("cursor", ".cursor"),
    ] {
        let relative = Path::new(folder).join("skills/tabularis-database/SKILL.md");
        for (request, base) in [
            (user(client), user_home.path()),
            (project(client, workspace.path()), workspace.path()),
        ] {
            let target = inspect(&home(&user_home), &request, BUNDLED).unwrap();
            assert_eq!(Path::new(&target.destination), base.join(&relative));
            assert_eq!(target.state, SkillState::Missing);
        }
    }
    // Inspecting never creates anything.
    assert_eq!(fs::read_dir(user_home.path()).unwrap().count(), 0);
    assert_eq!(fs::read_dir(workspace.path()).unwrap().count(), 0);
}

#[test]
fn claude_config_dir_moves_only_the_claude_user_skill() {
    let user_home = TempDir::new().unwrap();
    let config = TempDir::new().unwrap();
    let home = SkillHome::from_env(
        user_home.path().to_path_buf(),
        Some(config.path().as_os_str().to_owned()),
    );

    let claude = inspect(&home, &user("claude_code"), BUNDLED).unwrap();
    assert_eq!(
        Path::new(&claude.destination),
        config.path().join("skills/tabularis-database/SKILL.md")
    );
    let codex = inspect(&home, &user("codex"), BUNDLED).unwrap();
    assert!(Path::new(&codex.destination).starts_with(user_home.path()));
}

#[test]
fn a_relative_claude_config_dir_is_ignored() {
    let home = SkillHome::from_env(PathBuf::from("/home/test"), Some("relative".into()));
    assert!(home.claude_config_dir.is_none());
}

#[test]
fn only_user_installs_from_our_sandboxed_packages_are_unavailable() {
    let snap = || Some(OsString::from("tabularis"));
    let flatpak = || Some(OsString::from("dev.tabularis.Tabularis"));
    for (snap_name, flatpak_id) in [(snap(), None), (None, flatpak())] {
        assert_eq!(
            check_sandbox(snap_name.clone(), flatpak_id.clone(), SkillScope::User),
            Err(SANDBOXED_HOME_ERROR.to_string())
        );
        assert!(check_sandbox(snap_name, flatpak_id, SkillScope::Project).is_ok());
    }
    // A terminal from another sandboxed app hands its variables down.
    let editor = check_sandbox(
        Some("code".into()),
        Some("com.visualstudio.code".into()),
        SkillScope::User,
    );
    assert!(editor.is_ok());
    assert!(check_sandbox(None, None, SkillScope::User).is_ok());
}

#[test]
fn installs_once_and_leaves_everything_else_alone() {
    let directory = TempDir::new().unwrap();
    let workspace = directory.path().join("my project with spaces");
    let other_skill = workspace.join(".agents/skills/other/SKILL.md");
    let mcp_config = directory.path().join(".codex/config.toml");
    write(&other_skill, "other");
    write(&mcp_config, "[mcp_servers.tabularis]\n");
    let request = project("codex", &workspace);

    let first = review_and_install(&home(&directory), &request, BUNDLED, None).unwrap();
    assert_eq!(first.outcome, SkillOutcome::Installed);
    assert_eq!(first.target.state, SkillState::Current);
    assert_eq!(
        fs::read_to_string(&first.target.destination).unwrap(),
        BUNDLED
    );

    let second = review_and_install(&home(&directory), &request, BUNDLED, None).unwrap();
    assert_eq!(second.outcome, SkillOutcome::Unchanged);
    assert_eq!(fs::read_to_string(other_skill).unwrap(), "other");
    assert_eq!(
        fs::read_to_string(mcp_config).unwrap(),
        "[mcp_servers.tabularis]\n"
    );
    let skill_folder = Path::new(&second.target.destination).parent().unwrap();
    assert_eq!(fs::read_dir(skill_folder).unwrap().count(), 1);
}

#[test]
fn line_endings_alone_are_not_a_modification() {
    let directory = TempDir::new().unwrap();
    let path = directory
        .path()
        .join(".claude/skills/tabularis-database/SKILL.md");
    write(&path, &BUNDLED.replace('\n', "\r\n"));

    let result =
        review_and_install(&home(&directory), &user("claude_code"), BUNDLED, None).unwrap();
    assert_eq!(result.outcome, SkillOutcome::Unchanged);
}

#[test]
fn a_modified_file_is_replaced_only_with_the_digest_that_was_shown() {
    let directory = TempDir::new().unwrap();
    let path = directory
        .path()
        .join(".cursor/skills/tabularis-database/SKILL.md");
    write(&path, "my notes");
    let home = home(&directory);
    let request = user("cursor");

    let refused = review_and_install(&home, &request, BUNDLED, None).unwrap();
    assert_eq!(refused.outcome, SkillOutcome::Conflict);
    assert_eq!(fs::read_to_string(&path).unwrap(), "my notes");

    write(&path, "my newer notes");
    let stale = review_and_install(
        &home,
        &request,
        BUNDLED,
        refused.target.existing_digest.as_deref(),
    )
    .unwrap();
    assert_eq!(stale.outcome, SkillOutcome::Conflict);
    assert_eq!(fs::read_to_string(&path).unwrap(), "my newer notes");

    let replaced = review_and_install(
        &home,
        &request,
        BUNDLED,
        stale.target.existing_digest.as_deref(),
    )
    .unwrap();
    assert_eq!(replaced.outcome, SkillOutcome::Replaced);
    assert_eq!(fs::read_to_string(&path).unwrap(), BUNDLED);
}

#[test]
fn a_save_during_replacement_is_not_overwritten() {
    let directory = TempDir::new().unwrap();
    let path = directory.path().join("SKILL.md");
    write(&path, "saved just now");

    let written = write_skill(&path, BUNDLED, Some(&digest(b"what was shown"))).unwrap();
    assert!(!written);
    assert_eq!(fs::read_to_string(&path).unwrap(), "saved just now");
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
}

#[test]
fn rejects_unknown_clients_and_bad_project_folders() {
    let directory = TempDir::new().unwrap();
    let home = home(&directory);
    let missing = directory.path().join("nope");

    for request in [
        user("claude"),
        project("codex", &missing),
        project("codex", Path::new("relative")),
        SkillRequest {
            client_id: "codex",
            scope: SkillScope::Project,
            project_dir: None,
        },
    ] {
        assert!(review_and_install(&home, &request, BUNDLED, None).is_err());
    }
    assert!(!missing.exists());
}

/// A file where a folder is expected fails for every user, including root.
#[test]
fn reports_a_destination_it_cannot_use() {
    let directory = TempDir::new().unwrap();
    write(&directory.path().join(".claude"), "not a folder");

    assert!(review_and_install(&home(&directory), &user("claude_code"), BUNDLED, None).is_err());
    assert_eq!(
        fs::read_to_string(directory.path().join(".claude")).unwrap(),
        "not a folder"
    );
}

#[cfg(unix)]
#[test]
fn reports_denied_access_without_writing() {
    use std::os::unix::fs::PermissionsExt;
    let directory = TempDir::new().unwrap();
    let folder = directory.path().join(".claude");
    fs::create_dir(&folder).unwrap();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o500)).unwrap();
    // Permission bits do not restrict root.
    let restricted = fs::File::create(folder.join("probe")).is_err();

    let result = review_and_install(&home(&directory), &user("claude_code"), BUNDLED, None);
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();

    if restricted {
        assert!(result.is_err());
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 0);
    }
}

#[cfg(unix)]
#[test]
fn shows_where_a_linked_skill_folder_really_is() {
    let directory = TempDir::new().unwrap();
    let shared = directory.path().join(".agents/skills/tabularis-database");
    write(&shared.join("SKILL.md"), "older version");
    let link = directory.path().join(".claude/skills/tabularis-database");
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&shared, &link).unwrap();
    let home = home(&directory);
    let request = user("claude_code");

    let target = inspect(&home, &request, BUNDLED).unwrap();
    let real = fs::canonicalize(shared.join("SKILL.md")).unwrap();
    assert_eq!(target.linked_to.as_deref(), real.to_str());
    assert_eq!(target.state, SkillState::Different);

    let result =
        review_and_install(&home, &request, BUNDLED, target.existing_digest.as_deref()).unwrap();
    assert_eq!(result.outcome, SkillOutcome::Replaced);
    assert_eq!(
        fs::read_to_string(shared.join("SKILL.md")).unwrap(),
        BUNDLED
    );
    assert!(fs::symlink_metadata(&link)
        .unwrap()
        .file_type()
        .is_symlink());
}

#[test]
fn refuses_to_read_a_file_too_large_to_be_a_skill() {
    let directory = TempDir::new().unwrap();
    let path = directory
        .path()
        .join(".claude/skills/tabularis-database/SKILL.md");
    write(&path, &"x".repeat(MAX_SKILL_BYTES as usize + 1));

    let error = inspect(&home(&directory), &user("claude_code"), BUNDLED).unwrap_err();
    assert!(error.contains("too large"), "{error}");
}

#[cfg(unix)]
#[test]
fn refuses_to_read_a_device_behind_a_link() {
    let directory = TempDir::new().unwrap();
    let link = directory
        .path()
        .join(".claude/skills/tabularis-database/SKILL.md");
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink("/dev/zero", &link).unwrap();

    let error = inspect(&home(&directory), &user("claude_code"), BUNDLED).unwrap_err();
    assert!(error.contains("Not a regular file"), "{error}");
}

#[cfg(unix)]
#[test]
fn a_link_moved_after_review_needs_another_look() {
    let directory = TempDir::new().unwrap();
    let (first, second) = (
        directory.path().join("first"),
        directory.path().join("second"),
    );
    fs::create_dir_all(&first).unwrap();
    fs::create_dir_all(&second).unwrap();
    let link = directory.path().join(".claude");
    std::os::unix::fs::symlink(&first, &link).unwrap();
    let home = home(&directory);
    let request = user("claude_code");
    let shown = inspect(&home, &request, BUNDLED).unwrap();

    fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(&second, &link).unwrap();
    let result = install(&home, &request, BUNDLED, shown.write_path(), None).unwrap();

    assert_eq!(result.outcome, SkillOutcome::Conflict);
    assert_eq!(fs::read_dir(&second).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn does_not_write_through_a_broken_link() {
    let directory = TempDir::new().unwrap();
    let link = directory.path().join(".claude/skills/tabularis-database");
    fs::create_dir_all(link.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(directory.path().join("gone"), &link).unwrap();

    assert!(review_and_install(&home(&directory), &user("claude_code"), BUNDLED, None).is_err());
    assert!(!directory.path().join("gone").exists());
}
