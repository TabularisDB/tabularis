use crate::clipboard_import::*;
use tauri::{AppHandle, Manager, Runtime, Window};

#[tauri::command]
pub async fn execute_clipboard_import<R: Runtime>(
    window: Window<R>,
    app: AppHandle<R>,
    req: ClipboardImportRequest,
) -> Result<ClipboardImportResult, String> {
    crate::transport::desktop::commands::in_caller_window(&window, async move {
        import_with_runtime(&app.state::<crate::runtime::RuntimeContext>(), None, req).await
    })
    .await
}
