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

mod until_cancelled {
    use std::time::Duration;

    use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions};

    use super::super::{until_cancelled, Killer, CANCEL_GRACE};
    use crate::commands::TransactionalCancelSignal;
    use crate::drivers::cancellable::Cancellable;

    /// Ends a statement as `ended` says, some time after the stop was asked for.
    async fn cancelled(
        ended: Result<Result<u8, String>, String>,
        after: Duration,
    ) -> (Result<Cancellable<u8>, String>, bool) {
        let options = MySqlConnectOptions::new().host("127.0.0.1").port(1);
        let killer = Killer {
            pool: MySqlPoolOptions::new().connect_lazy_with(options),
            announced_id: 7,
        };
        let cancel = TransactionalCancelSignal::new();
        cancel.cancel();
        until_cancelled(&cancel, killer, async {
            tokio::time::sleep(after).await;
            ended
        })
        .await
    }

    #[tokio::test]
    async fn an_ended_statement_is_stopped_whatever_it_answered() {
        let interrupted = "error returned from database: 1317 (70100): interrupted".to_string();
        for ended in [Err(interrupted), Ok(1)] {
            let outcome = cancelled(Ok(ended), Duration::from_millis(50)).await;
            assert_eq!(outcome, (Ok(Cancellable::Stopped), true));
        }
    }

    #[tokio::test]
    async fn a_statement_that_failed_first_keeps_its_error() {
        let gone = "error communicating with database: broken pipe".to_string();
        let outcome = cancelled(Ok(Err(gone.clone())), Duration::from_millis(50)).await;
        assert_eq!(outcome, (Err(gone), true));
    }

    #[tokio::test]
    async fn a_statement_that_goes_on_is_unconfirmed() {
        let (outcome, ended) = cancelled(Ok(Ok(1)), CANCEL_GRACE * 4).await;
        assert!(
            matches!(outcome, Ok(Cancellable::Unconfirmed(_))),
            "{outcome:?}"
        );
        assert!(!ended, "the connection must be closed");
    }
}
