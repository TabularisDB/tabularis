use super::*;
use crate::drivers::common::encode_blob_full;
use crate::models::DatabaseSelection;
use base64::Engine;
use sqlx::Connection;

async fn export(params: &ConnectionParams, format: ExportFormat) -> String {
    let mut output = Vec::new();
    run_export(
        "sqlite",
        params,
        "SELECT id, payload FROM files",
        &mut output,
        format,
        b',',
        None,
        |_| {},
    )
    .await
    .expect("export");
    String::from_utf8(output).expect("UTF-8 export")
}

#[tokio::test]
async fn data_formats_hold_binary_values_over_the_preview_size_in_full() {
    let directory = tempfile::tempdir().expect("temp dir");
    let path = directory.path().join("files.db");
    let payload: Vec<u8> = (0..30_000u32).map(|i| (i % 251) as u8).collect();
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true);
    let mut connection = sqlx::SqliteConnection::connect_with(&options)
        .await
        .expect("connect");
    sqlx::query("CREATE TABLE files (id INTEGER PRIMARY KEY, payload BLOB)")
        .execute(&mut connection)
        .await
        .expect("create table");
    sqlx::query("INSERT INTO files VALUES (1, ?)")
        .bind(&payload)
        .execute(&mut connection)
        .await
        .expect("insert blob");
    connection.close().await.expect("close");

    let params = ConnectionParams {
        driver: "sqlite".to_string(),
        database: DatabaseSelection::Single(path.to_string_lossy().into_owned()),
        ..Default::default()
    };

    let csv = export(&params, ExportFormat::Csv).await;
    let cell = csv.lines().nth(1).and_then(|line| line.split(',').nth(1));
    let base64 = cell.and_then(|cell| cell.rsplit(':').next()).unwrap();
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(base64)
            .expect("base64"),
        payload
    );

    let full = Value::String(encode_blob_full(&payload));
    let json: Value = serde_json::from_str(&export(&params, ExportFormat::Json).await).unwrap();
    assert_eq!(json[0]["payload"], full);
    let ndjson = export(&params, ExportFormat::Ndjson).await;
    let line: Value = serde_json::from_str(ndjson.trim()).unwrap();
    assert_eq!(line["payload"], full);

    // Made to be read: these keep the preview.
    assert!(export(&params, ExportFormat::Html).await.len() < payload.len());
    crate::pool_manager::close_pool(&params).await;
}
