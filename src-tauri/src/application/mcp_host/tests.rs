use super::*;

#[test]
fn antigravity_uses_global_gemini_config() {
    let clients = get_all_clients();
    let client = clients.iter().find(|c| c.id == "antigravity").unwrap();
    let base = BaseDirs::new().unwrap();
    assert_eq!(
        client.config_path,
        Some(base.home_dir().join(".gemini/config/mcp_config.json"))
    );
}

#[test]
fn lists_codex_as_command_client() {
    let clients = get_all_clients();
    let codex = clients
        .iter()
        .find(|client| client.id == "codex")
        .expect("Codex should be listed as an MCP client");

    assert_eq!(codex.name, "Codex");
    assert_eq!(codex.client_type, "command");
    assert!(
        codex
            .config_path
            .as_ref()
            .is_some_and(|path| path.ends_with(".codex/config.toml")),
        "Codex config path should point to ~/.codex/config.toml"
    );
}

#[test]
fn lists_grok_as_command_client() {
    let clients = get_all_clients();
    let grok = clients
        .iter()
        .find(|client| client.id == "grok")
        .expect("Grok Build should be listed as an MCP client");

    assert_eq!(grok.name, "Grok Build (terminal)");
    assert_eq!(grok.client_type, "command");
    assert!(
        grok.config_path
            .as_ref()
            .is_some_and(|path| path.ends_with(".grok/config.toml")),
        "Grok Build config path should point to ~/.grok/config.toml"
    );
}

#[test]
fn lists_cursor_as_grok_build_file_client() {
    let clients = get_all_clients();
    let cursor = clients
        .iter()
        .find(|client| client.id == "cursor")
        .expect("Cursor should be listed as an MCP client");

    assert_eq!(cursor.name, "Grok Build (Cursor)");
    assert_eq!(cursor.client_type, "file");
    assert!(
        cursor
            .config_path
            .as_ref()
            .is_some_and(|path| path.ends_with(".cursor/mcp.json")),
        "Grok Build still reads its MCP config from ~/.cursor/mcp.json"
    );
}

#[test]
fn lists_windsurf_as_devin_desktop_file_client() {
    let clients = get_all_clients();
    let devin = clients
        .iter()
        .find(|client| client.id == "windsurf")
        .expect("Devin Desktop should be listed under the windsurf id");

    // Only macOS differs from the OS config directory: Devin uses the XDG one there too.
    let base = BaseDirs::new().unwrap();
    let config_dir = if cfg!(target_os = "macos") {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| base.home_dir().join(".config"))
    } else {
        base.config_dir().to_path_buf()
    };

    assert_eq!(devin.name, "Devin Desktop (Windsurf)");
    assert_eq!(devin.client_type, "file");
    assert_eq!(
        devin.config_path,
        Some(config_dir.join("devin").join("mcp_config.json"))
    );
}

#[test]
fn detects_when_creating_the_devin_folder_would_skip_the_windsurf_import() {
    let app_data = tempfile::tempdir().unwrap();
    let devin_dir = app_data.path().join("devin");
    let config_path = devin_dir.join("mcp_config.json");

    assert!(
        !would_skip_windsurf_import(&config_path),
        "nothing to import without Windsurf data"
    );

    fs::create_dir(app_data.path().join("Windsurf")).unwrap();
    assert!(would_skip_windsurf_import(&config_path));

    fs::create_dir(&devin_dir).unwrap();
    assert!(
        !would_skip_windsurf_import(&config_path),
        "Devin Desktop has already created its folder"
    );
}

#[cfg(not(windows))]
#[test]
fn devin_config_follows_xdg_on_linux_and_macos() {
    let home = Path::new("/Users/demo");
    let os_config_dir = Path::new("/Users/demo/Library/Application Support");
    let default = PathBuf::from("/Users/demo/.config/devin/mcp_config.json");

    for (xdg_config_home, expected) in [
        (None, default.clone()),
        (Some(""), default.clone()),
        (Some("relative/config"), default),
        (
            Some("/xdg/config"),
            PathBuf::from("/xdg/config/devin/mcp_config.json"),
        ),
    ] {
        assert_eq!(
            devin_config_path(
                home,
                os_config_dir,
                xdg_config_home.map(OsString::from),
                false
            ),
            expected,
            "XDG_CONFIG_HOME={xdg_config_home:?}"
        );
    }
}

#[test]
fn devin_config_uses_roaming_app_data_on_windows() {
    let app_data = Path::new("AppData").join("Roaming");

    assert_eq!(
        devin_config_path(
            Path::new("home"),
            &app_data,
            Some(OsString::from("/xdg/config")),
            true
        ),
        app_data.join("devin").join("mcp_config.json")
    );
}

#[test]
fn builds_codex_manual_command() {
    assert_eq!(
        build_manual_command("codex", "/Applications/Tabularis.app/tabularis").as_deref(),
        Some("codex mcp add tabularis -- /Applications/Tabularis.app/tabularis --mcp")
    );
}

#[test]
fn builds_grok_manual_command() {
    assert_eq!(
        build_manual_command("grok", "/Applications/Tabularis.app/tabularis").as_deref(),
        Some("grok mcp add tabularis -- /Applications/Tabularis.app/tabularis --mcp")
    );
}

#[test]
fn builds_claude_code_manual_command() {
    assert_eq!(
        build_manual_command("claude_code", "/Applications/Tabularis.app/tabularis").as_deref(),
        Some(
            "claude mcp add --scope user tabularis /Applications/Tabularis.app/tabularis -- --mcp"
        )
    );
}

#[cfg(not(windows))]
#[test]
fn unix_manual_command_quotes_executable_for_both_clients() {
    for client_id in ["codex", "grok", "claude_code"] {
        for executable in [
            "/Applications/My App/tabularis",
            "/Applications/Bob's App/tabularis",
        ] {
            let (program, args) = build_command_client_invocation(client_id, executable).unwrap();
            let mut expected = vec![program];
            expected.extend(args);
            let command = build_manual_command(client_id, executable).unwrap();
            assert_eq!(shlex::split(&command), Some(expected), "{command}");
        }
    }
}

#[test]
fn windows_manual_command_quotes_paths_with_spaces_without_touching_backslashes() {
    let executable = r"C:\Program Files\Tabularis\tabularis.exe";
    assert_eq!(
        quote_manual_arg(executable, true).as_deref(),
        Some(r#""C:\Program Files\Tabularis\tabularis.exe""#)
    );
}

#[test]
fn detects_codex_toml_config() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("config.toml");
    fs::write(
        &config_path,
        r#"
[mcp_servers.tabularis]
command = "/Applications/Tabularis.app/tabularis"
args = ["--mcp"]
"#,
    )
    .unwrap();

    assert!(is_client_installed("codex", &config_path));
}

#[test]
fn detects_and_validates_grok_toml_config() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("config.toml");

    fs::write(
        &config_path,
        r#"
[mcp_servers.tabularis]
command = "/Applications/Tabularis.app/tabularis"
args = ["--mcp"]
"#,
    )
    .unwrap();
    assert!(is_client_installed("grok", &config_path));

    for invalid in [
        "[mcp_servers]\nother = 'tabularis'",
        "[mcp_servers]\ntabularis = \"/app/tabularis\"",
        "[mcp_servers.tabularis",
    ] {
        fs::write(&config_path, invalid).unwrap();
        assert!(!is_client_installed("grok", &config_path), "{invalid}");
    }
}

#[test]
fn detects_codex_single_quoted_and_inline_tables() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("config.toml");

    for config in [
        "[mcp_servers.'tabularis']\ncommand = \"/app/tabularis\"",
        "mcp_servers = { tabularis = { command = \"/app/tabularis\" } }",
    ] {
        fs::write(&config_path, config).unwrap();
        assert!(is_client_installed("codex", &config_path), "{config}");
    }
}

#[test]
fn ignores_codex_comments_unrelated_strings_and_non_tables() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("config.toml");

    for config in [
        "# [mcp_servers.tabularis]\n[mcp_servers]\nother = 'tabularis'",
        "[mcp_servers]\ntabularis = \"/app/tabularis\"",
        "[mcp_servers]\ntabularis = [\"tabularis\"]",
        "[mcp_servers.tabularis",
    ] {
        fs::write(&config_path, config).unwrap();
        assert!(!is_client_installed("codex", &config_path), "{config}");
    }
}

#[test]
fn detects_json_clients_only_at_top_level() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("config.json");

    for client_id in ["claude", "claude_code", "cursor", "windsurf", "antigravity"] {
        fs::write(&config_path, r#"{"mcpServers": {"tabularis": {}}}"#).unwrap();
        assert!(is_client_installed(client_id, &config_path), "{client_id}");

        // Nested entries such as Claude Code project-scoped mcpServers must be ignored.
        fs::write(
            &config_path,
            r#"{"projects": {"/tmp/project": {"mcpServers": {"tabularis": {}}}}}"#,
        )
        .unwrap();
        assert!(!is_client_installed(client_id, &config_path), "{client_id}");
    }
}

#[test]
fn rejects_json_comments_strings_non_objects_and_malformed_configs() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("config.json");

    for config in [
        r#"{"note": "tabularis", "mcpServers": {"other": {}}}"#,
        r#"{"mcpServers": {"tabularis": "enabled"}}"#,
        r#"{"mcpServers": {"tabularis": null}}"#,
        r#"{"mcpServers": []}"#,
        "[]",
        "// comment\n{\"mcpServers\": {\"tabularis\": {}}}",
        r#"{"mcpServers": {"tabularis": {}}"#,
    ] {
        fs::write(&config_path, config).unwrap();
        assert!(
            !is_client_installed("claude_code", &config_path),
            "{config}"
        );
    }
}

#[test]
fn missing_config_files_are_not_installed() {
    let temp_dir = tempfile::tempdir().unwrap();
    let missing_path = temp_dir.path().join("missing");

    assert!(!is_client_installed("codex", &missing_path));
    assert!(!is_client_installed("grok", &missing_path));
    assert!(!is_client_installed("claude_code", &missing_path));
}

#[test]
fn rejects_unknown_host_client_without_writing_configuration() {
    let error = install_config_blocking("unknown-client")
        .expect_err("unknown MCP clients must be rejected");

    assert_eq!(error, "Unknown client: unknown-client");
}

#[test]
fn claude_desktop_config_is_directly_under_the_os_claude_directory() {
    let clients = get_all_clients();
    let claude = clients.iter().find(|client| client.id == "claude").unwrap();
    assert_eq!(
        claude.config_path,
        Some(
            BaseDirs::new()
                .unwrap()
                .config_dir()
                .join("Claude")
                .join("claude_desktop_config.json")
        )
    );
}

#[test]
fn file_install_rejects_invalid_configs_without_modifying_files() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("mcp.json");
    let invalid_configs = [
        r#"{"mcpServers": {},}"#,
        "",
        "[]",
        r#"{"mcpServers": null}"#,
        r#"{"mcpServers": []}"#,
    ];

    for original in invalid_configs {
        fs::write(&config_path, original).unwrap();

        let error = write_file_client_config(&config_path, "/app/tabularis")
            .expect_err("invalid configs must be rejected");

        assert!(
            error.contains(&config_path.display().to_string()),
            "{error}"
        );
        assert_eq!(fs::read_to_string(&config_path).unwrap(), original);
    }
}

#[test]
fn file_install_merges_config_and_updates_tabularis_entry() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("mcp.json");
    fs::write(
        &config_path,
        json!({
            "theme": "dark",
            "mcpServers": {
                "other": {"command": "other"},
                "tabularis": {"command": "/old/tabularis", "args": []}
            }
        })
        .to_string(),
    )
    .unwrap();

    write_file_client_config(&config_path, "/app/tabularis").unwrap();

    let config: Value = serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
    assert_eq!(
        config,
        json!({
            "theme": "dark",
            "mcpServers": {
                "other": {"command": "other"},
                "tabularis": {"command": "/app/tabularis", "args": ["--mcp"]}
            }
        })
    );
}

#[test]
fn file_install_creates_missing_config_and_parent_directories() {
    let temp_dir = tempfile::tempdir().unwrap();
    let config_path = temp_dir.path().join("nested").join("mcp.json");

    write_file_client_config(&config_path, "/app/tabularis").unwrap();

    let config: Value = serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
    assert_eq!(
        config,
        json!({
            "mcpServers": {
                "tabularis": {"command": "/app/tabularis", "args": ["--mcp"]}
            }
        })
    );
}
