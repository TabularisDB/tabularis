//! The helper processes behind tunnels (`ssh`, `kubectl port-forward`,
//! `aws ssm start-session`), tracked from spawn until they are stopped.
//!
//! A tunnel enters its module's cache only once its local port is ready, so
//! stopping the cached tunnels misses one that is still starting (an `ssh` in
//! its handshake, for example), and its process outlives the server. Shutdown
//! stops every tracked process instead (issue #1797).
//!
//! Lock order: this registry before a child's own mutex. Never call into the
//! registry while holding a child's lock.

use std::collections::HashMap;
use std::process::Child;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

pub(crate) type SharedChild = Arc<Mutex<Child>>;

/// How to stop one helper: a plain kill, or a process-tree kill for SSM.
pub(crate) type StopChild = fn(&mut Child);

/// Children by the address of their shared handle, which stays unique while
/// the registry holds a clone of it.
#[derive(Default)]
pub(crate) struct Registry {
    children: Mutex<HashMap<usize, (SharedChild, StopChild)>>,
}

impl Registry {
    pub(crate) fn track(&self, child: &SharedChild, stop: StopChild) {
        self.lock()
            .insert(handle_key(child), (Arc::clone(child), stop));
    }

    pub(crate) fn untrack(&self, child: &SharedChild) {
        self.lock().remove(&handle_key(child));
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.lock().len()
    }

    /// Stops every tracked child that is still running. The registry stays
    /// locked until all are stopped, so a concurrent caller returns only after
    /// that. A child that has already exited is skipped: its pid may have been
    /// reused, and a stop like SSM's signals the whole process group.
    pub(crate) fn stop_all(&self) {
        let mut children = self.lock();
        for (_, (child, stop)) in children.drain() {
            let mut child = child.lock().unwrap_or_else(PoisonError::into_inner);
            if matches!(child.try_wait(), Ok(None)) {
                stop(&mut child);
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<usize, (SharedChild, StopChild)>> {
        self.children.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn handle_key(child: &SharedChild) -> usize {
    Arc::as_ptr(child) as usize
}

fn registry() -> &'static Registry {
    static REGISTRY: OnceLock<Registry> = OnceLock::new();
    REGISTRY.get_or_init(Registry::default)
}

/// Kills `child`; the stop for helpers that have no children of their own.
pub(crate) fn kill(child: &mut Child) {
    let _ = child.kill();
}

/// Forgets `child` once its tunnel has stopped it. Call it without holding
/// the child's lock.
pub(crate) fn untrack(child: &SharedChild) {
    registry().untrack(child);
}

/// Stops every tunnel helper process still running, cached or still
/// starting. Only for shutdown: the tunnels' caches are left as they are.
pub fn stop_all() {
    registry().stop_all();
}

/// Tracks a tunnel's child from spawn. Dropping it untracks the child (the
/// tunnel failed and stopped it); [`Starting::started`] keeps it tracked
/// until the tunnel's own `stop` calls [`untrack`].
pub(crate) struct Starting<'a> {
    registry: &'a Registry,
    child: Option<SharedChild>,
}

impl Starting<'static> {
    pub(crate) fn track(child: &SharedChild, stop: StopChild) -> Self {
        Starting::track_in(registry(), child, stop)
    }
}

impl<'a> Starting<'a> {
    pub(crate) fn track_in(registry: &'a Registry, child: &SharedChild, stop: StopChild) -> Self {
        registry.track(child, stop);
        Self {
            registry,
            child: Some(Arc::clone(child)),
        }
    }

    /// The tunnel is ready: its child stays tracked until the tunnel stops.
    pub(crate) fn started(mut self) {
        self.child = None;
    }
}

impl Drop for Starting<'_> {
    fn drop(&mut self) {
        if let Some(child) = self.child.take() {
            self.registry.untrack(&child);
        }
    }
}

#[cfg(all(test, unix))]
mod tests;
