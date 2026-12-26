//! Brings a window to the Space the user is on.

use tauri::WebviewWindow;

/// Focuses the window on the active Space.
///
/// On macOS activating the app does not leave another app's full-screen Space,
/// so a window on a normal desktop would get the focus without being visible.
/// Elsewhere this is a plain focus.
#[tauri::command]
pub async fn focus_window_on_active_space(window: WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let result = macos::focus_on_active_space(&window).await;
    #[cfg(not(target_os = "macos"))]
    let result = window.set_focus().map_err(|error| error.to_string());

    result.map_err(|error| format!("Failed to focus the window on the active Space: {error}"))
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};
    use std::time::Duration;
    use tauri::WebviewWindow;

    /// The first move can be undone while macOS is still animating the window
    /// out of the Dock, so the result is checked and the focus repeated.
    const MAX_ATTEMPTS: usize = 4;
    /// Longer than the Dock animation, which takes about half a second.
    const SETTLE_TIME: Duration = Duration::from_millis(700);

    pub(super) async fn focus_on_active_space(window: &WebviewWindow) -> Result<(), String> {
        let already_moves = with_ns_window(window, |ns_window| {
            set_moves_to_active_space(ns_window, true)
        })
        .await?;
        let result = focus_until_visible(window).await;
        // Only on while focusing, so that later activations keep switching to
        // the Space the window is on.
        if !already_moves {
            with_ns_window(window, |ns_window| {
                set_moves_to_active_space(ns_window, false)
            })
            .await?;
        }
        result
    }

    async fn focus_until_visible(window: &WebviewWindow) -> Result<(), String> {
        for _ in 0..MAX_ATTEMPTS {
            window.set_focus().map_err(|error| error.to_string())?;
            tokio::time::sleep(SETTLE_TIME).await;
            // Without the focus the user has moved on: do not pull them back.
            let settled = with_ns_window(window, |ns_window| {
                ns_window.isOnActiveSpace() || !ns_window.isKeyWindow()
            })
            .await?;
            if settled {
                return Ok(());
            }
        }
        log::warn!("The window is still not on the active Space");
        Ok(())
    }

    /// Returns whether the behavior was already on.
    fn set_moves_to_active_space(ns_window: &NSWindow, enabled: bool) -> bool {
        let mut behavior = ns_window.collectionBehavior();
        let was_enabled = behavior.contains(NSWindowCollectionBehavior::MoveToActiveSpace);
        behavior.set(NSWindowCollectionBehavior::MoveToActiveSpace, enabled);
        ns_window.setCollectionBehavior(behavior);
        was_enabled
    }

    /// Runs `task` with the native window on the main thread, as AppKit requires.
    async fn with_ns_window<T: Send + 'static>(
        window: &WebviewWindow,
        task: impl FnOnce(&NSWindow) -> T + Send + 'static,
    ) -> Result<T, String> {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let target = window.clone();
        window
            .run_on_main_thread(move || {
                let result = target
                    .ns_window()
                    .map_err(|error| error.to_string())
                    .and_then(|pointer| {
                        // SAFETY: Tauri returns the NSWindow of `target`, which
                        // stays alive while this closure runs on the main thread.
                        unsafe { pointer.cast::<NSWindow>().as_ref() }
                            .map(task)
                            .ok_or_else(|| "The native window is missing".to_string())
                    });
                let _ = sender.send(result);
            })
            .map_err(|error| error.to_string())?;
        receiver.await.map_err(|error| error.to_string())?
    }
}
