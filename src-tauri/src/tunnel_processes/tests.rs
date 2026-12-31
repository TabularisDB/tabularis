use super::*;
use std::process::Command;
use std::time::{Duration, Instant};

fn sleep_command() -> Command {
    let mut command = Command::new("sleep");
    command.arg("30");
    command
}

fn sleeper() -> SharedChild {
    Arc::new(Mutex::new(sleep_command().spawn().unwrap()))
}

fn spawn_sleeper(registry: &Registry, stop: StopChild) -> (Starting<'_>, SharedChild) {
    Starting::spawn_in(registry, &mut sleep_command(), stop).unwrap()
}

fn has_exited(child: &SharedChild) -> bool {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if matches!(child.lock().unwrap().try_wait(), Ok(Some(_))) {
            return true;
        }
        if Instant::now() > deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn stop_and_reap(child: &SharedChild) {
    let mut child = child.lock().unwrap();
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn stop_all_stops_a_child_that_is_still_starting() {
    let registry = Registry::default();
    let (_starting, child) = spawn_sleeper(&registry, kill);

    registry.stop_all();

    assert!(has_exited(&child));
    assert_eq!(registry.len(), 0);
}

#[test]
fn stop_all_stops_a_started_child_until_it_is_untracked() {
    let registry = Registry::default();
    let (starting, started) = spawn_sleeper(&registry, kill);
    starting.started();
    let (starting, stopped) = spawn_sleeper(&registry, kill);
    starting.started();
    stop_and_reap(&stopped);
    registry.untrack(&stopped);
    assert_eq!(registry.len(), 1);

    registry.stop_all();

    assert!(has_exited(&started));
    assert_eq!(registry.len(), 0);
}

#[test]
fn a_failed_start_untracks_its_child() {
    let registry = Registry::default();
    let child = {
        let (_starting, child) = spawn_sleeper(&registry, kill);
        assert_eq!(registry.len(), 1);
        stop_and_reap(&child);
        child
    };
    assert!(has_exited(&child));
    assert_eq!(registry.len(), 0);
}

#[test]
fn stop_all_uses_each_childs_own_stop() {
    fn mark_and_kill(child: &mut Child) {
        let _ = child.kill();
        STOPPED_WITH_CUSTOM.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    static STOPPED_WITH_CUSTOM: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    let registry = Registry::default();
    let (starting, child) = spawn_sleeper(&registry, mark_and_kill);
    starting.started();

    registry.stop_all();

    assert!(STOPPED_WITH_CUSTOM.load(std::sync::atomic::Ordering::SeqCst));
    assert!(has_exited(&child));
}

#[test]
fn stop_all_and_untrack_tolerate_an_exited_or_unknown_child() {
    let registry = Registry::default();
    let (starting, exited) = spawn_sleeper(&registry, kill);
    starting.started();
    stop_and_reap(&exited);

    registry.stop_all();
    registry.untrack(&sleeper_reaped());
    registry.stop_all();

    assert_eq!(registry.len(), 0);
}

fn sleeper_reaped() -> SharedChild {
    let child = sleeper();
    stop_and_reap(&child);
    child
}

#[test]
fn stop_all_skips_a_child_that_has_already_exited() {
    fn record_stop(child: &mut Child) {
        STOPPED.lock().unwrap().push(child.id());
    }
    static STOPPED: Mutex<Vec<u32>> = Mutex::new(Vec::new());
    let registry = Registry::default();
    let (starting, exited) = spawn_sleeper(&registry, record_stop);
    starting.started();
    // Killed and reaped elsewhere (a dead tunnel's `is_alive` reaps it), but
    // still tracked: its pid may belong to another process by now.
    stop_and_reap(&exited);
    let exited_pid = exited.lock().unwrap().id();

    registry.stop_all();

    assert!(!STOPPED.lock().unwrap().contains(&exited_pid));
    assert_eq!(registry.len(), 0);
}

#[test]
fn nothing_spawns_after_stop_all() {
    let registry = Registry::default();
    registry.stop_all();

    let mut command = Command::new("sh");
    command.arg("-c").arg("echo spawned > \"$1\"").arg("sh");
    let marker = std::env::temp_dir().join(format!("tunnel-processes-{}", std::process::id()));
    command.arg(&marker);
    let spawned = Starting::spawn_in(&registry, &mut command, kill);

    assert!(spawned.is_err());
    assert_eq!(registry.len(), 0);
    std::thread::sleep(Duration::from_millis(200));
    assert!(!marker.exists());
}

#[test]
fn every_child_spawned_alongside_stop_all_is_stopped() {
    const SPAWNERS: usize = 4;
    const ATTEMPTS: usize = 10;
    let registry = Arc::new(Registry::default());
    let ready = Arc::new(std::sync::Barrier::new(SPAWNERS + 1));
    let spawners: Vec<_> = (0..SPAWNERS)
        .map(|_| {
            let registry = Arc::clone(&registry);
            let ready = Arc::clone(&ready);
            std::thread::spawn(move || {
                // One child each before stop_all can run, so the race below
                // always has started children to stop.
                let (starting, first) = spawn_sleeper(&registry, kill);
                starting.started();
                let mut spawned = vec![first];
                ready.wait();
                for _ in 1..ATTEMPTS {
                    if let Ok((starting, child)) =
                        Starting::spawn_in(&registry, &mut sleep_command(), kill)
                    {
                        starting.started();
                        spawned.push(child);
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                spawned
            })
        })
        .collect();
    // Every spawner has a child by now; stop_all runs while they are still
    // mid-loop.
    ready.wait();
    std::thread::sleep(Duration::from_millis(15));

    registry.stop_all();

    let spawned: Vec<SharedChild> = spawners
        .into_iter()
        .flat_map(|spawner| spawner.join().unwrap())
        .collect();
    assert!(spawned.len() >= SPAWNERS);
    for child in &spawned {
        assert!(has_exited(child));
    }
    assert_eq!(registry.len(), 0);
}

#[test]
fn output_within_returns_what_a_quick_command_printed() {
    let mut command = Command::new("sh");
    command.args(["-c", "echo out; echo err >&2"]);
    let output = output_within(&mut command, Duration::from_secs(5)).expect("output");
    assert!(output.status.success());
    assert_eq!(output.stdout, b"out\n");
    assert_eq!(output.stderr, b"err\n");
}

#[test]
fn output_within_kills_a_command_past_its_deadline() {
    let started = Instant::now();
    let error =
        output_within(&mut sleep_command(), Duration::from_millis(200)).expect_err("times out");
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn output_within_does_not_wait_for_a_left_behind_process_holding_its_output() {
    let mut command = Command::new("sh");
    command.args(["-c", "sleep 3 & printf ok"]);
    let started = Instant::now();
    let error = output_within(&mut command, Duration::from_millis(500)).expect_err("times out");
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[test]
fn output_within_reads_more_than_a_pipe_holds() {
    let mut command = Command::new("sh");
    command.args([
        "-c",
        "head -c 1000000 /dev/zero; head -c 1000000 /dev/zero >&2",
    ]);
    let output = output_within(&mut command, Duration::from_secs(10)).expect("output");
    assert_eq!(output.stdout.len(), 1_000_000);
    assert_eq!(output.stderr.len(), 1_000_000);
}

#[test]
fn output_within_waits_for_a_command_that_closed_its_output() {
    let mut command = Command::new("sh");
    command.args(["-c", "printf ok; exec >&- 2>&-; sleep 0.3; exit 3"]);
    let output = output_within(&mut command, Duration::from_secs(10)).expect("output");
    assert_eq!(output.status.code(), Some(3));
    assert_eq!(output.stdout, b"ok");
}

#[test]
fn output_within_stops_a_command_that_never_stops_printing() {
    let started = Instant::now();
    let error =
        output_within(&mut Command::new("yes"), Duration::from_millis(200)).expect_err("times out");
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    assert!(started.elapsed() < Duration::from_secs(5));
}

/// Printing to a pipe fails once nobody reads it, so the process left behind
/// can tell whether the timed-out call still does.
#[test]
fn output_within_closes_the_pipes_a_left_behind_process_still_holds() {
    let dir = tempfile::tempdir().unwrap();
    let mut command = Command::new("sh");
    command.current_dir(dir.path()).args([
        "-c",
        "(trap '' PIPE; sleep 1; echo late || : >stdout; echo late >&2 || : >stderr; : >done) &",
    ]);
    let error = output_within(&mut command, Duration::from_millis(200)).expect_err("times out");
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !dir.path().join("done").exists() {
        assert!(Instant::now() < deadline, "the process left behind is gone");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(dir.path().join("stdout").exists());
    assert!(dir.path().join("stderr").exists());
}
