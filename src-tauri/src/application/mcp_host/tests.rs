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
fn builds_codex_manual_command() {
    assert_eq!(
        build_manual_command("codex", "/Applications/Tabularis.app/tabularis").as_deref(),
        Some("codex mcp add tabularis -- /Applications/Tabularis.app/tabularis --mcp")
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

    assert!(is_command_client_installed(&config_path));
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
