use super::*;
use crate::models::Pagination;
use serde_json::json;
use std::sync::Weak;

const LIMITS: CaptureLimits = CaptureLimits {
    rows: 1_000,
    page_rows: 50,
    page_bytes: 64 * 1024,
    retained_bytes: 1024 * 1024,
};

fn result(rows: Vec<Vec<Value>>) -> QueryResult {
    QueryResult {
        columns: vec!["id".into(), "note".into()],
        rows,
        affected_rows: 0,
        truncated: false,
        pagination: None,
        additional_results: None,
        column_sources: None,
        server_time_ms: None,
        fetch_time_ms: None,
    }
}

fn numbered(count: usize) -> Vec<Vec<Value>> {
    (1..=count).map(|id| vec![json!(id), json!("x")]).collect()
}

fn capture(rows: Vec<Vec<Value>>, limits: &CaptureLimits) -> ResultSnapshot {
    ResultSnapshot::capture(result(rows), limits).unwrap()
}

fn ids(page: &ResultPage) -> Vec<u64> {
    page.rows
        .iter()
        .map(|row| row[0].as_u64().unwrap())
        .collect()
}

mod capture {
    use super::*;

    #[test]
    fn pages_cover_every_row_once_and_the_last_one_ends_the_result() {
        let snapshot = capture(numbered(120), &LIMITS);

        let pages: Vec<_> = (1..=3).map(|n| snapshot.page(n).unwrap()).collect();
        assert_eq!(ids(&pages[0]), (1..=50).collect::<Vec<_>>());
        assert_eq!(ids(&pages[1]), (51..=100).collect::<Vec<_>>());
        assert_eq!(ids(&pages[2]), (101..=120).collect::<Vec<_>>());
        for (page, first_row) in pages.iter().zip([1, 51, 101]) {
            assert_eq!(page.first_row, Some(first_row));
            assert_eq!((page.total_pages, page.snapshot_rows), (3, 120));
            assert_eq!(page.has_more, page.page < 3);
            assert_eq!(page.end_of_results, page.page == 3);
            assert!(!page.truncated);
        }
        assert!(snapshot.page(0).is_none());
        assert!(snapshot.page(4).is_none());
    }

    #[test]
    fn a_full_last_page_is_not_followed_by_an_empty_one() {
        let snapshot = capture(numbered(100), &LIMITS);
        assert_eq!(snapshot.total_pages(), 2);
        assert!(snapshot.page(2).unwrap().end_of_results);
    }

    #[test]
    fn an_empty_result_is_one_page_with_its_columns() {
        let snapshot = capture(vec![], &LIMITS);
        let page = snapshot.page(1).unwrap();
        assert_eq!(page.columns, ["id", "note"]);
        assert!(page.rows.is_empty() && page.end_of_results && !page.has_more);
        assert_eq!((page.total_pages, page.first_row), (1, None));
    }

    /// `(rows returned, reported truncated, reported has_more) -> cut off by`
    #[test]
    fn a_cut_off_result_never_looks_like_its_end() {
        let limits = CaptureLimits {
            rows: 100,
            ..LIMITS
        };
        for (rows, truncated, has_more, expected) in [
            (99, false, None, None),
            (100, false, None, None),
            (100, false, Some(false), None),
            (101, false, None, Some(Truncation::Limit)),
            (101, true, Some(true), Some(Truncation::Limit)),
            (60, true, None, Some(Truncation::Driver)),
            (60, false, Some(true), Some(Truncation::Driver)),
        ] {
            let mut result = result(numbered(rows));
            result.truncated = truncated;
            result.pagination = has_more.map(|has_more| Pagination {
                page: 1,
                page_size: 101,
                total_rows: None,
                has_more,
            });
            let snapshot = ResultSnapshot::capture(result, &limits).unwrap();

            let label = format!("{rows} rows, {truncated}, {has_more:?}");
            let last = snapshot.page(snapshot.total_pages()).unwrap();
            assert_eq!(last.snapshot_rows, rows.min(100), "{label}");
            assert_eq!(last.truncated_by, expected, "{label}");
            assert_eq!(last.truncated, expected.is_some(), "{label}");
            assert_eq!(last.end_of_results, expected.is_none(), "{label}");
            assert!(!last.has_more, "{label}");
            // Known from the first page on, not only at the end.
            assert_eq!(snapshot.page(1).unwrap().truncated_by, expected, "{label}");
        }
    }

    #[test]
    fn a_page_ends_early_when_its_text_is_full() {
        let rows = (1..=20)
            .map(|id| vec![json!(id), json!("x".repeat(10_000))])
            .collect();
        let snapshot = capture(rows, &LIMITS);

        let mut seen = vec![];
        for number in 1..=snapshot.total_pages() {
            let page = snapshot.page(number).unwrap();
            assert_eq!(page.first_row, Some(seen.len() + 1));
            assert_eq!(page.rows.len(), if number < 4 { 6 } else { 2 });
            seen.extend(ids(&page));
        }
        assert_eq!(seen, (1..=20).collect::<Vec<_>>());
    }

    #[test]
    fn a_row_too_large_for_a_page_is_reported_and_the_rest_follows() {
        let mut rows = numbered(4);
        rows[1][1] = json!("y".repeat(LIMITS.page_bytes));
        let snapshot = capture(rows, &LIMITS);

        assert_eq!(snapshot.total_pages(), 1);
        let page = snapshot.page(1).unwrap();
        assert_eq!(ids(&page), [1, 3, 4]);
        assert_eq!(page.snapshot_rows, 4);
        assert!(page.end_of_results);
        let skipped = page.skipped_rows[0];
        assert_eq!(skipped.row, 2);
        assert!(skipped.bytes > LIMITS.page_bytes);
        assert_eq!(skipped.largest_column.as_deref(), Some("note"));
        assert!(snapshot.retained_bytes < 1024, "the row must not be kept");
    }

    #[test]
    fn a_result_of_only_oversized_rows_still_ends() {
        let large = json!("y".repeat(LIMITS.page_bytes));
        let snapshot = capture(vec![vec![json!(1), large]; 120], &LIMITS);

        assert_eq!(snapshot.total_pages(), 3);
        let skipped: Vec<_> = (1..=3)
            .flat_map(|n| snapshot.page(n).unwrap().skipped_rows)
            .map(|skipped| skipped.row)
            .collect();
        assert_eq!(skipped, (1..=120).collect::<Vec<_>>());
        assert!(snapshot.page(3).unwrap().end_of_results);
    }

    #[test]
    fn rows_beyond_the_memory_of_a_snapshot_are_cut_off() {
        let limits = CaptureLimits {
            retained_bytes: 10_000,
            ..LIMITS
        };
        let snapshot = capture(numbered(1_000), &limits);

        assert!(snapshot.retained_bytes <= 10_000);
        let last = snapshot.page(snapshot.total_pages()).unwrap();
        assert!((10..1_000).contains(&last.snapshot_rows));
        assert_eq!(last.truncated_by, Some(Truncation::SnapshotSize));
        assert!(!last.end_of_results && !last.has_more);
    }

    #[test]
    fn the_page_index_counts_for_the_memory_of_a_snapshot() {
        let paged = |page_rows| {
            let limits = CaptureLimits {
                page_rows,
                ..LIMITS
            };
            capture(numbered(600), &limits)
        };
        let one_page = paged(600).retained_bytes;
        let many_pages = paged(1);
        assert_eq!(many_pages.total_pages(), 600);
        assert_eq!(
            many_pages.retained_bytes,
            one_page + 599 * size_of::<usize>()
        );

        // The rows alone would fit.
        let limits = CaptureLimits {
            page_rows: 1,
            retained_bytes: one_page,
            ..LIMITS
        };
        let cut = capture(numbered(600), &limits);
        assert!(cut.retained_bytes <= one_page);
        assert_eq!(cut.truncated_by, Some(Truncation::SnapshotSize));
    }

    #[test]
    fn columns_that_fill_the_page_are_refused() {
        let mut wide = result(vec![]);
        wide.columns = (0..2_000).map(|n| format!("column_{n}")).collect();
        assert_eq!(
            ResultSnapshot::capture(wide, &LIMITS).err(),
            Some(TooManyColumns)
        );
    }

    #[test]
    fn further_result_sets_are_counted() {
        let mut several = result(numbered(1));
        several.additional_results = Some(vec![result(numbered(2)), result(vec![])]);
        let snapshot = ResultSnapshot::capture(several, &LIMITS).unwrap();
        assert_eq!(snapshot.page(1).unwrap().omitted_result_sets, 2);
    }
}

mod measure_text {
    use super::*;
    use crate::application::result_snapshots::measure::text_bytes;

    fn samples() -> Vec<Value> {
        vec![
            json!(null),
            json!([true, false, null, -12, 1.5, 0]),
            json!("quote \" backslash \\ newline \n tab \t bell \u{7} back \u{8} é 日本 🦀"),
            json!([]),
            json!({}),
            json!({ "a": { "b": [1, { "c": [] }], "key \"x\"": {} }, "d": "e" }),
            json!([[1, 2], ["a", ["b", { "c": null }]]]),
        ]
    }

    #[test]
    fn it_is_the_length_of_pretty_json() {
        for value in samples() {
            assert_eq!(
                text_bytes(&value, 0),
                serde_json::to_string_pretty(&value).unwrap().len(),
                "{value}"
            );
        }
    }

    #[test]
    fn every_page_fits_in_both_formats() {
        let mut values = samples();
        // Short in JSON, hundreds of digits in TOON.
        values.extend([json!(1e300), json!(-2.5e-300), json!(u64::MAX)]);
        values.push(json!("\u{1}\n\"".repeat(300)));
        let rows = (0..900)
            .map(|n| vec![json!(n), values[n % values.len()].clone()])
            .collect();
        let limits = CaptureLimits {
            page_rows: 500,
            page_bytes: 16 * 1024,
            ..LIMITS
        };
        let snapshot = capture(rows, &limits);

        let mut fullest = 0;
        for number in 1..=snapshot.total_pages() {
            let page = snapshot.page(number).unwrap();
            let json = serde_json::to_string_pretty(&page).unwrap().len();
            let toon = toon_format::encode_default(&page).unwrap().len();
            assert!(json <= limits.page_bytes, "page {number}: {json} as JSON");
            assert!(toon <= limits.page_bytes, "page {number}: {toon} as TOON");
            fullest = fullest.max(json);
        }
        assert!(fullest > limits.page_bytes / 2, "pages must fill up");
    }

    /// `[]` in JSON is `[0]:` in TOON, so these pages are longer there.
    #[test]
    fn a_page_of_empty_arrays_fits_in_both_formats() {
        let limits = CaptureLimits {
            page_rows: 1_000,
            page_bytes: 256 * 1024,
            retained_bytes: 16 * 1024 * 1024,
            ..LIMITS
        };
        let rows = (0..300)
            .map(|n| vec![json!(n), json!(vec![json!([]); 200])])
            .collect();
        let snapshot = capture(rows, &limits);

        let page = snapshot.page(1).unwrap();
        assert!(page.has_more, "the page must be cut by its text");
        let json = serde_json::to_string_pretty(&page).unwrap().len();
        let toon = toon_format::encode_default(&page).unwrap().len();
        assert!(json <= limits.page_bytes, "{json} as JSON");
        assert!(toon <= limits.page_bytes, "{toon} as TOON");
        assert!(toon > limits.page_bytes * 9 / 10, "{toon} leaves too much");
    }

    #[test]
    fn small_values_count_for_the_memory_they_take() {
        let snapshot = capture(vec![vec![json!(1); 100]; 10], &LIMITS);
        assert!(snapshot.retained_bytes >= 10 * 100 * size_of::<Value>());
    }
}

mod store {
    use super::*;

    const STORE: StoreLimits = StoreLimits {
        snapshots: 3,
        retained_bytes: 1024 * 1024,
        lifetime: Duration::from_secs(60),
    };

    fn store(limits: StoreLimits) -> SnapshotStore<&'static str> {
        SnapshotStore::new(limits)
    }

    fn weak(held: HeldSnapshot<&'static str>) -> Weak<ResultSnapshot> {
        Arc::downgrade(&held.snapshot)
    }

    fn ended(store: &SnapshotStore<&'static str>, handle: Uuid) -> HandleError {
        match store.get(handle) {
            Ok(_) => panic!("the snapshot is still held"),
            Err(error) => error,
        }
    }

    #[tokio::test]
    async fn a_handle_returns_its_own_snapshot_until_it_is_closed() {
        let store = store(STORE);
        let (first, held) = store.insert("first", capture(numbered(1), &LIMITS));
        let released = weak(held);
        let (second, _) = store.insert("second", capture(numbered(2), &LIMITS));

        assert_eq!(store.get(first).unwrap().source, "first");
        let held = store.get(second).unwrap();
        assert_eq!(held.source, "second");
        assert_eq!(held.snapshot.page(1).unwrap().rows.len(), 2);
        assert!(held.expires_in() <= STORE.lifetime);

        assert!(released.upgrade().is_some());
        assert_eq!(store.end(first, Ended::Closed).unwrap().source, "first");
        assert!(released.upgrade().is_none(), "closing must free the rows");
        assert_eq!(ended(&store, first), HandleError::Ended(Ended::Closed));
        assert_eq!(
            store.end(first, Ended::Closed).err(),
            Some(HandleError::Ended(Ended::Closed))
        );
        assert!(store.get(second).is_ok());
        assert_eq!(ended(&store, Uuid::new_v4()), HandleError::Unknown);
    }

    #[tokio::test]
    async fn a_handle_of_another_store_is_unknown() {
        let (handle, _) = store(STORE).insert("other", capture(numbered(1), &LIMITS));
        assert_eq!(ended(&store(STORE), handle), HandleError::Unknown);
    }

    #[tokio::test]
    async fn the_oldest_snapshot_makes_room_for_a_new_one() {
        let store = store(STORE);
        let handles: Vec<_> = (0..4)
            .map(|_| store.insert("", capture(numbered(1), &LIMITS)).0)
            .collect();
        assert_eq!(
            ended(&store, handles[0]),
            HandleError::Ended(Ended::Evicted)
        );
        assert!(handles[1..].iter().all(|handle| store.get(*handle).is_ok()));
    }

    #[tokio::test]
    async fn memory_is_bounded_over_all_snapshots() {
        let size = capture(numbered(100), &LIMITS).retained_bytes;
        let store = store(StoreLimits {
            retained_bytes: size * 5 / 2,
            ..STORE
        });
        let handles: Vec<_> = (0..3)
            .map(|_| store.insert("", capture(numbered(100), &LIMITS)).0)
            .collect();
        assert_eq!(
            ended(&store, handles[0]),
            HandleError::Ended(Ended::Evicted)
        );
        assert!(store.get(handles[1]).is_ok() && store.get(handles[2]).is_ok());
    }

    /// The MCP loop blocks on stdin between requests, so the rows have to go
    /// without anyone asking for them.
    #[tokio::test]
    async fn expired_rows_are_freed_without_another_request() {
        let store = store(StoreLimits {
            lifetime: Duration::from_millis(100),
            ..STORE
        });
        // Twice: the release task stops when nothing is left to wait for.
        for _ in 0..2 {
            let (handle, held) = store.insert("", capture(numbered(1), &LIMITS));
            let released = weak(held);
            assert!(released.upgrade().is_some());
            for _ in 0..200 {
                if released.upgrade().is_none() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            assert!(released.upgrade().is_none(), "expiry must free the rows");
            assert_eq!(ended(&store, handle), HandleError::Ended(Ended::Expired));
        }
    }

    #[tokio::test]
    async fn reading_does_not_extend_the_lifetime() {
        let store = store(STORE);
        let (handle, held) = store.insert("", capture(numbered(1), &LIMITS));
        assert_eq!(store.get(handle).unwrap().expires_at, held.expires_at);
        lock(&store.state).expire(held.expires_at);
        assert_eq!(ended(&store, handle), HandleError::Ended(Ended::Expired));
    }

    #[tokio::test]
    async fn clearing_frees_everything_and_forgets_the_handles() {
        let store = store(STORE);
        let (handle, held) = store.insert("", capture(numbered(1), &LIMITS));
        let released = weak(held);
        store.clear();
        assert!(released.upgrade().is_none());
        assert_eq!(ended(&store, handle), HandleError::Unknown);
    }

    #[tokio::test]
    async fn only_recent_handles_keep_their_reason() {
        let store = store(STORE);
        let handles: Vec<_> = (0..=MAX_ENDED_HANDLES)
            .map(|_| {
                let (handle, _) = store.insert("", capture(vec![], &LIMITS));
                store.end(handle, Ended::Revoked).unwrap();
                handle
            })
            .collect();
        assert_eq!(ended(&store, handles[0]), HandleError::Unknown);
        assert_eq!(
            ended(&store, handles[1]),
            HandleError::Ended(Ended::Revoked)
        );
    }
}
