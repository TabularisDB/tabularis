//! Queries that run in the background, behind opaque ids.
//!
//! [`QueryJobs`] knows what state each job is in and nothing about who asked
//! or what runs. The caller starts a job, runs it in a task of its own that
//! holds the [`JobTicket`], and keeps the result elsewhere: a finished job
//! only has what the caller made of it, such as a handle.
//!
//! Every change of state happens under one lock, so a job ends exactly once,
//! also when it finishes at the moment it is cancelled.

use crate::commands::TransactionalCancelSignal;
use crate::drivers::cancellable::Cancellable;
use std::convert::Infallible;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use uuid::Uuid;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug)]
pub struct JobLimits {
    /// Jobs that have not ended, including those that wait for approval.
    pub active: usize,
    /// Ended jobs that still answer for their id.
    pub ended: usize,
    /// How long an ended job answers for its id.
    pub lifetime: Duration,
    /// How long a query may run. Waiting for approval doesn't count.
    pub run_time: Duration,
    /// How long a query that was asked to stop may take to answer.
    pub stop_time: Duration,
}

#[derive(Clone, Debug, PartialEq)]
pub enum JobState<R> {
    WaitingForApproval,
    Running,
    /// Asked to stop, by the caller or by the time limit. Not over yet.
    CancelRequested,
    Completed(R),
    Failed(String),
    /// The query never started, or the database confirmed that it stopped.
    Cancelled,
    /// Nobody waits for the query any more, but it may still be running.
    CancelUnconfirmed(String),
}

impl<R> JobState<R> {
    pub fn has_ended(&self) -> bool {
        !matches!(
            self,
            Self::WaitingForApproval | Self::Running | Self::CancelRequested
        )
    }
}

/// A job as it is now.
#[derive(Clone, Debug)]
pub struct JobView<S, R> {
    pub source: S,
    pub state: JobState<R>,
    /// From the start of the job to its end, or until now.
    pub elapsed: Duration,
}

#[derive(Debug, Eq, PartialEq)]
pub enum StartRefused {
    TooMany,
    /// [`QueryJobs::stop_all`] was called.
    Closing,
}

struct Job<S, R> {
    id: Uuid,
    view: JobView<S, R>,
    started: Instant,
    ended: Option<Instant>,
    cancel: Arc<TransactionalCancelSignal>,
    /// The time limit asked it to stop, not the caller.
    timed_out: bool,
    /// The session that started it is gone, and the id with it.
    forgotten: bool,
}

struct State<S, R> {
    /// Oldest first.
    jobs: Vec<Job<S, R>>,
    /// Tickets that still exist. A job that ended may have work left to do.
    tickets: usize,
    closing: bool,
    /// A driver was asked to stop and didn't confirm it. Kept apart from the
    /// jobs, which are dropped: the request may not have been sent yet.
    unconfirmed: bool,
}

struct Shared<S, R> {
    limits: JobLimits,
    state: Mutex<State<S, R>>,
    /// Signalled on every change that somebody can wait for.
    changed: watch::Sender<()>,
    /// Gives up on jobs that didn't stop in time, when the process ends.
    abandon: TransactionalCancelSignal,
}

pub struct QueryJobs<S, R> {
    shared: Arc<Shared<S, R>>,
}

impl<S: Clone, R: Clone> QueryJobs<S, R> {
    pub fn new(limits: JobLimits) -> Self {
        Self {
            shared: Arc::new(Shared {
                limits,
                state: Mutex::new(State {
                    jobs: Vec::new(),
                    tickets: 0,
                    closing: false,
                    unconfirmed: false,
                }),
                changed: watch::Sender::new(()),
                abandon: TransactionalCancelSignal::new(),
            }),
        }
    }

    /// Adds a job. The query must not run before [`JobTicket::begin`].
    pub fn start(&self, source: S, needs_approval: bool) -> Result<JobTicket<S, R>, StartRefused> {
        let mut state = self.shared.lock();
        if state.closing {
            return Err(StartRefused::Closing);
        }
        let active = state.jobs.iter().filter(|job| job.ended.is_none()).count();
        if active >= self.shared.limits.active {
            return Err(StartRefused::TooMany);
        }
        let id = Uuid::new_v4();
        let cancel = Arc::new(TransactionalCancelSignal::new());
        state.jobs.push(Job {
            id,
            view: JobView {
                source,
                state: if needs_approval {
                    JobState::WaitingForApproval
                } else {
                    JobState::Running
                },
                elapsed: Duration::ZERO,
            },
            started: Instant::now(),
            ended: None,
            cancel: cancel.clone(),
            timed_out: false,
            forgotten: false,
        });
        state.tickets += 1;
        Ok(JobTicket {
            id,
            cancel,
            shared: self.shared.clone(),
        })
    }

    pub fn get(&self, id: Uuid) -> Option<JobView<S, R>> {
        self.shared.lock().known(id).map(|job| job.view())
    }

    /// Asks the job to stop. Nothing changes if it has ended already.
    pub fn cancel(&self, id: Uuid) -> Option<JobView<S, R>> {
        let view = {
            let mut state = self.shared.lock();
            let job = state.known(id)?;
            job.request_stop();
            job.view()
        };
        self.shared.changed.send_replace(());
        Some(view)
    }

    /// The job once it has ended, or as it is after `within`.
    pub async fn ended(&self, id: Uuid, within: Duration) -> Option<JobView<S, R>> {
        self.shared
            .wait_until(within, |state| {
                state
                    .known(id)
                    .map_or(true, |job| job.view.state.has_ended())
            })
            .await;
        self.get(id)
    }

    /// Asks every job to stop and forgets their ids, for a new session. What
    /// they still return is thrown away.
    pub fn forget_all(&self) {
        self.stop_active(true);
    }

    fn stop_active(&self, forget: bool) {
        let mut state = self.shared.lock();
        state.jobs.retain(|job| job.ended.is_none());
        for job in &mut state.jobs {
            job.forgotten |= forget;
            job.request_stop();
        }
    }

    /// Asks every job to stop and waits for their tasks. Only for the end of
    /// the process: jobs that take longer than `within` are given up, and
    /// get `last_words` to record that. `true` if no job had to be given up
    /// and every stop was confirmed, also those from before this call.
    pub async fn stop_all(&self, within: Duration, last_words: Duration) -> bool {
        self.shared.lock().closing = true;
        self.stop_active(false);
        self.shared
            .wait_until(within, |state| state.tickets == 0)
            .await;
        self.shared.abandon.cancel();
        self.shared
            .wait_until(last_words, |state| state.tickets == 0)
            .await;
        let state = self.shared.lock();
        !state.unconfirmed && state.jobs.iter().all(|job| job.ended.is_some())
    }
}

/// Held by the task that runs a job. Dropping it ends the job.
pub struct JobTicket<S, R> {
    id: Uuid,
    cancel: Arc<TransactionalCancelSignal>,
    shared: Arc<Shared<S, R>>,
}

impl<S: Clone, R: Clone> JobTicket<S, R> {
    pub fn id(&self) -> Uuid {
        self.id
    }

    pub fn view(&self) -> JobView<S, R> {
        let mut state = self.shared.lock();
        let job = state
            .find(self.id)
            .expect("a job stays while its ticket exists");
        job.view()
    }

    /// Set once the job was asked to stop, for the query to listen to.
    pub fn cancel_signal(&self) -> &TransactionalCancelSignal {
        &self.cancel
    }

    /// Moves on from waiting for approval. `false` if the job was asked to
    /// stop, and then the query must not run.
    pub fn begin(&self) -> bool {
        let mut state = self.shared.lock();
        let Some(job) = state.find(self.id) else {
            return false;
        };
        if !matches!(
            job.view.state,
            JobState::WaitingForApproval | JobState::Running
        ) {
            return false;
        }
        job.view.state = JobState::Running;
        true
    }

    /// Runs the query, which has to listen to [`Self::cancel_signal`]. It is
    /// asked to stop at the time limit, and dropped if it doesn't answer.
    pub async fn supervise<T>(
        &self,
        query: impl Future<Output = Result<Cancellable<T>, String>>,
    ) -> Result<Cancellable<T>, String> {
        let limits = self.shared.limits;
        let time_limit = async {
            tokio::time::sleep(limits.run_time).await;
            self.time_out();
            std::future::pending::<Infallible>().await
        };
        let no_answer = async {
            self.cancel.notified().await;
            tokio::time::sleep(limits.stop_time).await;
        };
        tokio::select! {
            biased;
            outcome = query => outcome,
            // It only asks the query to stop.
            never = time_limit => match never {},
            _ = no_answer => Ok(Cancellable::Unconfirmed(format!(
                "the driver did not answer within {} s",
                limits.stop_time.as_secs()
            ))),
            _ = self.shared.abandon.notified() => Ok(Cancellable::Unconfirmed(
                "the server shut down before the driver answered".to_string(),
            )),
        }
    }

    fn time_out(&self) {
        let mut state = self.shared.lock();
        if let Some(job) = state.find(self.id) {
            if matches!(job.view.state, JobState::Running) {
                job.timed_out = true;
                job.request_stop();
            }
        }
    }

    /// Ends the job. `keep` stores the result, and is only called if somebody
    /// can still ask for it. It runs under the lock that decides how the job
    /// ends, so it must not use these jobs.
    pub fn finish<T>(
        &self,
        outcome: Result<Cancellable<T>, String>,
        keep: impl FnOnce(T) -> R,
    ) -> JobState<R> {
        let mut state = self.shared.lock();
        state.unconfirmed |= matches!(outcome, Ok(Cancellable::Unconfirmed(_)));
        let Some(job) = state.find(self.id).filter(|job| job.ended.is_none()) else {
            return JobState::Failed("The job is gone".to_string());
        };
        let limit = self.shared.limits.run_time;
        let ended = match outcome {
            Err(error) => JobState::Failed(error),
            Ok(Cancellable::Finished(_)) if job.forgotten => {
                JobState::Failed("The session that started the query is over".to_string())
            }
            Ok(Cancellable::Finished(result)) => JobState::Completed(keep(result)),
            Ok(Cancellable::Stopped) if job.timed_out => {
                JobState::Failed(format!("Query stopped after {} s, the time limit for background queries", limit.as_secs()))
            }
            Ok(Cancellable::Unconfirmed(reason)) if job.timed_out => JobState::Failed(format!(
                "Query asked to stop after {} s, the time limit for background queries. It may still be running: {reason}",
                limit.as_secs()
            )),
            Ok(Cancellable::Stopped) => JobState::Cancelled,
            Ok(Cancellable::Unconfirmed(reason)) => JobState::CancelUnconfirmed(reason),
        };
        job.view.state = ended.clone();
        job.ended = Some(Instant::now());
        drop(state);
        self.shared.changed.send_replace(());
        ended
    }
}

impl<S, R> Drop for JobTicket<S, R> {
    fn drop(&mut self) {
        {
            let mut state = self.shared.lock();
            state.tickets -= 1;
            // The task panicked, or was dropped with its runtime.
            if let Some(job) = state.find(self.id).filter(|job| job.ended.is_none()) {
                job.view.state = JobState::Failed("The query ended unexpectedly".to_string());
                job.ended = Some(Instant::now());
            }
        }
        self.shared.changed.send_replace(());
    }
}

impl<S, R> Job<S, R> {
    fn request_stop(&mut self) {
        if self.ended.is_none() {
            self.view.state = JobState::CancelRequested;
            self.cancel.cancel();
        }
    }

    fn view(&self) -> JobView<S, R>
    where
        S: Clone,
        R: Clone,
    {
        JobView {
            elapsed: self
                .ended
                .unwrap_or_else(Instant::now)
                .duration_since(self.started),
            ..self.view.clone()
        }
    }
}

impl<S, R> State<S, R> {
    fn find(&mut self, id: Uuid) -> Option<&mut Job<S, R>> {
        self.jobs.iter_mut().find(|job| job.id == id)
    }

    /// The job, if the current session may ask for it.
    fn known(&mut self, id: Uuid) -> Option<&mut Job<S, R>> {
        self.find(id).filter(|job| !job.forgotten)
    }

    fn drop_old(&mut self, limits: &JobLimits) {
        self.jobs.retain(|job| {
            job.ended.map_or(true, |ended| {
                !job.forgotten && ended.elapsed() < limits.lifetime
            })
        });
        // Jobs are kept in the order they started, which isn't the order they ended.
        let mut ended: Vec<_> = self
            .jobs
            .iter()
            .filter_map(|job| Some((job.ended?, job.id)))
            .collect();
        ended.sort_by_key(|(at, _)| *at);
        ended.truncate(ended.len().saturating_sub(limits.ended));
        self.jobs
            .retain(|job| !ended.iter().any(|(_, id)| *id == job.id));
    }
}

impl<S, R> Shared<S, R> {
    fn lock(&self) -> MutexGuard<'_, State<S, R>> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.drop_old(&self.limits);
        state
    }

    async fn wait_until(&self, within: Duration, done: impl Fn(&mut State<S, R>) -> bool) {
        let mut changed = self.changed.subscribe();
        let wait = async {
            while !done(&mut self.lock()) {
                if changed.changed().await.is_err() {
                    return;
                }
            }
        };
        let _ = tokio::time::timeout(within, wait).await;
    }
}
