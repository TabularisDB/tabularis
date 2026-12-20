use crate::ui_state::{
    close, compare_and_set_entry, database_path, delete_entry, encode_value, get_entries,
    is_busy_code, set_entry, validate_key, CompareAndSetOutcome, MAX_KEYS_PER_READ, MAX_KEY_LENGTH,
    MAX_VALUE_BYTES,
};
use serde_json::{json, Value};

#[test]
fn accepts_existing_frontend_keys() {
    for key in [
        "tabularis_sidebar_width",
        "tabularis_row_editor_sidebar_width",
        "tabularis_last_seen_version",
        "tabularis_support_prompt_dismissed",
        "tabularis:discord-callout-v2-dismissed",
        "tabularis.format.v1",
        "tabularis:table-layouts",
    ] {
        assert!(validate_key(key).is_ok(), "{key}");
    }
}

#[test]
fn rejects_malformed_keys() {
    for key in [
        String::new(),
        "Upper".to_string(),
        "with space".to_string(),
        "../escape".to_string(),
        "k".repeat(MAX_KEY_LENGTH + 1),
    ] {
        assert!(validate_key(&key).is_err(), "{key}");
    }
}

#[test]
fn caps_value_size() {
    assert!(encode_value(&json!("x".repeat(MAX_VALUE_BYTES - 2))).is_ok());
    assert!(encode_value(&json!("x".repeat(MAX_VALUE_BYTES))).is_err());
}

#[tokio::test]
async fn stores_reads_and_deletes_entries() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());

    assert!(get_entries(&database, None).await.unwrap().is_empty());
    set_entry(&database, "tabularis_sidebar_width", &json!(320))
        .await
        .unwrap();
    set_entry(
        &database,
        "tabularis_support_prompt_dismissed",
        &json!(true),
    )
    .await
    .unwrap();
    set_entry(&database, "tabularis_sidebar_width", &json!(280))
        .await
        .unwrap();

    let all = get_entries(&database, None).await.unwrap();
    assert_eq!(all.get("tabularis_sidebar_width"), Some(&json!(280)));
    assert_eq!(
        all.get("tabularis_support_prompt_dismissed"),
        Some(&json!(true))
    );

    let selected = get_entries(
        &database,
        Some(&["tabularis_sidebar_width".to_string(), "missing".to_string()]),
    )
    .await
    .unwrap();
    assert_eq!(selected.len(), 1);

    assert!(delete_entry(&database, "tabularis_sidebar_width")
        .await
        .unwrap());
    assert!(!delete_entry(&database, "tabularis_sidebar_width")
        .await
        .unwrap());
    assert_eq!(get_entries(&database, None).await.unwrap().len(), 1);
    close(&database).await;
}

#[tokio::test]
async fn persists_across_reopened_pools() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());
    set_entry(&database, "tabularis_last_seen_version", &json!("0.25.0"))
        .await
        .unwrap();
    close(&database).await;

    let entries = get_entries(&database, None).await.unwrap();
    assert_eq!(
        entries.get("tabularis_last_seen_version"),
        Some(&json!("0.25.0"))
    );
    close(&database).await;
}

#[tokio::test]
async fn persists_table_layouts_across_reopened_pools() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());
    let payload = json!({
        "conn-1": {
            "[\"app\",\"public\",\"orders\"]": {
                "hiddenColumns": ["internal_notes"],
                "columnWidths": { "id": 80, "status": 160 },
                "sortClause": "created_at DESC",
                "structuredFilters": [
                    { "id": "f1", "column": "status", "operator": "=", "value": "open", "enabled": true }
                ],
                "filterCombinator": "AND",
                "updatedAt": 1700000000000_i64
            }
        }
    });

    set_entry(&database, "tabularis:table-layouts", &payload)
        .await
        .unwrap();
    close(&database).await;

    let entries = get_entries(&database, Some(&["tabularis:table-layouts".to_string()]))
        .await
        .unwrap();
    assert_eq!(entries.get("tabularis:table-layouts"), Some(&payload));

    assert!(delete_entry(&database, "tabularis:table-layouts")
        .await
        .unwrap());
    assert!(
        get_entries(&database, Some(&["tabularis:table-layouts".to_string()]))
            .await
            .unwrap()
            .is_empty()
    );
    close(&database).await;
}

#[tokio::test]
async fn rejects_invalid_requests_before_touching_the_database() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());
    assert!(set_entry(&database, "Bad Key", &json!(1)).await.is_err());
    let too_many: Vec<String> = (0..=MAX_KEYS_PER_READ).map(|i| format!("k{i}")).collect();
    assert!(get_entries(&database, Some(&too_many)).await.is_err());
    assert!(!database.exists());
}

const PRESETS: &str = "tabularis:filter-presets";

async fn stored(database: &std::path::Path) -> Option<Value> {
    get_entries(database, Some(&[PRESETS.to_string()]))
        .await
        .unwrap()
        .get(PRESETS)
        .cloned()
}

#[tokio::test]
async fn compare_and_set_writes_when_the_stored_value_matches() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());

    // No value yet: `Null` expects exactly that.
    let first = compare_and_set_entry(&database, PRESETS, &json!({"a": 1, "b": 2}), &Value::Null)
        .await
        .unwrap();
    assert_eq!(first, CompareAndSetOutcome::Applied);

    // Compared as JSON, so the key order of the expectation does not matter.
    let second = compare_and_set_entry(
        &database,
        PRESETS,
        &json!({"a": 1, "b": 3}),
        &json!({"b": 2, "a": 1}),
    )
    .await
    .unwrap();
    assert_eq!(second, CompareAndSetOutcome::Applied);
    assert_eq!(stored(&database).await, Some(json!({"a": 1, "b": 3})));
    close(&database).await;
}

#[tokio::test]
async fn compare_and_set_reports_a_conflict_and_keeps_the_stored_value() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());
    set_entry(&database, PRESETS, &json!({"orders": 1}))
        .await
        .unwrap();

    let stale = compare_and_set_entry(&database, PRESETS, &json!({"mine": 1}), &json!({}))
        .await
        .unwrap();
    assert_eq!(
        stale,
        CompareAndSetOutcome::Conflict {
            current: json!({"orders": 1})
        }
    );
    // Expecting no value while one exists conflicts too.
    let missing = compare_and_set_entry(&database, PRESETS, &json!({"mine": 1}), &Value::Null)
        .await
        .unwrap();
    assert!(matches!(missing, CompareAndSetOutcome::Conflict { .. }));
    assert_eq!(stored(&database).await, Some(json!({"orders": 1})));

    // A value is expected but the key has none: the conflict says so with `Null`.
    delete_entry(&database, PRESETS).await.unwrap();
    let gone = compare_and_set_entry(
        &database,
        PRESETS,
        &json!({"mine": 1}),
        &json!({"orders": 1}),
    )
    .await
    .unwrap();
    assert_eq!(
        gone,
        CompareAndSetOutcome::Conflict {
            current: Value::Null
        }
    );
    assert_eq!(stored(&database).await, None);
    close(&database).await;
}

#[tokio::test]
async fn plain_writes_still_replace_without_an_expectation() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());
    compare_and_set_entry(&database, PRESETS, &json!({"a": 1}), &Value::Null)
        .await
        .unwrap();
    set_entry(&database, PRESETS, &json!({"b": 2}))
        .await
        .unwrap();
    assert_eq!(stored(&database).await, Some(json!({"b": 2})));
    close(&database).await;
}

#[tokio::test]
async fn lets_only_one_of_two_racing_writes_with_the_same_expectation_apply() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());
    set_entry(&database, PRESETS, &json!({})).await.unwrap();

    let (orders_value, customers_value, empty) =
        (json!({"orders": 1}), json!({"customers": 1}), json!({}));
    let (orders, customers) = tokio::join!(
        compare_and_set_entry(&database, PRESETS, &orders_value, &empty),
        compare_and_set_entry(&database, PRESETS, &customers_value, &empty),
    );
    let outcomes = [orders.unwrap(), customers.unwrap()];
    let applied = outcomes
        .iter()
        .filter(|outcome| **outcome == CompareAndSetOutcome::Applied)
        .count();
    assert_eq!(applied, 1, "{outcomes:?}");
    // The loser is told what the winner wrote.
    let winner = stored(&database).await.unwrap();
    assert!(outcomes.iter().any(|outcome| *outcome
        == CompareAndSetOutcome::Conflict {
            current: winner.clone()
        }));
    close(&database).await;
}

#[tokio::test]
async fn compare_and_set_validates_before_touching_the_database() {
    let temp = tempfile::tempdir().unwrap();
    let database = database_path(temp.path());
    assert!(
        compare_and_set_entry(&database, "Bad Key", &json!(1), &Value::Null)
            .await
            .is_err()
    );
    let huge = json!("x".repeat(MAX_VALUE_BYTES));
    assert!(
        compare_and_set_entry(&database, PRESETS, &huge, &Value::Null)
            .await
            .is_err()
    );
    assert!(!database.exists());
}

#[test]
fn recognises_busy_and_locked_codes() {
    // SQLITE_BUSY, SQLITE_BUSY_SNAPSHOT, SQLITE_BUSY_TIMEOUT, SQLITE_LOCKED.
    for code in ["5", "517", "773", "6"] {
        assert!(is_busy_code(code), "{code}");
    }
    // SQLITE_ERROR, SQLITE_CONSTRAINT, not a number.
    for code in ["1", "19", "2067", "busy"] {
        assert!(!is_busy_code(code), "{code}");
    }
}
