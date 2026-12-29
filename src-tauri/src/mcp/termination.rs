//! Stops plugin processes when the MCP server is terminated by a signal
//! (issue #1280), and the connection tunnels on every shutdown (issue #1797).
//!
//! When a client closes stdin, `run_mcp_server` returns and dropping the
//! Tokio runtime kills every plugin child (`kill_on_drop`). MCP clients also
//! stop servers with SIGTERM, for example when the server is still busy a
//! moment after stdin closed, and terminals send SIGHUP and SIGINT. The
//! default action for those signals ends the process without dropping the
//! runtime, so the plugins are left running unless they exit on stdin EOF by
//! themselves.
//!
//! Tunnels are not tied to the runtime: a system `ssh -N -L` child outlives
//! the process whichever way it ends, so both paths stop them explicitly, as
//! the desktop app does on exit.
//!
//! Background queries are asked to stop first, on both paths, so that the
//! database doesn't go on with them (see `background_queries::stop_all`).

/// Stop the SSH, Kubernetes and SSM tunnels and the proxy forwards opened for
/// connections, so none outlives the server, including tunnels that are still
/// starting and not cached yet.
pub(super) fn stop_tunnels() {
    crate::ssh_tunnel::stop_all_tunnels();
    crate::k8s_tunnel::stop_all_tunnels();
    crate::ssm_tunnel::stop_all_tunnels();
    crate::docker_relay::stop_all_relays();
    crate::tunnel_processes::stop_all();
    crate::proxy::stop_all_forwards();
}

/// Stop the tunnels and kill the plugin processes, then exit, on SIGTERM,
/// SIGHUP or SIGINT.
#[cfg(unix)]
pub(super) fn stop_plugins_on_termination_signal() {
    use tokio::signal::unix::{signal, SignalKind};

    for kind in [
        SignalKind::terminate(),
        SignalKind::hangup(),
        SignalKind::interrupt(),
    ] {
        let mut stream = match signal(kind) {
            Ok(stream) => stream,
            Err(error) => {
                log::warn!(
                    "Cannot handle signal {}; plugins rely on stdin EOF to exit: {error}",
                    kind.as_raw_value()
                );
                continue;
            }
        };
        tokio::spawn(async move {
            if stream.recv().await.is_some() {
                eprintln!(
                    "[MCP] Received signal {}, stopping tunnels and plugin drivers",
                    kind.as_raw_value()
                );
                // Before the tunnels: the database is asked to stop through them.
                super::background_queries::stop_all().await;
                stop_tunnels();
                crate::drivers::registry::terminate_external_drivers().await;
                std::process::exit(128 + kind.as_raw_value());
            }
        });
    }
}

/// Windows has no termination signal for a windowless process: clients call
/// `TerminateProcess`, and the job object in `plugins::process_lifetime`
/// stops the plugins.
#[cfg(not(unix))]
pub(super) fn stop_plugins_on_termination_signal() {}
