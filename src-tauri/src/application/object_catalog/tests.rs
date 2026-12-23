use super::*;
use crate::drivers::mysql::MysqlDriver;
use crate::drivers::sqlite::SqliteDriver;
use crate::plugins::driver::{test_driver_with_manifest, test_manifest};

fn keys(names: &[&str]) -> Vec<ObjectKey> {
    names.iter().map(|name| name.to_string().into()).collect()
}

fn routine(name: &str, signature: Option<&str>) -> ObjectKey {
    ObjectKey {
        name: name.to_string(),
        routine_type: Some("FUNCTION".to_string()),
        signature: signature.map(str::to_string),
    }
}

/// Reads the whole list, `size` items at a time.
fn read_all(list: &[ObjectKey], size: usize) -> Vec<Vec<ObjectKey>> {
    let mut pages = Vec::new();
    let mut after = None;
    loop {
        let page = page(list.to_vec(), after.as_ref(), size);
        assert_eq!(page.total, list.len());
        pages.push(page.items);
        match page.next {
            Some(next) => after = Some(next),
            None => return pages,
        }
    }
}

#[test]
fn an_empty_list_is_one_empty_page() {
    assert_eq!(read_all(&[], 2), vec![vec![]]);
}

#[test]
fn the_last_page_has_no_next_when_it_is_full() {
    let list = keys(&["d", "b", "a", "c"]);
    assert_eq!(
        read_all(&list, 2),
        vec![keys(&["a", "b"]), keys(&["c", "d"])]
    );
    assert_eq!(
        read_all(&list, 3),
        vec![keys(&["a", "b", "c"]), keys(&["d"])]
    );
    assert_eq!(read_all(&list, 4).len(), 1);
    assert_eq!(read_all(&list, 5).len(), 1);
}

#[test]
fn changes_between_pages_neither_repeat_nor_skip_objects() {
    let first = page(keys(&["b", "d", "f", "h"]), None, 2);
    assert_eq!(first.items, keys(&["b", "d"]));

    // `a` is new before the cursor, and the object it points to is gone.
    let second = page(keys(&["a", "b", "f", "h"]), first.next.as_ref(), 2);
    assert_eq!(second.items, keys(&["f", "h"]));
    assert_eq!(second.next, None);
}

#[test]
fn overloads_stay_apart_across_pages() {
    let signed = [
        routine("f", Some("a text")),
        routine("f", Some("")),
        routine("f", Some("a integer")),
    ];
    let mut sorted = signed.to_vec();
    sorted.sort();
    assert_eq!(read_all(&signed, 1).concat(), sorted);

    // Without a signature the entries are equal, and still all listed.
    let unsigned = vec![routine("f", None); 5];
    assert_eq!(read_all(&unsigned, 2).concat(), unsigned);
}

#[test]
fn the_kinds_come_from_the_capabilities() {
    let none = DriverCapabilities::default();
    assert_eq!(ObjectKind::supported(&none), vec![ObjectKind::Table]);
    let all = DriverCapabilities {
        views: true,
        materialized_views: true,
        routines: true,
        ..Default::default()
    };
    assert_eq!(ObjectKind::supported(&all), ObjectKind::ALL);
}

#[test]
fn kind_names_match_their_serialized_form() {
    for kind in ObjectKind::ALL {
        assert_eq!(serde_json::to_value(kind).unwrap(), kind.as_str());
        assert_eq!(ObjectKind::parse(kind.as_str()), Some(kind));
    }
    assert_eq!(ObjectKind::parse("trigger"), None);
}

#[test]
fn the_schema_default_depends_on_the_driver() {
    let postgres = DriverCapabilities {
        schemas: true,
        sql_dialect: Some(SqlDialect::Postgres),
        ..Default::default()
    };
    assert_eq!(
        resolve_schema(&postgres, None),
        Ok(Some("public".to_string()))
    );
    assert_eq!(
        resolve_schema(&postgres, Some("reporting")),
        Ok(Some("reporting".to_string()))
    );

    let other = DriverCapabilities {
        schemas: true,
        ..Default::default()
    };
    assert_eq!(
        resolve_schema(&other, None),
        Err(CatalogError::SchemaRequired)
    );

    let flat = DriverCapabilities::default();
    assert_eq!(resolve_schema(&flat, None), Ok(None));
    assert_eq!(
        resolve_schema(&flat, Some("mysql")),
        Err(CatalogError::SchemasNotSupported)
    );
}

#[tokio::test]
async fn mysql_without_a_database_is_not_an_empty_list() {
    let error = list_objects(
        &MysqlDriver::new(),
        &ConnectionParams::default(),
        None,
        ObjectKind::Table,
    )
    .await
    .unwrap_err();
    assert_eq!(error, CatalogError::NoDatabaseSelected);
}

#[tokio::test]
async fn names_are_quoted_for_the_driver() {
    assert_eq!(
        qualified_name(&MysqlDriver::new(), None, "odd`name"),
        "`odd``name`"
    );
    assert_eq!(
        qualified_name(&SqliteDriver::new(), None, "Order"),
        "\"Order\""
    );

    let mut manifest = test_manifest();
    manifest.capabilities.schemas = true;
    manifest.capabilities.identifier_quote = "|".to_string();
    let plugin = test_driver_with_manifest(manifest, |rpc| Err(rpc.method));
    assert_eq!(
        qualified_name(&plugin, Some("sales"), "a|b"),
        "|sales|.|a||b|"
    );
}
