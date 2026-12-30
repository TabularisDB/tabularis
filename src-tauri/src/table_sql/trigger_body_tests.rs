use super::TriggerBody;

fn is_open(script: &str) -> bool {
    let mut body = TriggerBody::default();
    script.chars().for_each(|ch| body.read(ch));
    body.is_open()
}

#[test]
fn a_trigger_is_open_until_the_end_of_its_body() {
    let trigger = "create temp trigger a after insert on t begin select 1;";
    assert!(is_open(trigger));
    assert!(is_open(&format!("{trigger} end")));
    assert!(is_open(&format!("{trigger} end_of_day;")));
    assert!(is_open(&format!(
        "{trigger} select case 1 when 1 then 2 end;"
    )));
    assert!(!is_open(&format!("{trigger}; END\n;")));
}

#[test]
fn other_statements_never_open_a_body() {
    for script in [
        "",
        "SELECT 1;",
        "CREATE TABLE trigger (a);",
        "DROP TRIGGER a;",
        "INSERT INTO t SELECT 1 AS \u{e9}create, 2 AS trigger;",
    ] {
        assert!(!is_open(script), "{script}");
    }
}

#[test]
fn a_quoted_end_does_not_close_the_body() {
    let mut body = TriggerBody::default();
    "CREATE TRIGGER a AFTER INSERT ON t BEGIN SELECT 1;"
        .chars()
        .for_each(|ch| body.read(ch));
    body.read_quoted();
    body.read(';');
    assert!(body.is_open());
}
