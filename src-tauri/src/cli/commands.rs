//! Headless `tabularis connections` and `tabularis capabilities` commands.
//!
//! These are the first CLI commands. They run without a Tauri runtime, reuse
//! the normal application bootstrap (built-in and plugin drivers), and never
//! open a database connection themselves: `capabilities` is answered from the
//! saved connection and the driver manifest.

use crate::application::cli_access::{
    cli_capabilities, ensure_cli_connection_allowed, filter_cli_connections,
    resolve_cli_connection, CliConnectionError,
};
use crate::application::output::{FailureKind, OutputColumn, OutputTable};
use crate::config::{self, AppConfig};
use crate::models::SavedConnection;
use crate::runtime::bootstrap::{bootstrap_application, BootstrapOptions};
use crate::runtime::RuntimeContext;
use crate::transport::cli::{self, OutputFormat};
use std::io::Write;

fn connection_lookup_failure(error: &CliConnectionError) -> FailureKind {
    match error {
        CliConnectionError::NotFound(_) => FailureKind::NotFoundOrDenied,
        CliConnectionError::Ambiguous { .. } => FailureKind::BadInput,
    }
}

pub async fn run(command: &crate::cli::Command) -> i32 {
    // Interrupts (Ctrl+C, SIGTERM/SIGHUP) must stop SSM/SSH tunnels and plugin
    // drivers too, not just a normally returning command. On Unix this reuses
    // the MCP termination handler; on Windows signals use the existing no-op
    // path (windowless CLIs are controlled by the OS job object).
    crate::mcp::termination::stop_plugins_on_termination_signal();
    let code = match command {
        crate::cli::Command::Connections(args) => run_connections(args.format).await,
        crate::cli::Command::Capabilities(args) => run_capabilities(&args.connection).await,
        _ => cli::exit_code(Err(FailureKind::Internal)),
    };
    finish_command(code).await
}

/// Every command result goes through this wrapper, which runs the cleanup
/// before the exit code reaches `std::process::exit`.
async fn finish_command(code: i32) -> i32 {
    stop_cli_resources().await;
    #[cfg(test)]
    CLEANUP_CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    code
}

#[cfg(test)]
static CLEANUP_CALLS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// `std::process::exit` in lib.rs would skip destructors, so stop the global
/// tunnel state and plugin drivers a command may have started before
/// returning its exit code. These are the same global stops used by
/// `runtime::lifecycle::shutdown_headless_runtime`, without needing a state
/// that the CLI commands do not own.
async fn stop_cli_resources() {
    crate::ssh_tunnel::stop_all_tunnels();
    crate::k8s_tunnel::stop_all_tunnels();
    crate::ssm_tunnel::stop_all_tunnels();
    crate::docker_relay::stop_all_relays();
    crate::tunnel_processes::stop_all();
    crate::proxy::stop_all_forwards();
    crate::drivers::registry::shutdown_external_drivers().await;
}

async fn bootstrap_config() -> Result<AppConfig, String> {
    let _app = bootstrap_application(RuntimeContext::system(), BootstrapOptions::default()).await?;
    config::load_trusted_config_from_disk()
}

fn load_saved_connections() -> Result<Vec<SavedConnection>, String> {
    let path = crate::paths::resolve_connections_path(&crate::paths::get_app_config_dir());
    crate::application::connections::load_connections(&path)
}

fn connections_table(connections: &[&SavedConnection]) -> OutputTable {
    let mut sorted: Vec<&SavedConnection> = connections.to_vec();
    sorted.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    let rows = sorted
        .iter()
        .map(|c| {
            vec![
                serde_json::Value::String(c.id.clone()),
                serde_json::Value::String(c.name.clone()),
                serde_json::Value::String(c.params.driver.clone()),
            ]
        })
        .collect::<Vec<_>>();
    OutputTable {
        columns: vec![
            OutputColumn {
                name: "id".to_string(),
            },
            OutputColumn {
                name: "name".to_string(),
            },
            OutputColumn {
                name: "driver".to_string(),
            },
        ],
        row_count: rows.len(),
        rows,
        limit: None,
        truncated_by: None,
    }
}

pub async fn run_connections(format: OutputFormat) -> i32 {
    let config = match bootstrap_config().await {
        Ok(config) => config,
        Err(error) => {
            eprintln!("{error}");
            return cli::exit_code(Err(FailureKind::Internal));
        }
    };
    let connections = match load_saved_connections() {
        Ok(connections) => connections,
        Err(error) => {
            eprintln!("{error}");
            return cli::exit_code(Err(FailureKind::Internal));
        }
    };
    let visible = filter_cli_connections(&connections, &config);
    let table = connections_table(&visible);
    cli::exit_code(cli::print_table(&table, format))
}

pub async fn run_capabilities(connection: &str) -> i32 {
    let config = match bootstrap_config().await {
        Ok(config) => config,
        Err(error) => {
            eprintln!("{error}");
            return cli::exit_code(Err(FailureKind::Internal));
        }
    };
    let connections = match load_saved_connections() {
        Ok(connections) => connections,
        Err(error) => {
            eprintln!("{error}");
            return cli::exit_code(Err(FailureKind::Internal));
        }
    };
    let conn = match resolve_cli_connection(&connections, &config, connection) {
        Ok(conn) => conn,
        Err(error) => {
            eprintln!("{error}");
            return cli::exit_code(Err(connection_lookup_failure(&error)));
        }
    };

    // Re-read the settings at the point of execution: a permission revoked
    // since the initial lookup must take effect for this command too.
    let latest_config = match config::load_trusted_config_from_disk() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("{error}");
            return cli::exit_code(Err(FailureKind::Internal));
        }
    };
    if let Err(error) = ensure_cli_connection_allowed(conn, &latest_config) {
        eprintln!("{error}");
        return cli::exit_code(Err(FailureKind::NotFoundOrDenied));
    }
    crate::drivers::registry::reconcile_active_drivers(
        latest_config.active_external_drivers.as_deref(),
    )
    .await;

    // Resolve the saved credentials, tunnels and installed driver the same
    // way the MCP server and desktop app do. This never prompts: MCP's
    // expansion disables the UI passphrase prompt for headless use.
    let (conn, db_params) =
        match crate::mcp::resolve_db_params_for_cli(conn.clone(), &conn.id, &latest_config).await {
            Ok(resolved) => resolved,
            Err(error) => {
                eprintln!("{}", error.message);
                return cli::exit_code(Err(FailureKind::ExecutionFailed));
            }
        };
    let driver = match crate::drivers::registry::get_connection_driver(&db_params).await {
        Ok(driver) => driver,
        Err(error) => {
            eprintln!("{error}");
            return cli::exit_code(Err(FailureKind::ExecutionFailed));
        }
    };
    let capabilities = cli_capabilities(&conn, &driver.manifest().capabilities);
    let outcome = cli::write_stdout(|out| {
        serde_json::to_writer(&mut *out, &capabilities).map_err(std::io::Error::other)?;
        out.write_all(b"\n")
    });
    cli::exit_code(outcome)
}

#[cfg(test)]
mod tests;
