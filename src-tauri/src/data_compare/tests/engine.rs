use crate::data_compare::engine::{
    Again, Engine, EngineColumn, EngineError, Limits, Outcome, Row, Side,
};
use crate::data_compare::model::{CompareOptions, DiffKind};
use crate::data_compare::rules::Rule;
use crate::data_compare::value::Cell;
use Side::{Source, Target};

const FILTERED: Again = Again {
    filtered: true,
    repeated: true,
};
/// By the filter of the source, whose other rows don't matter.
const HIDDEN: Again = Again {
    filtered: true,
    repeated: false,
};
const IN_PAGES: Again = Again {
    filtered: false,
    repeated: true,
};

fn column(rule: Rule, is_key: bool) -> EngineColumn {
    EngineColumn {
        rule,
        is_key,
        ignored: false,
    }
}

fn engine() -> Engine {
    with_limits(Limits::default())
}

fn with_limits(limits: Limits) -> Engine {
    Engine::new(
        vec![column(Rule::Number, true), column(Rule::Text, false)],
        CompareOptions::default(),
        limits,
    )
}

fn row(id: i64, name: &str) -> Row {
    vec![Cell::number(id.to_string()), Cell::text(name)].into()
}

fn push(engine: &mut Engine, side: Side, id: i64, name: &str) {
    engine.push(side, row(id, name)).expect("within the limits");
}

fn kinds(outcome: &Outcome) -> Vec<(DiffKind, String)> {
    outcome
        .rows
        .iter()
        .map(|row| {
            let key = row.key_row()[0].display(50).expect("a key").text;
            (row.kind, key)
        })
        .collect()
}

#[test]
fn every_kind_of_difference_is_found_and_sorted() {
    let mut engine = engine();
    for (id, name) in [(1, "same"), (2, "old"), (10, "new"), (9, "gone?")] {
        push(&mut engine, Source, id, name);
    }
    for (id, name) in [(3, "extra"), (2, "changed"), (1, "same"), (9, "gone?")] {
        push(&mut engine, Target, id, name);
    }
    let outcome = engine.finish();
    assert_eq!(
        kinds(&outcome),
        [
            (DiffKind::Update, "2".to_string()),
            (DiffKind::Delete, "3".to_string()),
            (DiffKind::Insert, "10".to_string()),
        ]
    );
    assert_eq!(outcome.rows[0].changed.as_ref(), [1]);
    let counts = outcome.counts;
    assert_eq!((counts.source_rows, counts.target_rows), (4, 4));
    assert_eq!(
        (
            counts.identical,
            counts.insert,
            counts.update,
            counts.delete
        ),
        (2, 1, 1, 1)
    );
}

#[test]
fn the_order_rows_arrive_in_doesnt_matter() {
    let forward = {
        let mut engine = engine();
        (1..=50).for_each(|id| push(&mut engine, Source, id, "a"));
        (1..=50).for_each(|id| push(&mut engine, Target, id, if id % 7 == 0 { "b" } else { "a" }));
        engine.finish()
    };
    let shuffled = {
        let mut engine = engine();
        for step in 1..=50 {
            let (a, b) = (step * 23 % 53, step * 31 % 53);
            for (side, id) in [(Source, a), (Target, b)] {
                if id <= 50 {
                    let name = if side == Target && id % 7 == 0 {
                        "b"
                    } else {
                        "a"
                    };
                    push(&mut engine, side, id, name);
                }
            }
        }
        for step in 51..53 {
            let (a, b) = (step * 23 % 53, step * 31 % 53);
            for (side, id) in [(Source, a), (Target, b)] {
                if id <= 50 {
                    let name = if side == Target && id % 7 == 0 {
                        "b"
                    } else {
                        "a"
                    };
                    push(&mut engine, side, id, name);
                }
            }
        }
        engine.finish()
    };
    assert_eq!(forward, shuffled);
    assert_eq!(forward.counts.update, 7);
}

#[test]
fn empty_tables() {
    let outcome = engine().finish();
    assert!(outcome.rows.is_empty());
    let mut one_sided = engine();
    push(&mut one_sided, Source, 1, "a");
    assert_eq!(one_sided.finish().counts.insert, 1);
}

#[test]
fn a_null_key_matches_nothing() {
    let mut engine = engine();
    for side in [Source, Target] {
        let row: Row = vec![Cell::Null, Cell::text("a")].into();
        engine.push(side, row).expect("within the limits");
    }
    let outcome = engine.finish();
    assert_eq!(outcome.counts.null_keys, 2);
    assert!(outcome.rows.is_empty());
}

/// Rows with the same key are left out whenever the second one shows up.
#[test]
fn duplicate_keys_are_left_out() {
    // (side, id, name) in arrival order; key 1 is always the duplicate.
    let orders: [&[(Side, i64, &str)]; 6] = [
        &[(Source, 1, "a"), (Source, 1, "b"), (Target, 1, "a")],
        &[(Source, 1, "a"), (Target, 1, "a"), (Source, 1, "b")],
        &[(Source, 1, "a"), (Target, 1, "z"), (Source, 1, "b")],
        &[(Target, 1, "a"), (Source, 1, "z"), (Source, 1, "z")],
        &[(Target, 1, "a"), (Target, 1, "a"), (Target, 1, "a")],
        &[
            (Source, 1, "a"),
            (Source, 1, "b"),
            (Target, 1, "a"),
            (Target, 1, "b"),
        ],
    ];
    for order in orders {
        let mut engine = engine();
        push(&mut engine, Source, 2, "ok");
        for &(side, id, name) in order {
            push(&mut engine, side, id, name);
        }
        push(&mut engine, Target, 2, "changed");
        let outcome = engine.finish();
        assert_eq!(outcome.counts.duplicate_keys, 1, "{order:?}");
        assert_eq!(
            kinds(&outcome),
            [(DiffKind::Update, "2".to_string())],
            "{order:?}"
        );
        assert_eq!(outcome.counts.identical, 0, "{order:?}");
        assert_eq!(outcome.counts.update, 1, "{order:?}");
        assert_eq!(
            outcome.duplicate_sample,
            Some(vec![Cell::number("1")]),
            "{order:?}"
        );
    }
}

#[test]
fn keys_past_two_to_the_53_stay_apart() {
    let mut engine = engine();
    push(&mut engine, Source, 9_007_199_254_740_993, "a");
    push(&mut engine, Target, 9_007_199_254_740_992, "a");
    let outcome = engine.finish();
    assert_eq!(
        kinds(&outcome),
        [
            (DiffKind::Delete, "9007199254740992".to_string()),
            (DiffKind::Insert, "9007199254740993".to_string()),
        ]
    );
}

#[test]
fn ignored_columns_dont_count_but_are_kept() {
    let mut columns = vec![column(Rule::Number, true), column(Rule::Text, false)];
    columns.push(EngineColumn {
        ignored: true,
        ..column(Rule::Text, false)
    });
    let mut engine = Engine::new(columns, CompareOptions::default(), Limits::default());
    let row = |id: &str, name: &str, at: &str| -> Row {
        vec![Cell::number(id), Cell::text(name), Cell::text(at)].into()
    };
    for (side, id, name, at) in [
        (Source, "1", "a", "monday"),
        (Target, "1", "a", "tuesday"),
        (Source, "2", "a", "monday"),
        (Target, "2", "b", "tuesday"),
    ] {
        engine
            .push(side, row(id, name, at))
            .expect("within the limits");
    }
    let outcome = engine.finish();
    assert_eq!(outcome.counts.identical, 1);
    assert_eq!(outcome.rows[0].changed.as_ref(), [1]);
    assert_eq!(
        outcome.rows[0]
            .source
            .as_deref()
            .map(|cells| cells[2].clone()),
        Some(Cell::text("monday"))
    );
}

#[test]
fn text_options_reach_the_key() {
    let options = CompareOptions {
        ignore_case: true,
        ..CompareOptions::default()
    };
    let columns = vec![column(Rule::Text, true), column(Rule::Number, false)];
    let mut engine = Engine::new(columns, options, Limits::default());
    for (side, code, total) in [(Source, "ABC", "1"), (Target, "abc", "2")] {
        let row: Row = vec![Cell::text(code), Cell::number(total)].into();
        engine.push(side, row).expect("within the limits");
    }
    let outcome = engine.finish();
    assert_eq!(kinds(&outcome), [(DiffKind::Update, "abc".to_string())]);
}

#[test]
fn rows_outside_the_other_filter_are_taken_out() {
    let mut engine = engine();
    push(&mut engine, Source, 1, "a");
    push(&mut engine, Source, 2, "a");
    assert!(engine.has_unmatched(Source));
    assert!(!engine.has_unmatched(Target));
    engine.read_again(Target, &[Cell::number("2.0")], FILTERED);
    engine.read_again(Target, &[Cell::number("99")], FILTERED);
    engine.read_again(Target, &[Cell::Null], FILTERED);
    let outcome = engine.finish();
    assert_eq!(kinds(&outcome), [(DiffKind::Insert, "1".to_string())]);
    assert_eq!(outcome.counts.outside_filter, 1);
}

#[test]
fn rows_skipped_between_two_pages_are_taken_out() {
    let mut engine = engine();
    push(&mut engine, Target, 1, "a");
    push(&mut engine, Target, 2, "a");
    engine.read_again(Source, &[Cell::number("2")], IN_PAGES);
    let outcome = engine.finish();
    assert_eq!(kinds(&outcome), [(DiffKind::Delete, "1".to_string())]);
    let counts = outcome.counts;
    assert_eq!((counts.skipped, counts.outside_filter), (1, 0));
}

/// The target's filter shows one row per key, and hides a second one of 1, 2
/// and 4.
#[test]
fn a_key_the_filter_hides_a_row_of_is_a_duplicate() {
    let mut engine = engine();
    for (side, id, name) in [
        (Source, 1, "new"),
        (Target, 1, "old"),
        (Target, 2, "gone"),
        (Target, 3, "gone"),
        (Source, 4, "same"),
        (Target, 4, "same"),
    ] {
        push(&mut engine, side, id, name);
    }
    for id in [1, 2, 3, 4, 4, 2, 1, 1] {
        engine.read_again(Target, &[Cell::number(id.to_string())], FILTERED);
    }
    // More than one row of the source is no reason: none of them is changed.
    for _ in 0..2 {
        engine.read_again(Source, &[Cell::number("1")], HIDDEN);
    }
    let outcome = engine.finish();
    assert_eq!(kinds(&outcome), [(DiffKind::Delete, "3".to_string())]);
    let counts = outcome.counts;
    assert_eq!((counts.duplicate_keys, counts.outside_filter), (2, 0));
    assert_eq!((counts.identical, counts.update, counts.delete), (1, 0, 1));
    assert_eq!(outcome.duplicate_sample, Some(vec![Cell::number("2")]));
}

#[test]
fn columns_with_inexact_values_are_noted() {
    let mut engine = engine();
    let inexact = |id: &str, name: &str| -> Row {
        let name = Cell::Inexact(Box::new(Cell::text(name)));
        vec![Cell::number(id), name].into()
    };
    engine
        .push(Source, inexact("1", "a"))
        .expect("within the limits");
    push(&mut engine, Target, 1, "a");
    let outcome = engine.finish();
    // Equal, as far as the driver tells.
    assert_eq!(outcome.counts.identical, 1);
    assert_eq!(outcome.inexact, [1].into());
}

#[test]
fn too_many_rows_or_too_much_memory_stop_it() {
    let limits = Limits {
        rows: 2,
        ..Limits::default()
    };
    let mut short = with_limits(limits);
    push(&mut short, Source, 1, "a");
    push(&mut short, Source, 2, "a");
    let error = short.push(Source, row(3, "a")).expect_err("over the limit");
    assert_eq!(error, EngineError::TooManyRows(Source));
    assert!(error
        .message(&limits)
        .contains("source table has more than 2 rows"));

    let mut small = with_limits(Limits {
        bytes: 300,
        ..Limits::default()
    });
    push(&mut small, Source, 1, "a");
    let long = "x".repeat(400);
    assert_eq!(
        small.push(Target, row(2, &long)),
        Err(EngineError::TooMuchMemory)
    );
}

#[test]
fn matched_rows_give_their_memory_back() {
    let mut engine = with_limits(Limits {
        bytes: 2000,
        ..Limits::default()
    });
    for id in 0..5000 {
        push(&mut engine, Source, id, "a name of some length");
        push(&mut engine, Target, id, "a name of some length");
    }
    assert_eq!(engine.finish().counts.identical, 5000);
}

#[test]
fn differences_past_the_limit_are_only_counted() {
    let mut engine = with_limits(Limits {
        differences: 3,
        ..Limits::default()
    });
    for id in 0..10 {
        push(&mut engine, Source, id, "a");
        push(&mut engine, Target, id, "b");
        push(&mut engine, Source, 100 + id, "new");
    }
    let outcome = engine.finish();
    assert_eq!((outcome.counts.update, outcome.counts.insert), (10, 10));
    assert_eq!(outcome.rows.len(), 3);
}

#[test]
fn keys_of_mixed_types_sort_without_a_panic() {
    let columns = vec![column(Rule::Exact, true)];
    let mut engine = Engine::new(columns, CompareOptions::default(), Limits::default());
    let cells = (0..300).map(|n| match n % 5 {
        0 => Cell::number(n.to_string()),
        1 => Cell::Real(f64::from(n) / 3.0),
        2 => Cell::text(format!("t{n}")),
        3 => Cell::Bytes(vec![(n % 251) as u8, 1].into()),
        _ => Cell::number(format!("{n}x")),
    });
    for cell in cells {
        engine
            .push(Source, vec![cell].into())
            .expect("within the limits");
    }
    let outcome = engine.finish();
    assert_eq!(outcome.counts.insert, 300);
    let first = outcome.rows[0].key_row()[0].display(9).expect("a key");
    assert_eq!(first.text, "0");
}

#[test]
fn values_sent_in_part_are_compared_as_far_as_they_go() {
    let whole = |bytes: &[u8]| Cell::Bytes(bytes.into());
    // The first two bytes of four.
    let part = |data: &str| Cell::Partial(format!("BLOB:4:image/png:{data}").into());
    for (source, target, same, in_part) in [
        (part("AAE="), whole(&[0, 1, 2, 3]), true, true),
        (whole(&[0, 1, 2, 3]), part("AAE="), true, true),
        (part("AAE="), part("AAEC"), true, true),
        (part("AAE="), part("AAA="), false, false),
        (part("AAE="), whole(&[0, 1]), false, false),
        (part("AAE="), whole(&[0, 2, 2, 3]), false, false),
        (part("AAE="), Cell::Null, false, false),
        (whole(&[0, 1]), whole(&[0, 1]), true, false),
    ] {
        let shown = format!("{source:?} {target:?}");
        let mut engine = Engine::new(
            vec![column(Rule::Number, true), column(Rule::Exact, false)],
            CompareOptions::default(),
            Limits::default(),
        );
        for (side, value) in [(Source, source), (Target, target)] {
            let row = vec![Cell::number("1"), value];
            engine.push(side, row.into()).expect("within the limits");
        }
        let outcome = engine.finish();
        assert_eq!(outcome.counts.identical == 1, same, "{shown}");
        assert_eq!(outcome.equal_in_part.contains(&1), in_part, "{shown}");
    }
}

#[test]
fn a_key_that_may_be_another_leaves_the_result_in_doubt() {
    let inexact = |cell| Cell::Inexact(Box::new(cell));
    for (key, certain) in [
        (Cell::number("1"), true),
        (inexact(Cell::number("1")), false),
        (inexact(Cell::Null), false),
        (Cell::Partial("BLOB:9:x:".into()), false),
    ] {
        let mut engine = engine();
        push(&mut engine, Target, 1, "a");
        let row: Row = vec![key.clone(), inexact(Cell::text("a"))].into();
        engine.push(Source, row).unwrap();
        assert_eq!(engine.is_certain(), certain, "{key:?}");
        assert_eq!(engine.finish().uncertain, !certain, "{key:?}");
        // The same when it only turns up in a search.
        let mut engine = engine_with_target();
        engine.looked_up(
            Source,
            &[vec![Cell::number("1")]],
            &[vec![key.clone()].into()],
            IN_PAGES,
        );
        assert_eq!(engine.is_certain(), certain, "{key:?}");
    }
}

fn engine_with_target() -> Engine {
    let mut engine = engine();
    push(&mut engine, Target, 1, "a");
    engine
}

#[test]
fn the_keys_to_look_up_are_the_ones_that_matter() {
    let mut engine = engine();
    for (side, id, name) in [
        (Source, 1, "same"),
        (Target, 1, "same"),
        (Source, 2, "new"),
        (Target, 2, "old"),
        (Source, 3, "only here"),
        (Target, 4, "only there"),
    ] {
        push(&mut engine, side, id, name);
    }
    let keys = |side, missing, repeated| {
        let mut keys: Vec<String> = engine
            .keys_to_look_up(side, missing, repeated)
            .into_iter()
            .map(|at| engine.key_at(at, side).expect("a key"))
            .map(|key| key[0].display(9).expect("a value").text)
            .collect();
        keys.sort();
        keys.join(",")
    };
    assert_eq!(keys(Source, true, false), "4");
    assert_eq!(keys(Target, true, false), "3");
    assert_eq!(keys(Source, false, true), "2,3");
    assert_eq!(keys(Target, true, true), "2,3,4");
}

/// The table's own `=` ignores the case, the comparison doesn't.
#[test]
fn a_search_that_finds_more_than_its_keys_counts_only_those() {
    let columns = vec![column(Rule::Text, true), column(Rule::Text, false)];
    let mut engine = Engine::new(columns, CompareOptions::default(), Limits::default());
    let row = |key: &str, name: &str| -> Row { vec![Cell::text(key), Cell::text(name)].into() };
    for (side, key, name) in [
        (Source, "abc", "new"),
        (Target, "abc", "old"),
        (Source, "ABC", "new"),
        (Target, "ABC", "old"),
        (Target, "x", "here twice, read once"),
        (Target, "y", "skipped in the source"),
    ] {
        engine.push(side, row(key, name)).unwrap();
    }
    let keys = |keys: &[&str]| -> Vec<Vec<Cell>> {
        keys.iter().map(|key| vec![Cell::text(*key)]).collect()
    };
    let found = |names: &[&str]| -> Vec<Row> {
        names
            .iter()
            .map(|key| vec![Cell::text(*key)].into())
            .collect()
    };
    let both = ["abc", "ABC"];
    engine.looked_up(Target, &keys(&["abc"]), &found(&both), IN_PAGES);
    engine.looked_up(
        Target,
        &keys(&["ABC", "x"]),
        &found(&["abc", "ABC", "x", "x"]),
        IN_PAGES,
    );
    engine.looked_up(Source, &keys(&["x", "y"]), &found(&["Y", "y"]), IN_PAGES);
    let outcome = engine.finish();
    let updates = [
        (DiffKind::Update, "ABC".into()),
        (DiffKind::Update, "abc".into()),
    ];
    assert_eq!(kinds(&outcome), updates);
    let counts = outcome.counts;
    assert_eq!((counts.duplicate_keys, counts.skipped), (1, 1));
}
