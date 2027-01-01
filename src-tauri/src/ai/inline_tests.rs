use super::*;

fn request() -> InlineRequest {
    InlineRequest {
        request_id: "test".into(),
        provider: "ollama".into(),
        model: "local".into(),
        prefix: "SELECT ".into(),
        suffix: ";".into(),
        schema: "users".into(),
        dialect: "postgres".into(),
    }
}

#[test]
fn fenced_json_preserves_insertion_whitespace_and_keeps_strict_validation() {
    let json = r#"{"completion":" FROM users\n"}"#;
    for tag in ["", "json", "JSON"] {
        let response = format!("  ```{tag}\r\n{json}\r\n```  ");
        assert_eq!(completion(&response).unwrap(), " FROM users\n");
    }
    for json in [
        r#"{"completion":"x","command":"execute"}"#,
        r#"{"completion":"\u0000"}"#,
        "SELECT 1",
    ] {
        assert!(completion(&format!("```json\n{json}\n```")).is_err());
    }
    let large = serde_json::json!({"completion": "x".repeat(2001)}).to_string();
    assert!(completion(&format!("```json\n{large}\n```")).is_err());
}

#[test]
fn context_and_response_limits_are_enforced_without_losing_whitespace() {
    assert!(validate(&request()).is_ok());
    let mut large = request();
    large.prefix = "x".repeat(4001);
    assert!(validate(&large).is_err());
    let mut large = request();
    large.suffix = "x".repeat(1001);
    assert!(validate(&large).is_err());
    let mut large = request();
    large.schema = "x".repeat(8001);
    assert!(validate(&large).is_err());
    assert_eq!(
        completion(r#"{"completion":" FROM users\n"}"#).unwrap(),
        " FROM users\n"
    );
    assert!(completion("SELECT 1").is_err());
    assert!(completion(r#"{"completion":"x","command":"execute"}"#).is_err());
    assert!(completion(&serde_json::json!({"completion": "x".repeat(2001)}).to_string()).is_err());
}
