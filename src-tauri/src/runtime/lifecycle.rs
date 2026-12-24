use std::sync::{Arc, Mutex};

type ShutdownHook = Box<dyn Fn() + Send + Sync>;

#[derive(Clone, Default)]
pub struct ShutdownHooks {
    hooks: Arc<Mutex<Vec<ShutdownHook>>>,
}

impl ShutdownHooks {
    pub fn register(&self, hook: impl Fn() + Send + Sync + 'static) {
        self.hooks
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(Box::new(hook));
    }

    pub fn run(&self) {
        for hook in self
            .hooks
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
        {
            hook();
        }
    }
}

pub async fn shutdown_headless_runtime(state: &super::state::ApplicationState) {
    state.abort_background_jobs();
    release_pinned_sessions().await;
    close_pools().await;
    crate::ssh_tunnel::stop_all_tunnels();
    crate::k8s_tunnel::stop_all_tunnels();
    crate::ssm_tunnel::stop_all_tunnels();
    crate::docker_relay::stop_all_relays();
    crate::proxy::stop_all_forwards();
    crate::drivers::registry::shutdown_external_drivers().await;
}

/// Closes the pools, within a bound: a pool waits for its checked-out
/// connections, and a run still busy during the release may pin one again.
/// That connection closes with the process.
async fn close_pools() {
    let close = crate::pool_manager::close_all_pools();
    if tokio::time::timeout(std::time::Duration::from_secs(5), close)
        .await
        .is_err()
    {
        log::warn!("Closing connection pools timed out on exit");
    }
}

/// Ends the transactions MySQL tabs still pin, so none is left to the
/// server's timeout.
pub async fn release_pinned_sessions() {
    let release = crate::drivers::mysql::tab_session::release_all();
    if tokio::time::timeout(std::time::Duration::from_secs(3), release)
        .await
        .is_err()
    {
        log::warn!("Releasing pinned MySQL sessions timed out on exit");
    }
}

pub fn start_approval_heartbeat(
    context: &super::RuntimeContext,
) -> crate::heartbeat::HeartbeatTask {
    crate::heartbeat::spawn_in(context.paths.config_dir().to_path_buf())
}
