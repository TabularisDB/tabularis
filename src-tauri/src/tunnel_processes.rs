//! The helper processes behind tunnels (`ssh`, `kubectl port-forward`,
//! `aws ssm start-session`), tracked from spawn until they are stopped.
//!
//! A tunnel enters its module's cache only once its local port is ready, so
//! stopping the cached tunnels misses one that is still starting (an `ssh` in
//! its handshake, for example), and its process outlives the server. Shutdown
//! stops every tracked process instead (issue #1797). Each child is spawned
//! and tracked under the registry lock, and the registry refuses new children
//! once shutdown has stopped them, so none can start unseen in between.
//!
//! Lock order: this registry before a child's own mutex. Never call into the
//! registry while holding a child's lock.

use std::collections::HashMap;
use std::io;
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use pipe::OutputPipe;

mod pipe;

pub(crate) type SharedChild = Arc<Mutex<Child>>;

/// How to stop one helper: a plain kill, or a process-tree kill for SSM.
pub(crate) type StopChild = fn(&mut Child);

#[derive(Default)]
pub(crate) struct Registry {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// Children by the address of their shared handle, which stays unique
    /// while the registry holds a clone of it.
    children: HashMap<usize, (SharedChild, StopChild)>,
    /// Set by [`Registry::stop_all`]: no child may start after it.
    stopped: bool,
}

impl Registry {
    /// Spawns `command` and tracks the child, both under the registry lock.
    /// Fails without spawning once [`Registry::stop_all`] has run.
    pub(crate) fn spawn(&self, command: &mut Command, stop: StopChild) -> io::Result<SharedChild> {
        let mut state = self.lock();
        if state.stopped {
            return Err(io::Error::other("Tabularis is shutting down"));
        }
        let child = Arc::new(Mutex::new(command.spawn()?));
        state
            .children
            .insert(handle_key(&child), (Arc::clone(&child), stop));
        Ok(child)
    }

    pub(crate) fn untrack(&self, child: &SharedChild) {
        self.lock().children.remove(&handle_key(child));
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.lock().children.len()
    }

    /// Stops every tracked child that is still running, and refuses new ones
    /// from then on. The registry stays locked until all are stopped, so a
    /// concurrent caller returns only after that. A child that has already
    /// exited is skipped: its pid may have been reused, and a stop like SSM's
    /// signals the whole process group.
    pub(crate) fn stop_all(&self) {
        let mut state = self.lock();
        state.stopped = true;
        for (_, (child, stop)) in state.children.drain() {
            let mut child = child.lock().unwrap_or_else(PoisonError::into_inner);
            if matches!(child.try_wait(), Ok(None)) {
                stop(&mut child);
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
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
/// starting, and refuses to start new ones. Only for shutdown: the tunnels'
/// caches are left as they are.
pub fn stop_all() {
    registry().stop_all();
}

#[cfg(test)]
pub(crate) fn tracked_count_for_test() -> usize {
    registry().len()
}

/// A tunnel's child, tracked from spawn. Dropping it untracks the child (the
/// tunnel failed and stopped it); [`Starting::started`] keeps it tracked
/// until the tunnel's own `stop` calls [`untrack`].
pub(crate) struct Starting<'a> {
    registry: &'a Registry,
    child: Option<SharedChild>,
}

impl Starting<'static> {
    /// Spawns a tunnel's helper process, tracked until it stops.
    pub(crate) fn spawn(command: &mut Command, stop: StopChild) -> io::Result<(Self, SharedChild)> {
        Starting::spawn_in(registry(), command, stop)
    }
}

impl<'a> Starting<'a> {
    pub(crate) fn spawn_in(
        registry: &'a Registry,
        command: &mut Command,
        stop: StopChild,
    ) -> io::Result<(Self, SharedChild)> {
        let child = registry.spawn(command, stop)?;
        let starting = Self {
            registry,
            child: Some(Arc::clone(&child)),
        };
        Ok((starting, child))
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

/// [`Command::output`] with a deadline: past `limit` the child is killed and
/// reaped, and the error is [`io::ErrorKind::TimedOut`]. For helper CLIs
/// (`docker`, `ssh`, `kubectl`) whose hang would otherwise hold a request,
/// its tunnels or shutdown forever.
pub(crate) fn output_within(command: &mut Command, limit: Duration) -> io::Result<Output> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    // Short while output keeps coming, since a pipe only holds some 64 KiB.
    const MIN_PAUSE: Duration = Duration::from_millis(1);
    const MAX_PAUSE: Duration = Duration::from_millis(20);
    let mut stdout = OutputPipe::new(child.stdout.take());
    let mut stderr = OutputPipe::new(child.stderr.take());
    let deadline = Instant::now() + limit;
    let mut pause = MIN_PAUSE;
    loop {
        // Asked before reading: once it has exited, what it printed is
        // already in the pipes.
        let exited = child.try_wait()?;
        let read = stdout.read_waiting() | stderr.read_waiting();
        // A background process the command left behind can hold its pipes open
        // past its exit; the deadline covers reading them too.
        if let Some(status) = exited.filter(|_| stdout.ended() && stderr.ended()) {
            return Ok(Output {
                status,
                stdout: stdout.into_output(),
                stderr: stderr.into_output(),
            });
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("no answer within {}s", limit.as_secs()),
            ));
        }
        if read {
            pause = MIN_PAUSE;
        } else {
            std::thread::sleep(pause);
            pause = (pause * 2).min(MAX_PAUSE);
        }
    }
}

#[cfg(all(test, unix))]
mod tests;
