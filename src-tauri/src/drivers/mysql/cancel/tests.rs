use super::parse_text_connection_id;

#[test]
fn parses_decimal_connection_ids() {
    assert_eq!(parse_text_connection_id("1611").unwrap(), 1611);
    assert_eq!(
        parse_text_connection_id("18446744073709551615").unwrap(),
        u64::MAX
    );
}

#[test]
fn rejects_invalid_or_out_of_range_connection_ids() {
    for value in ["", "-1", "+1", "1 ", "1.5", "abc", "18446744073709551616"] {
        assert!(
            parse_text_connection_id(value).is_err(),
            "accepted {value:?}"
        );
    }
}

mod within_query_timeout {
    use std::time::Duration;

    use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions};

    use super::super::{within_query_timeout, Killer};
    use crate::models::ConnectionParams;

    /// A killer whose `KILL QUERY` connection is refused at once (port 1).
    fn refused_killer() -> Killer {
        let options = MySqlConnectOptions::new().host("127.0.0.1").port(1);
        Killer {
            pool: MySqlPoolOptions::new().connect_lazy_with(options),
            announced_id: 7,
        }
    }

    fn params(query_timeout_secs: Option<u32>) -> ConnectionParams {
        ConnectionParams {
            driver: "mysql".into(),
            query_timeout_secs,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn returns_the_outcome_without_a_timeout() {
        let outcome = within_query_timeout(&params(None), refused_killer(), async {
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok::<_, String>(true)
        })
        .await;
        assert_eq!(outcome, Ok(Ok(true)));
    }

    #[tokio::test]
    async fn reports_a_lookup_the_kill_interrupted_as_stopped() {
        let outcome = within_query_timeout(&params(Some(1)), refused_killer(), async {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            Err::<bool, _>("error returned from database: 1317 (70100): interrupted".to_string())
        })
        .await;
        assert_eq!(
            outcome,
            Ok(Err(
                "Query stopped after 1 s by the connection's query timeout".to_string()
            ))
        );
    }

    #[tokio::test]
    async fn gives_up_on_a_lookup_that_outlives_the_stop() {
        let outcome = within_query_timeout(
            &params(Some(1)),
            refused_killer(),
            std::future::pending::<Result<bool, String>>(),
        )
        .await;
        let error = outcome.expect_err("the connection must be closed");
        assert!(error.contains("did not confirm the stop"), "{error}");
    }
}
