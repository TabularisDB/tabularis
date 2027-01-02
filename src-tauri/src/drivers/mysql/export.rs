use futures::stream::BoxStream;
use futures::StreamExt;
use serde_json::Value;
use sqlx::mysql::MySqlRow;
use sqlx::{Column, Row};

use crate::models::ConnectionParams;
use crate::pool_manager::get_mysql_pool;

use super::extract::{extract_value, extract_value_full};

/// Streams the rows produced by `query` against a MySQL connection, calling
/// `on_row` once per row with the column names (captured from the first row)
/// and the values extracted as `serde_json::Value`s.
///
/// With the `session_id` of a tab inside a transaction, the query runs on
/// that tab's pinned connection, so the export sees its uncommitted changes.
///
/// With `full_binary`, binary values are passed whole instead of as the grid's
/// preview.
///
/// The caller is responsible for ranking, formatting, and finishing whatever
/// sink consumes the rows — this function only handles the database stream.
pub async fn stream_query<F>(
    params: &ConnectionParams,
    query: &str,
    session_id: Option<&str>,
    full_binary: bool,
    mut on_row: F,
) -> Result<(), String>
where
    F: FnMut(&[String], &[Value]) -> Result<(), String> + Send,
{
    // Behind a bastion that rejects prepared statements, stream over the text
    // protocol (COM_QUERY) instead — see `super::force_text_protocol`.
    let as_text = super::force_text_protocol(params);
    if let Some(id) = session_id {
        let mut read = super::tab_session::read(id, params.database.primary()).await?;
        if let Some(conn) = read.connection() {
            let rows = if as_text {
                sqlx::raw_sql(query).fetch(conn)
            } else {
                sqlx::query(query).fetch(conn)
            };
            let streamed = stream_rows(rows, full_binary, &mut on_row).await;
            read.finish(streamed.is_ok()).await;
            return streamed;
        }
    }

    let pool = get_mysql_pool(params).await?;
    let rows = if as_text {
        sqlx::raw_sql(query).fetch(&pool)
    } else {
        sqlx::query(query).fetch(&pool)
    };
    stream_rows(rows, full_binary, &mut on_row).await
}

async fn stream_rows<F>(
    mut rows: BoxStream<'_, Result<MySqlRow, sqlx::Error>>,
    full_binary: bool,
    on_row: &mut F,
) -> Result<(), String>
where
    F: FnMut(&[String], &[Value]) -> Result<(), String> + Send,
{
    let mut headers: Option<Vec<String>> = None;

    while let Some(row_res) = rows.next().await {
        let row = row_res.map_err(|e| e.to_string())?;

        if headers.is_none() {
            headers = Some(row.columns().iter().map(|c| c.name().to_string()).collect());
        }
        let h = headers.as_ref().expect("headers initialized");

        let values: Vec<Value> = (0..row.columns().len())
            .map(|i| match full_binary {
                true => extract_value_full(&row, i),
                false => extract_value(&row, i, None),
            })
            .collect();

        on_row(h, &values)?;
    }

    Ok(())
}
