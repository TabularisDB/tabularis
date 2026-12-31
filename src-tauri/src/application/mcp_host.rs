use directories::BaseDirs;
use serde::Serialize;
use serde_json::{json, Value};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

#[cfg(test)]
mod tests;

/// Host-side MCP client configuration operations shared by desktop and Web UI transports.
#[derive(Clone, Debug)]
pub enum McpHostCommand {
    GetStatus,
    InstallConfig { client_id: String },
}

/// "file" means a standard mcpServers JSON file; "command" uses a client CLI.
#[derive(Clone, Debug, Serialize)]
pub struct McpClientStatus {
    pub client_id: String,
    pub client_name: String,
    pub installed: bool,
    pub config_path: Option<String>,
    pub executable_path: String,
    pub client_type: String,
    pub manual_command: Option<String>,
}

struct McpClient {
    id: &'static str,
    name: &'static str,
    config_path: Option<PathBuf>,
    client_type: &'static str,
}

pub async fn execute(command: McpHostCommand) -> Result<Value, String> {
    match command {
        McpHostCommand::GetStatus => serde_json::to_value(get_status().await?)
            .map_err(|error| format!("Failed to serialize MCP status: {error}")),
        McpHostCommand::InstallConfig { client_id } => {
            serde_json::to_value(install_config(client_id).await?)
                .map_err(|error| format!("Failed to serialize MCP install result: {error}"))
        }
    }
}

pub async fn get_status() -> Result<Vec<McpClientStatus>, String> {
    tokio::task::spawn_blocking(get_status_blocking)
        .await
        .map_err(|error| format!("Failed to inspect MCP host configuration: {error}"))?
}

pub async fn install_config(client_id: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || install_config_blocking(&client_id))
        .await
        .map_err(|error| format!("Failed to update MCP host configuration: {error}"))?
}

fn get_status_blocking() -> Result<Vec<McpClientStatus>, String> {
    let executable_path = std::env::current_exe()
        .map_err(|error| format!("Failed to get executable path: {error}"))?
        .to_string_lossy()
        .to_string();

    Ok(get_all_clients()
        .into_iter()
        .map(|client| {
            let installed = client
                .config_path
                .as_deref()
                .is_some_and(|path| is_client_installed(client.id, path));
            McpClientStatus {
                client_id: client.id.to_string(),
                client_name: client.name.to_string(),
                installed,
                config_path: client
                    .config_path
                    .map(|path| path.to_string_lossy().to_string()),
                executable_path: executable_path.clone(),
                client_type: client.client_type.to_string(),
                manual_command: build_manual_command(client.id, &executable_path),
            }
        })
        .collect())
}

fn install_config_blocking(client_id: &str) -> Result<String, String> {
    let executable_path = std::env::current_exe()
        .map_err(|error| format!("Failed to get executable path: {error}"))?;
    let executable = executable_path.to_string_lossy().to_string();
    let clients = get_all_clients();
    let client = clients
        .iter()
        .find(|client| client.id == client_id)
        .ok_or_else(|| format!("Unknown client: {client_id}"))?;

    if client.client_type == "command" {
        let (program, args) = build_command_client_invocation(client.id, &executable)
            .ok_or_else(|| format!("Unsupported command client: {}", client.id))?;
        let manual_command = build_manual_command(client.id, &executable)
            .unwrap_or_else(|| format!("{} {}", program, args.join(" ")));
        let output = std::process::Command::new(&program)
            .args(&args)
            .output()
            .map_err(|error| {
                format!(
                    "{} CLI not found. Run manually:\n{}\n(Error: {})",
                    client.name, manual_command, error
                )
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!("{program} mcp add failed: {stderr}"));
        }

        return Ok(client.name.to_string());
    }

    let config_path = client
        .config_path
        .as_ref()
        .ok_or("Could not determine config path for this OS")?;
    if cfg!(windows) && client.id == "windsurf" && would_skip_windsurf_import(config_path) {
        return Err(
            "Open Devin Desktop once and choose whether to migrate from Windsurf, then try again."
                .to_string(),
        );
    }
    write_file_client_config(config_path, &executable)?;
    Ok(client.name.to_string())
}

fn write_file_client_config(config_path: &Path, executable: &str) -> Result<(), String> {
    let path = config_path.display();
    let mut config: Value = match fs::read(config_path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| format!("Failed to parse MCP config at {path}: {error}"))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = config_path.parent() {
                fs::create_dir_all(parent).map_err(|error| {
                    format!(
                        "Failed to create MCP config directory at {}: {error}",
                        parent.display()
                    )
                })?;
            }
            json!({})
        }
        Err(error) => return Err(format!("Failed to read MCP config at {path}: {error}")),
    };

    let servers = config
        .as_object_mut()
        .ok_or_else(|| format!("MCP config at {path} must be a JSON object"))?
        .entry("mcpServers")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| format!("MCP config at {path} has a non-object mcpServers value"))?;
    servers.insert(
        "tabularis".to_string(),
        json!({
            "command": executable,
            "args": ["--mcp"]
        }),
    );

    let content = serde_json::to_string_pretty(&config)
        .map_err(|error| format!("Failed to serialize MCP config at {path}: {error}"))?;
    fs::write(config_path, content)
        .map_err(|error| format!("Failed to write MCP config at {path}: {error}"))
}

fn get_all_clients() -> Vec<McpClient> {
    let base = BaseDirs::new();
    let claude_path = base.as_ref().map(|base| {
        base.config_dir()
            .join("Claude")
            .join("claude_desktop_config.json")
    });

    vec![
        McpClient {
            id: "claude",
            name: "Claude Desktop",
            config_path: claude_path,
            client_type: "file",
        },
        McpClient {
            id: "claude_code",
            name: "Claude Code",
            config_path: base
                .as_ref()
                .map(|base| base.home_dir().join(".claude.json")),
            client_type: "command",
        },
        McpClient {
            id: "codex",
            name: "Codex",
            config_path: base
                .as_ref()
                .map(|base| base.home_dir().join(".codex/config.toml")),
            client_type: "command",
        },
        McpClient {
            id: "grok",
            name: "Grok Build (terminal)",
            config_path: base
                .as_ref()
                .map(|base| base.home_dir().join(".grok/config.toml")),
            client_type: "command",
        },
        McpClient {
            id: "cursor",
            name: "Grok Build (Cursor)",
            config_path: base
                .as_ref()
                .map(|base| base.home_dir().join(".cursor/mcp.json")),
            client_type: "file",
        },
        McpClient {
            id: "windsurf",
            name: "Devin Desktop (Windsurf)",
            config_path: base.as_ref().map(|base| {
                devin_config_path(
                    base.home_dir(),
                    base.config_dir(),
                    std::env::var_os("XDG_CONFIG_HOME"),
                    cfg!(windows),
                )
            }),
            client_type: "file",
        },
        McpClient {
            id: "antigravity",
            name: "Antigravity",
            config_path: base
                .as_ref()
                .map(|base| base.home_dir().join(".gemini/config/mcp_config.json")),
            client_type: "file",
        },
    ]
}

/// Devin Desktop uses the XDG config directory on macOS as well as Linux, so
/// `BaseDirs::config_dir` (`~/Library/Application Support` there) only fits Windows.
fn devin_config_path(
    home_dir: &Path,
    os_config_dir: &Path,
    xdg_config_home: Option<OsString>,
    windows: bool,
) -> PathBuf {
    let config_dir = if windows {
        os_config_dir.to_path_buf()
    } else {
        // The XDG spec says to ignore an empty or relative value.
        xdg_config_home
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| home_dir.join(".config"))
    };
    config_dir.join("devin").join("mcp_config.json")
}

/// On Windows the MCP file lives in Devin Desktop's own data folder (`%APPDATA%\Devin`,
/// same name ignoring case). Devin offers to import the Windsurf settings on its first
/// launch only while that folder is missing, so creating it first would lose the import.
fn would_skip_windsurf_import(devin_config_path: &Path) -> bool {
    devin_config_path.parent().is_some_and(|devin_dir| {
        !devin_dir.exists() && devin_dir.with_file_name("Windsurf").is_dir()
    })
}

fn is_client_installed(client_id: &str, path: &Path) -> bool {
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };

    match client_id {
        "codex" | "grok" => content.parse::<toml::Table>().is_ok_and(|config| {
            config
                .get("mcp_servers")
                .and_then(|servers| servers.get("tabularis"))
                .is_some_and(toml::Value::is_table)
        }),
        _ => serde_json::from_str::<Value>(&content).is_ok_and(|config| {
            config
                .pointer("/mcpServers/tabularis")
                .is_some_and(Value::is_object)
        }),
    }
}

fn build_command_client_invocation(
    client_id: &str,
    executable: &str,
) -> Option<(String, Vec<String>)> {
    match client_id {
        "claude_code" => Some((
            "claude".to_string(),
            vec![
                "mcp",
                "add",
                "--scope",
                "user",
                "tabularis",
                executable,
                "--",
                "--mcp",
            ]
            .into_iter()
            .map(str::to_string)
            .collect(),
        )),
        "codex" => Some((
            "codex".to_string(),
            vec!["mcp", "add", "tabularis", "--", executable, "--mcp"]
                .into_iter()
                .map(str::to_string)
                .collect(),
        )),
        "grok" => Some((
            "grok".to_string(),
            vec!["mcp", "add", "tabularis", "--", executable, "--mcp"]
                .into_iter()
                .map(str::to_string)
                .collect(),
        )),
        _ => None,
    }
}

fn build_manual_command(client_id: &str, executable: &str) -> Option<String> {
    let (program, args) = build_command_client_invocation(client_id, executable)?;
    let windows = cfg!(windows);
    std::iter::once(program)
        .chain(args)
        .map(|arg| quote_manual_arg(&arg, windows))
        .collect::<Option<Vec<_>>>()
        .map(|parts| parts.join(" "))
}

fn quote_manual_arg(arg: &str, windows: bool) -> Option<String> {
    if windows {
        if arg.contains(' ') {
            Some(format!("\"{arg}\""))
        } else {
            Some(arg.to_string())
        }
    } else {
        shlex::try_quote(arg).ok().map(|quoted| quoted.into_owned())
    }
}
