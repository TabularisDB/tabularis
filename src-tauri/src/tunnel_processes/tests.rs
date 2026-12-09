use super::*;
use std::process::Command;
use std::time::{Duration, Instant};

fn sleeper() -> SharedChild {
    Arc::new(Mutex::new(Command::new("sleep").arg("30").spawn().unwrap()))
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
    let child = sleeper();
    let _starting = Starting::track_in(&registry, &child, kill);

    registry.stop_all();

    assert!(has_exited(&child));
    assert_eq!(registry.len(), 0);
}

#[test]
fn stop_all_stops_a_started_child_until_it_is_untracked() {
    let registry = Registry::default();
    let started = sleeper();
    Starting::track_in(&registry, &started, kill).started();
    let stopped = sleeper();
    Starting::track_in(&registry, &stopped, kill).started();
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
    let child = sleeper();
    {
        let _starting = Starting::track_in(&registry, &child, kill);
        assert_eq!(registry.len(), 1);
        stop_and_reap(&child);
    }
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
    let child = sleeper();
    Starting::track_in(&registry, &child, mark_and_kill).started();

    registry.stop_all();

    assert!(STOPPED_WITH_CUSTOM.load(std::sync::atomic::Ordering::SeqCst));
    assert!(has_exited(&child));
}

#[test]
fn stop_all_and_untrack_tolerate_an_exited_or_unknown_child() {
    let registry = Registry::default();
    let exited = sleeper();
    Starting::track_in(&registry, &exited, kill).started();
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
    let exited = sleeper();
    Starting::track_in(&registry, &exited, record_stop).started();
    // Killed and reaped elsewhere (a dead tunnel's `is_alive` reaps it), but
    // still tracked: its pid may belong to another process by now.
    stop_and_reap(&exited);
    let exited_pid = exited.lock().unwrap().id();

    registry.stop_all();

    assert!(!STOPPED.lock().unwrap().contains(&exited_pid));
    assert_eq!(registry.len(), 0);
}
