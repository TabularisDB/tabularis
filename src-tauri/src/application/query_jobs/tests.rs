use super::*;
use std::cell::Cell;

type Jobs = QueryJobs<&'static str, u32>;
type Ticket = JobTicket<&'static str, u32>;

const LIMITS: JobLimits = JobLimits {
    active: 2,
    ended: 3,
    lifetime: Duration::from_secs(60),
    run_time: Duration::from_secs(60),
    stop_time: Duration::from_secs(60),
};
const SOON: Duration = Duration::from_secs(5);

fn jobs() -> Jobs {
    QueryJobs::new(LIMITS)
}

fn state(jobs: &Jobs, ticket: &Ticket) -> JobState<u32> {
    jobs.get(ticket.id()).unwrap().state
}

fn finish(ticket: &Ticket, outcome: Cancellable<u32>) -> JobState<u32> {
    ticket.finish(Ok(outcome), |rows| rows)
}

/// Runs `query` as the job of `ticket`, and fails if that takes long.
async fn supervise(
    ticket: &Ticket,
    query: impl Future<Output = Result<Cancellable<u32>, String>>,
) -> Result<Cancellable<u32>, String> {
    tokio::time::timeout(SOON, ticket.supervise(query))
        .await
        .expect("the query is not left running")
}

fn unconfirmed() -> Cancellable<u32> {
    Cancellable::Unconfirmed("no reply".to_string())
}

#[test]
fn a_job_is_waiting_then_running_then_completed() {
    let jobs = jobs();
    let ticket = jobs.start("sales", true).unwrap();
    assert_eq!(state(&jobs, &ticket), JobState::WaitingForApproval);
    assert!(ticket.begin());
    assert_eq!(state(&jobs, &ticket), JobState::Running);
    finish(&ticket, Cancellable::Finished(7));

    let view = jobs.get(ticket.id()).unwrap();
    assert_eq!(view.state, JobState::Completed(7));
    assert_eq!(view.source, "sales");
    let later = jobs.get(ticket.id()).unwrap();
    assert_eq!(view.elapsed, later.elapsed, "an ended job stops counting");
    assert!(jobs.get(Uuid::new_v4()).is_none());
}

#[test]
fn a_job_cancelled_while_it_waits_never_begins() {
    let jobs = jobs();
    let ticket = jobs.start("sales", true).unwrap();
    let view = jobs.cancel(ticket.id()).unwrap();
    assert_eq!(view.state, JobState::CancelRequested);
    assert!(ticket.cancel_signal().is_cancelled());
    assert!(!ticket.begin());
    assert_eq!(finish(&ticket, Cancellable::Stopped), JobState::Cancelled);
}

#[test]
fn a_result_that_comes_before_the_cancel_stays() {
    let jobs = jobs();
    let ticket = jobs.start("sales", false).unwrap();
    finish(&ticket, Cancellable::Finished(7));
    let view = jobs.cancel(ticket.id()).unwrap();
    assert_eq!(view.state, JobState::Completed(7));
    assert!(!ticket.cancel_signal().is_cancelled());
}

#[test]
fn after_a_cancel_the_driver_says_how_the_job_ended() {
    let ends = [
        (Ok(Cancellable::Stopped), JobState::Cancelled),
        (Ok(Cancellable::Finished(7)), JobState::Completed(7)),
        (
            Ok(unconfirmed()),
            JobState::CancelUnconfirmed("no reply".to_string()),
        ),
        (
            Err("syntax error".to_string()),
            JobState::Failed("syntax error".to_string()),
        ),
    ];
    for (outcome, expected) in ends {
        let jobs = jobs();
        let ticket = jobs.start("sales", false).unwrap();
        jobs.cancel(ticket.id()).unwrap();
        assert_eq!(state(&jobs, &ticket), JobState::CancelRequested);
        assert_eq!(ticket.finish(outcome, |rows| rows), expected);
        assert_eq!(state(&jobs, &ticket), expected);
        assert_eq!(jobs.cancel(ticket.id()).unwrap().state, expected);
    }
}

#[test]
fn a_job_ends_once_when_it_finishes_and_is_cancelled_at_the_same_time() {
    for _ in 0..500 {
        let jobs = jobs();
        let ticket = jobs.start("sales", false).unwrap();
        let start = std::sync::Barrier::new(2);
        let (ended, seen) = std::thread::scope(|scope| {
            let finishing = scope.spawn(|| {
                start.wait();
                finish(&ticket, Cancellable::Finished(7))
            });
            start.wait();
            let seen = jobs.cancel(ticket.id()).unwrap().state;
            (finishing.join().unwrap(), seen)
        });
        assert_eq!(ended, JobState::Completed(7));
        assert!(
            seen == ended || seen == JobState::CancelRequested,
            "{seen:?}"
        );
        assert_eq!(state(&jobs, &ticket), ended);
    }
}

#[test]
fn only_some_jobs_are_active_at_a_time() {
    let jobs = jobs();
    let first = jobs.start("sales", true).unwrap();
    let second = jobs.start("sales", false).unwrap();
    assert_eq!(
        jobs.start("sales", false).err(),
        Some(StartRefused::TooMany)
    );
    // Asked to stop is not stopped.
    jobs.cancel(second.id());
    assert_eq!(
        jobs.start("sales", false).err(),
        Some(StartRefused::TooMany)
    );
    finish(&second, Cancellable::Stopped);
    assert!(jobs.start("sales", false).is_ok());
    drop(first);
}

#[test]
fn ended_jobs_are_forgotten_oldest_first_and_after_a_while() {
    let jobs = jobs();
    let mut ids = Vec::new();
    for rows in 0..5 {
        let ticket = jobs.start("sales", false).unwrap();
        finish(&ticket, Cancellable::Finished(rows));
        ids.push(ticket.id());
    }
    let known: Vec<bool> = ids.iter().map(|id| jobs.get(*id).is_some()).collect();
    assert_eq!(known, [false, false, true, true, true]);

    let jobs: Jobs = QueryJobs::new(JobLimits {
        lifetime: Duration::from_millis(20),
        ..LIMITS
    });
    let running = jobs.start("sales", false).unwrap();
    let ended = jobs.start("sales", false).unwrap();
    finish(&ended, Cancellable::Finished(1));
    std::thread::sleep(Duration::from_millis(40));
    assert!(jobs.get(ended.id()).is_none());
    assert!(jobs.get(running.id()).is_some());
}

#[test]
fn a_long_job_is_kept_after_many_short_ones() {
    let jobs = jobs();
    let long = jobs.start("sales", false).unwrap();
    let mut short = Vec::new();
    for rows in 0..LIMITS.ended as u32 {
        let ticket = jobs.start("sales", false).unwrap();
        finish(&ticket, Cancellable::Finished(rows));
        short.push(ticket.id());
    }
    finish(&long, Cancellable::Finished(99));
    assert!(jobs.get(long.id()).is_some());
    assert!(jobs.get(short[0]).is_none());
}

#[test]
fn a_ticket_has_no_view_of_a_dropped_job() {
    let jobs = jobs();
    let ticket = jobs.start("sales", false).unwrap();
    assert_eq!(ticket.view().unwrap().state, JobState::Running);
    finish(&ticket, Cancellable::Finished(7));
    jobs.forget_all();
    assert!(ticket.view().is_none());
}

#[test]
fn a_dropped_ticket_ends_its_job() {
    let jobs = jobs();
    let ticket = jobs.start("sales", false).unwrap();
    let id = ticket.id();
    drop(ticket);
    assert!(matches!(jobs.get(id).unwrap().state, JobState::Failed(_)));
}

#[test]
fn a_new_session_knows_nothing_of_the_jobs_before_it() {
    let jobs = jobs();
    let ended = jobs.start("sales", false).unwrap();
    finish(&ended, Cancellable::Finished(1));
    let running = jobs.start("sales", false).unwrap();
    jobs.forget_all();

    assert!(running.cancel_signal().is_cancelled());
    for ticket in [&ended, &running] {
        assert!(jobs.get(ticket.id()).is_none());
        assert!(jobs.cancel(ticket.id()).is_none());
    }
    let kept = Cell::new(false);
    let end = running.finish(Ok(Cancellable::Finished(7)), |rows| {
        kept.set(true);
        rows
    });
    assert!(matches!(end, JobState::Failed(_)), "{end:?}");
    assert!(!kept.get(), "nobody can ask for this result");
}

#[tokio::test]
async fn the_time_limit_asks_the_query_to_stop() {
    let jobs: Jobs = QueryJobs::new(JobLimits {
        run_time: Duration::from_millis(20),
        ..LIMITS
    });
    for (answer, may_run) in [(Cancellable::Stopped, false), (unconfirmed(), true)] {
        let ticket = jobs.start("sales", false).unwrap();
        let outcome = supervise(&ticket, async {
            ticket.cancel_signal().notified().await;
            assert_eq!(state(&jobs, &ticket), JobState::CancelRequested);
            Ok(answer)
        })
        .await;
        let JobState::Failed(error) = ticket.finish(outcome, |rows| rows) else {
            panic!("a query that ran too long failed");
        };
        assert!(error.contains("the time limit"), "{error}");
        assert_eq!(error.contains("may still be running"), may_run, "{error}");
    }
}

#[tokio::test]
async fn a_driver_that_does_not_answer_the_cancel_is_given_up() {
    let jobs: Jobs = QueryJobs::new(JobLimits {
        stop_time: Duration::from_millis(20),
        ..LIMITS
    });
    let ticket = jobs.start("sales", false).unwrap();
    jobs.cancel(ticket.id());
    let outcome = supervise(&ticket, std::future::pending()).await;
    let end = ticket.finish(outcome, |rows| rows);
    assert!(matches!(end, JobState::CancelUnconfirmed(_)), "{end:?}");
}

#[tokio::test]
async fn waiting_for_the_end_returns_as_soon_as_it_comes() {
    let jobs = jobs();
    let ticket = jobs.start("sales", false).unwrap();
    let view = jobs.ended(ticket.id(), Duration::from_millis(10)).await;
    assert_eq!(view.unwrap().state, JobState::Running);

    let (view, _) = tokio::join!(jobs.ended(ticket.id(), Duration::from_secs(600)), async {
        finish(&ticket, Cancellable::Finished(7))
    });
    assert_eq!(view.unwrap().state, JobState::Completed(7));
}

#[tokio::test]
async fn stopping_waits_for_tasks_to_say_what_happened() {
    let jobs = Arc::new(jobs());
    let ticket = jobs.start("sales", false).unwrap();
    let recorded = Arc::new(Mutex::new(None));
    let task = {
        let recorded = recorded.clone();
        tokio::spawn(async move {
            ticket.cancel_signal().notified().await;
            let end = finish(&ticket, Cancellable::Stopped);
            tokio::time::sleep(Duration::from_millis(50)).await;
            *recorded.lock().unwrap() = Some(end);
        })
    };
    assert!(jobs.stop_all(SOON, SOON).await);
    assert_eq!(*recorded.lock().unwrap(), Some(JobState::Cancelled));
    assert_eq!(
        jobs.start("sales", false).err(),
        Some(StartRefused::Closing)
    );
    task.await.unwrap();
}

#[tokio::test]
async fn stopping_remembers_a_cancel_that_was_not_confirmed_before() {
    let run_time = Duration::from_millis(20);
    for (timed_out, outcome, confirmed) in [
        (false, Cancellable::Finished(7), true),
        (false, Cancellable::Stopped, true),
        (false, unconfirmed(), false),
        (true, unconfirmed(), false),
    ] {
        let jobs: Jobs = QueryJobs::new(JobLimits { run_time, ..LIMITS });
        let ticket = jobs.start("sales", false).unwrap();
        if !timed_out {
            jobs.cancel(ticket.id());
        }
        let outcome = supervise(&ticket, async {
            ticket.cancel_signal().notified().await;
            Ok(outcome)
        })
        .await;
        ticket.finish(outcome, |rows| rows);
        drop(ticket);
        assert_eq!(jobs.stop_all(SOON, SOON).await, confirmed);
    }
}

#[tokio::test]
async fn stopping_gives_up_on_a_driver_that_does_not_answer() {
    let jobs = jobs();
    let ticket = jobs.start("sales", false).unwrap();
    let id = ticket.id();
    let task = tokio::spawn(async move {
        let outcome = supervise(&ticket, std::future::pending()).await;
        ticket.finish(outcome, |rows| rows);
    });
    assert!(!jobs.stop_all(Duration::from_millis(20), SOON).await);
    task.await.unwrap();
    let state = jobs.get(id).unwrap().state;
    assert!(matches!(state, JobState::CancelUnconfirmed(_)), "{state:?}");
}
