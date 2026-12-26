use super::*;
use std::collections::HashSet;
use tempfile::TempDir;

pub(crate) const EVENT: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER: &str = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

pub(crate) fn recovery() -> Recovery {
    let column = |name: &str, type_name: &str, key| Column {
        name: name.to_string(),
        type_schema: "pg_catalog".to_string(),
        type_name: type_name.to_string(),
        type_modifier: -1,
        generated: false,
        key,
    };
    Recovery::new(
        "conn-1".to_string(),
        Server {
            driver: "postgresql".to_string(),
            host: Some("localhost".to_string()),
            port: Some(5432),
            route: "direct".to_string(),
        },
        Captured {
            table: Table {
                oid: 4242,
                database: "app".to_string(),
                schema: "public".to_string(),
                name: "items".to_string(),
                columns: vec![column("id", "int4", Some(1)), column("label", "text", None)],
            },
            settings: BTreeMap::from([("TimeZone".to_string(), "UTC".to_string())]),
            change: Change::Update {
                assigned: vec!["label".to_string()],
                after: vec![vec![Some("1".to_string()), None]],
            },
            before: vec![vec![Some("1".to_string()), Some("it's \\ old".to_string())]],
        },
    )
}

fn file(dir: &Path, event_id: &str, state: &str) -> PathBuf {
    folder(dir).unwrap().join(format!("{event_id}.{state}"))
}

#[test]
fn a_saved_write_reads_back_the_same() {
    let tmp = TempDir::new().unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    assert_eq!(read_in(tmp.path(), EVENT).unwrap(), recovery());
    assert_eq!(blocked_in(tmp.path(), EVENT), None);
    assert!(!file(tmp.path(), EVENT, "partial").exists());
}

#[test]
fn a_changed_way_to_the_server_is_noticed_and_a_new_password_is_not() {
    let tunnelled = || ConnectionParams {
        driver: "postgresql".to_string(),
        host: Some("localhost".to_string()),
        port: Some(5432),
        ssh_enabled: Some(true),
        ssh_connection_id: Some("bastion".to_string()),
        ssh_host: Some("bastion.example".to_string()),
        ssh_port: Some(22),
        connection_uri: Some("postgres://me:p@ss@db.example:5432/app?x=1".to_string()),
        ..Default::default()
    };
    let server = |edit: fn(&mut ConnectionParams)| {
        let saved = tunnelled();
        let mut resolved = tunnelled();
        edit(&mut resolved);
        Server::of(&saved, &resolved)
    };
    let before = server(|_| {});

    // The local end of a tunnel gets a new port each time.
    assert_eq!(before, server(|p| p.port = Some(50123)));
    assert_eq!(before, server(|p| p.password = Some("new".to_string())));
    assert_eq!(before, server(|p| p.ssh_password = Some("new".to_string())));
    let login = |p: &mut ConnectionParams| {
        p.connection_uri = Some("postgres://you:new@db.example:5432/app".to_string())
    };
    assert_eq!(before, server(login));

    // The same shared profile, edited.
    assert_ne!(
        before,
        server(|p| p.ssh_host = Some("staging.example".to_string()))
    );
    let uri = |p: &mut ConnectionParams| {
        p.connection_uri = Some("postgres://me:p@ss@staging.example:5432/app".to_string())
    };
    assert_ne!(before, server(uri));

    let pod = |name: &str| {
        let params = ConnectionParams {
            k8s_enabled: Some(true),
            k8s_resource_name: Some(name.to_string()),
            ..Default::default()
        };
        Server::of(&params, &params)
    };
    assert_eq!(pod("production"), pod("production"));
    assert_ne!(pod("production"), pod("staging"));
}

#[cfg(unix)]
#[test]
fn only_the_owner_can_read_recovery_files() {
    use std::os::unix::fs::PermissionsExt;
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;

    let tmp = TempDir::new().unwrap();
    fs::create_dir(tmp.path().join(UNDO_DIR)).unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    assert_eq!(mode(&folder(tmp.path()).unwrap()), 0o700);
    assert_eq!(mode(&file(tmp.path(), EVENT, AVAILABLE)), 0o600);
    claim_in(tmp.path(), EVENT).unwrap();
    assert_eq!(mode(&file(tmp.path(), EVENT, CLAIMED)), 0o600);
}

#[test]
fn an_event_id_cannot_leave_the_folder() {
    let tmp = TempDir::new().unwrap();
    for id in ["../config", "", "a/b", "/etc/passwd"] {
        assert!(save_in(tmp.path(), id, &recovery()).is_err(), "{id}");
        assert!(read_in(tmp.path(), id).is_err(), "{id}");
        assert_eq!(claim_in(tmp.path(), id), Err(NoUndo::Expired), "{id}");
    }
    assert!(!tmp.path().join(UNDO_DIR).exists());
}

#[test]
fn only_one_caller_claims_a_write() {
    let tmp = TempDir::new().unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    let wins = std::thread::scope(|scope| {
        let claims: Vec<_> = (0..8)
            .map(|_| scope.spawn(|| claim_in(tmp.path(), EVENT).is_ok()))
            .collect();
        claims
            .into_iter()
            .map(|claim| claim.join().unwrap())
            .filter(|won| *won)
            .count()
    });
    assert_eq!(wins, 1);
    assert_eq!(claim_in(tmp.path(), EVENT), Err(NoUndo::UndoInterrupted));
}

#[test]
fn a_released_write_can_be_undone_later_and_a_finished_one_never() {
    let tmp = TempDir::new().unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    claim_in(tmp.path(), EVENT).unwrap();
    release_in(tmp.path(), EVENT).unwrap();
    claim_in(tmp.path(), EVENT).unwrap();
    finish_in(tmp.path(), EVENT).unwrap();
    assert_eq!(blocked_in(tmp.path(), EVENT), Some(NoUndo::Undone));
    assert_eq!(claim_in(tmp.path(), EVENT), Err(NoUndo::Undone));
    assert!(release_in(tmp.path(), EVENT).is_err());
    // The rows are gone, only the marker stays.
    let marker = fs::read(file(tmp.path(), EVENT, UNDONE)).unwrap();
    assert!(marker.is_empty());
}

#[test]
fn a_file_of_another_version_is_refused() {
    let tmp = TempDir::new().unwrap();
    let newer = Recovery {
        version: FILE_VERSION + 1,
        ..recovery()
    };
    save_in(tmp.path(), EVENT, &newer).unwrap();
    assert!(read_in(tmp.path(), EVENT).unwrap_err().contains("version"));
}

#[test]
fn the_folder_stays_under_its_cap() {
    let tmp = TempDir::new().unwrap();
    let size = serde_json::to_vec(&recovery()).unwrap().len() as u64;
    save_capped_in(tmp.path(), EVENT, &recovery(), size).unwrap();
    // Room for one file only: the older one goes.
    save_capped_in(tmp.path(), OTHER, &recovery(), size).unwrap();
    assert_eq!(blocked_in(tmp.path(), EVENT), Some(NoUndo::Expired));
    assert_eq!(blocked_in(tmp.path(), OTHER), None);
    // A running undo keeps its file, so there is no room left.
    claim_in(tmp.path(), OTHER).unwrap();
    assert!(save_capped_in(tmp.path(), EVENT, &recovery(), size).is_err());
    assert!(save_capped_in(tmp.path(), EVENT, &recovery(), size - 1).is_err());
    assert_eq!(blocked_in(tmp.path(), OTHER), Some(NoUndo::UndoInterrupted));
}

#[test]
fn a_new_file_without_an_entry_is_left_alone() {
    let tmp = TempDir::new().unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    save_in(tmp.path(), OTHER, &recovery()).unwrap();
    let old = SystemTime::now() - ORPHAN_AGE - Duration::from_secs(5);
    fs::File::options()
        .write(true)
        .open(file(tmp.path(), OTHER, AVAILABLE))
        .unwrap()
        .set_modified(old)
        .unwrap();
    remove_orphans_in(tmp.path(), &HashSet::from([OTHER.to_string()]));
    assert_eq!(blocked_in(tmp.path(), OTHER), None);
    remove_orphans_in(tmp.path(), &HashSet::new());
    assert_eq!(blocked_in(tmp.path(), OTHER), Some(NoUndo::Expired));
    assert_eq!(blocked_in(tmp.path(), EVENT), None);
}

#[test]
fn clearing_removes_every_file() {
    let tmp = TempDir::new().unwrap();
    clear_in(tmp.path()).unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    clear_in(tmp.path()).unwrap();
    assert!(!tmp.path().join(UNDO_DIR).exists());
}

#[test]
fn a_reason_is_stored_under_the_name_it_serializes_to() {
    for reason in [NoUndo::NoPrimaryKey, NoUndo::Ddl, NoUndo::UndoInterrupted] {
        assert_eq!(serde_json::json!(reason), reason.as_str());
    }
}

#[test]
fn a_half_written_file_is_removed() {
    let tmp = TempDir::new().unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    let partial = file(tmp.path(), OTHER, "partial");
    fs::write(&partial, "{").unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    assert!(partial.exists(), "another process may still write it");
    let old = SystemTime::now() - 2 * ORPHAN_AGE;
    let half = fs::File::options().write(true).open(&partial).unwrap();
    half.set_modified(old).unwrap();
    save_in(tmp.path(), EVENT, &recovery()).unwrap();
    assert!(!partial.exists());

    fs::write(&partial, "{").unwrap();
    remove_in(tmp.path(), OTHER);
    assert!(!partial.exists());
}

#[test]
fn one_history_does_not_remove_the_rows_of_another() {
    let local = tempfile::tempdir().unwrap();
    let (first, second) = (local.path().join("first"), local.path().join("second"));
    fs::create_dir_all(&first).unwrap();
    fs::create_dir_all(&second).unwrap();
    assert_ne!(history_id(&first).unwrap(), history_id(&second).unwrap());
    assert_eq!(history_id(&first).unwrap(), history_id(&first).unwrap());
}

#[test]
fn a_uri_option_that_moves_the_server_is_part_of_its_address() {
    let plain = uri_address("postgres://u:p@one/db?sslmode=require");
    assert_eq!(plain, "one");
    assert_eq!(
        uri_address("postgres://u@one/db?host=two&password=x"),
        "one&host=two"
    );
}

#[cfg(windows)]
#[test]
fn only_the_owner_has_access_to_the_saved_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    save_in(tmp.path(), &id, &recovery()).unwrap();
    for path in [
        folder(tmp.path()).unwrap(),
        file(tmp.path(), &id, AVAILABLE),
    ] {
        let listed = std::process::Command::new("icacls")
            .arg(&path)
            .output()
            .unwrap();
        let rules = String::from_utf8_lossy(&listed.stdout).to_string();
        assert_eq!(rules.matches(":(").count(), 1, "{rules}");
        assert!(rules.contains("OWNER RIGHTS"), "{rules}");
    }
    assert_eq!(read_in(tmp.path(), &id).unwrap(), recovery());
    claim_in(tmp.path(), &id).unwrap();
    finish_in(tmp.path(), &id).unwrap();
    clear_in(tmp.path()).unwrap();
}

#[test]
fn callers_of_a_new_history_agree_on_its_folder() {
    let tmp = TempDir::new().unwrap();
    let ids = std::thread::scope(|scope| {
        let callers: Vec<_> = (0..8)
            .map(|_| scope.spawn(|| history_id(tmp.path()).unwrap()))
            .collect();
        callers
            .into_iter()
            .map(|caller| caller.join().unwrap())
            .collect::<std::collections::HashSet<_>>()
    });
    assert_eq!(ids.len(), 1, "{ids:?}");
}

#[test]
fn rows_are_not_saved_elsewhere_while_the_history_id_cannot_be_read() {
    let tmp = TempDir::new().unwrap();
    fs::create_dir(tmp.path().join(HISTORY_FILENAME)).unwrap();
    let error = save_in(tmp.path(), EVENT, &recovery()).unwrap_err();
    assert!(error.contains("activity history id"), "{error}");
    assert!(clear_in(tmp.path()).is_err());
    assert!(!tmp.path().join(UNDO_DIR).exists());
}

#[test]
fn a_read_only_history_id_keeps_its_folder() {
    let tmp = TempDir::new().unwrap();
    let id = history_id(tmp.path()).unwrap();
    let marker = tmp.path().join(HISTORY_FILENAME);
    let mut permissions = fs::metadata(&marker).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&marker, permissions.clone()).unwrap();
    assert_eq!(history_id(tmp.path()).unwrap(), id);
    // Windows can't remove a read-only file with the temporary directory.
    #[allow(clippy::permissions_set_readonly_false)]
    permissions.set_readonly(false);
    fs::set_permissions(&marker, permissions).unwrap();
}
