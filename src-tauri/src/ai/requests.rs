//! Cancellation is scoped by runtime and web session. Inline completions and
//! SQL generation each own a registry, so their ids and capacity are independent.
use crate::runtime::RuntimeContext;
use futures::future::{AbortHandle, Abortable};
use std::collections::HashMap;
use std::future::Future;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use uuid::Uuid;

const MAX_PENDING_PER_SESSION: usize = 128;
const EARLY_CANCEL_TTL: Duration = Duration::from_secs(60);

type Key = (std::path::PathBuf, Option<Uuid>, String);
struct Pending {
    handle: Option<AbortHandle>,
    created: Instant,
}
#[derive(Default)]
pub(crate) struct Requests(Mutex<HashMap<Key, Pending>>);

impl Requests {
    pub(crate) async fn run<T>(
        &self,
        runtime: &RuntimeContext,
        owner: Option<Uuid>,
        id: String,
        work: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let (_guard, registration) = self.register(key(runtime, owner, id)?)?;
        Abortable::new(work, registration)
            .await
            .map_err(|_| "AI request cancelled".to_string())?
    }

    pub(crate) fn stop(
        &self,
        runtime: &RuntimeContext,
        owner: Option<Uuid>,
        id: String,
    ) -> Result<(), String> {
        self.cancel(key(runtime, owner, id)?)
    }

    fn register(
        &self,
        key: Key,
    ) -> Result<(Guard<'_>, futures::future::AbortRegistration), String> {
        let mut requests = self.0.lock().map_err(|e| e.to_string())?;
        let count = prune_and_count(&mut requests, &key);
        if requests.contains_key(&key) {
            return Err("AI request was cancelled or already started".into());
        }
        if count >= MAX_PENDING_PER_SESSION {
            return Err("Too many pending AI requests".into());
        }
        let (handle, registration) = AbortHandle::new_pair();
        requests.insert(
            key.clone(),
            Pending {
                handle: Some(handle),
                created: Instant::now(),
            },
        );
        Ok((
            Guard {
                requests: self,
                key,
            },
            registration,
        ))
    }

    fn cancel(&self, key: Key) -> Result<(), String> {
        let mut requests = self.0.lock().map_err(|e| e.to_string())?;
        let count = prune_and_count(&mut requests, &key);
        if let Some(pending) = requests.get(&key) {
            if let Some(handle) = &pending.handle {
                handle.abort();
            }
        } else {
            if count >= MAX_PENDING_PER_SESSION {
                return Err("Too many pending AI requests to record cancellation".into());
            }
            // A cancel RPC can arrive before its generation RPC on another transport task.
            requests.insert(
                key,
                Pending {
                    handle: None,
                    created: Instant::now(),
                },
            );
        }
        Ok(())
    }
}

// Expire early cancellations even for disconnected sessions, but only charge
// live entries to the runtime and session that own them.
fn prune_and_count(requests: &mut HashMap<Key, Pending>, (runtime, owner, _): &Key) -> usize {
    let now = Instant::now();
    let mut count = 0;
    requests.retain(|(dir, session, _), pending| {
        if pending.handle.is_none() && now.duration_since(pending.created) >= EARLY_CANCEL_TTL {
            return false;
        }
        if dir == runtime && session == owner {
            count += 1;
        }
        true
    });
    count
}

struct Guard<'a> {
    requests: &'a Requests,
    key: Key,
}
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        if let Ok(mut requests) = self.requests.0.lock() {
            requests.remove(&self.key);
        }
    }
}

fn key(runtime: &RuntimeContext, owner: Option<Uuid>, id: String) -> Result<Key, String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    {
        return Err("Invalid AI request id".into());
    }
    Ok((runtime.paths.config_dir().to_path_buf(), owner, id))
}

#[cfg(test)]
#[path = "requests_tests.rs"]
mod tests;
