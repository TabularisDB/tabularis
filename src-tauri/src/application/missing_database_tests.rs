use super::*;
use crate::models::{ConnectionParams, ConnectionsFile, DatabaseSelection, SavedConnection};
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use std::path::Path;

struct NoSecrets;

impl RuntimeSecrets for NoSecrets {
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

fn selection_of(names: &[&str]) -> DatabaseSelection {
    match names {
        [one] => DatabaseSelection::Single((*one).to_string()),
        many => DatabaseSelection::Multiple(many.iter().map(|name| (*name).to_string()).collect()),
    }
}

#[test]
fn one_of_several_databases_is_pruned() {
    let selection = selection_of(&["app", "analytics"]);
    assert_eq!(
        missing_database_action(&selection, "analytics"),
        MissingDatabaseAction::Prune {
            remaining: vec!["app".into()],
        }
    );
}

#[test]
fn the_only_database_tears_the_session_down() {
    let selection = selection_of(&["app"]);
    assert_eq!(
        missing_database_action(&selection, "app"),
        MissingDatabaseAction::TearDownSession
    );
}

#[test]
fn a_name_outside_the_selection_is_left_alone() {
    let selection = selection_of(&["app", "analytics"]);
    assert_eq!(
        missing_database_action(&selection, "typo"),
        MissingDatabaseAction::Ignore
    );
    assert_eq!(
        missing_database_action(&DatabaseSelection::Single(String::new()), "app"),
        MissingDatabaseAction::Ignore
    );
}

fn runtime_in(dir: &Path) -> RuntimeContext {
    RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(dir.to_path_buf(), dir.to_path_buf())),
        Arc::new(NoopRuntimeEvents),
        Arc::new(NoSecrets),
    )
}

fn save(runtime: &RuntimeContext, database: DatabaseSelection) {
    let saved = SavedConnection {
        id: "conn".into(),
        name: "Conn".into(),
        params: ConnectionParams {
            driver: "mysql".into(),
            database,
            ..Default::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
    };
    crate::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections: vec![saved],
            ..Default::default()
        },
    )
    .unwrap();
}

fn stored_database(runtime: &RuntimeContext) -> DatabaseSelection {
    crate::persistence::load_connections(&runtime.paths.connections_file())
        .unwrap()
        .into_iter()
        .find(|connection| connection.id == "conn")
        .unwrap()
        .params
        .database
}

#[tokio::test]
async fn tearing_down_a_single_database_session_keeps_the_saved_connection() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app"]));
    let state = Arc::new(ApplicationState::default());

    note_missing_database(&runtime, &state, None, "conn", "app").await;

    assert_eq!(stored_database(&runtime), selection_of(&["app"]));
}

#[tokio::test]
async fn pruning_persists_the_databases_that_remain() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app", "analytics"]));
    let state = Arc::new(ApplicationState::default());

    note_missing_database(&runtime, &state, None, "conn", "analytics").await;

    assert_eq!(stored_database(&runtime), selection_of(&["app"]));
}

#[tokio::test]
async fn a_typo_does_not_change_the_saved_selection() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime_in(temp.path());
    save(&runtime, selection_of(&["app", "analytics"]));
    let state = Arc::new(ApplicationState::default());

    note_driver_failure(
        &runtime,
        &state,
        None,
        "conn",
        Some("app"),
        "1049 (42000): Unknown database 'typo'",
    )
    .await;

    assert_eq!(
        stored_database(&runtime),
        selection_of(&["app", "analytics"])
    );
}
