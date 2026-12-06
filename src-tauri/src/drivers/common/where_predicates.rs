use serde_json::Value;
use std::collections::HashMap;

/// Combines row-identity predicates (`pk_map`) with optimistic concurrency
/// guards (`expected_values`), keeping `pk_map` authoritative if a column key
/// appears in both maps (for instance when editing a primary-key column) so
/// identity conditions are never overwritten or duplicated.
pub fn merge_pk_and_expected(
    pk_map: &HashMap<String, Value>,
    expected_values: Option<&HashMap<String, Value>>,
) -> HashMap<String, Value> {
    let mut merged = pk_map.clone();
    if let Some(expected) = expected_values {
        for (col, val) in expected {
            merged.entry(col.clone()).or_insert_with(|| val.clone());
        }
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::merge_pk_and_expected;
    use serde_json::json;
    use std::collections::HashMap;

    #[test]
    fn merges_expected_values_without_overwriting_pk_map() {
        let pk_map = HashMap::from([("id".to_string(), json!(1))]);
        let expected = HashMap::from([
            ("id".to_string(), json!(999)),
            ("name".to_string(), json!("Alice")),
            ("note".to_string(), serde_json::Value::Null),
        ]);

        let merged = merge_pk_and_expected(&pk_map, Some(&expected));
        assert_eq!(merged.get("id"), Some(&json!(1)));
        assert_eq!(merged.get("name"), Some(&json!("Alice")));
        assert_eq!(merged.get("note"), Some(&serde_json::Value::Null));
    }

    #[test]
    fn none_expected_values_preserves_pk_map() {
        let pk_map = HashMap::from([("id".to_string(), json!(7))]);
        let merged = merge_pk_and_expected(&pk_map, None);
        assert_eq!(merged, pk_map);
    }
}
