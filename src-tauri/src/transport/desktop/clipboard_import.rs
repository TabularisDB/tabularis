use std::path::PathBuf;

use crate::application::xlsx_import::{
    ExecuteXlsxImportRequest, XlsxImportSource, XlsxPreviewResult,
};
use crate::clipboard_import::*;
use tauri::{AppHandle, Manager, Runtime};

#[tauri::command]
pub async fn execute_clipboard_import<R: Runtime>(
    app: AppHandle<R>,
    req: ClipboardImportRequest,
) -> Result<ClipboardImportResult, String> {
    import_with_runtime(&app.state::<crate::runtime::RuntimeContext>(), None, req).await
}

#[tauri::command]
pub async fn preview_xlsx_import<R: Runtime>(
    app: AppHandle<R>,
    file_path: String,
    sheet_name: Option<String>,
    has_header_row: Option<bool>,
) -> Result<XlsxPreviewResult, String> {
    crate::application::xlsx_import::preview_xlsx_import(
        &app.state::<crate::runtime::RuntimeContext>(),
        XlsxImportSource::FilePath(PathBuf::from(file_path)),
        sheet_name,
        has_header_row,
    )
    .await
}

#[tauri::command]
pub async fn execute_xlsx_import<R: Runtime>(
    app: AppHandle<R>,
    file_path: String,
    req: ExecuteXlsxImportRequest,
) -> Result<ClipboardImportResult, String> {
    crate::application::xlsx_import::execute_xlsx_import(
        &app.state::<crate::runtime::RuntimeContext>(),
        None,
        XlsxImportSource::FilePath(PathBuf::from(file_path)),
        req,
    )
    .await
}
