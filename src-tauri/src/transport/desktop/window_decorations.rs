use crate::config::{get_cached_config, AppConfig, WindowDecorationsMode};
#[cfg(feature = "desktop")]
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

#[cfg(target_os = "linux")]
const TILING_SESSION_VARIABLES: &[&str] = &[
    "HYPRLAND_INSTANCE_SIGNATURE",
    "SWAYSOCK",
    "I3SOCK",
    "NIRI_SOCKET",
    "RIVER_SOCKET",
    "BSPWM_SOCKET",
];

#[cfg(target_os = "linux")]
const TILING_DESKTOPS: &[&str] = &[
    "awesome", "bspwm", "dwm", "hyprland", "i3", "leftwm", "niri", "qtile", "river", "sway",
    "xmonad",
];

pub fn native_decorations_enabled() -> bool {
    native_decorations_enabled_for_mode(get_cached_config().window_decorations.as_ref(), |name| {
        std::env::var(name).ok()
    })
}

#[cfg(feature = "desktop")]
pub fn apply_to_all_windows<R: Runtime>(app: &AppHandle<R>, mode: Option<&WindowDecorationsMode>) {
    let enabled = native_decorations_enabled_for_mode(mode, |name| std::env::var(name).ok());

    for (label, window) in app.webview_windows() {
        if let Err(error) = window.set_decorations(enabled) {
            log::warn!(
                "Failed to set native decorations for window '{}': {}",
                label,
                error
            );
        }
    }
}

/// Whether the windows that show the main layout merge their title bar into it.
/// A window without native decorations has no title bar to merge.
fn overlay_title_bar_enabled(config: &AppConfig) -> bool {
    cfg!(target_os = "macos")
        && config.overlay_title_bar == Some(true)
        && config.window_decorations != Some(WindowDecorationsMode::AlwaysHide)
}

/// The other windows have pages of their own that leave no room for the window buttons.
fn shows_main_layout(label: &str) -> bool {
    label == "main" || label.starts_with("connection-window-")
}

/// Merges the title bar if the setting asks for it, and otherwise leaves the windows
/// alone. Needed for new windows and after `apply_to_all_windows`, which resets the style.
#[cfg(feature = "desktop")]
pub fn merge_title_bar_if_enabled<R: Runtime>(
    windows: impl IntoIterator<Item = WebviewWindow<R>>,
    config: &AppConfig,
) {
    if overlay_title_bar_enabled(config) {
        apply_title_bar(windows, config);
    }
}

/// Switches the title bar of those windows that show the main layout. No-op outside macOS.
#[cfg(feature = "desktop")]
pub fn apply_title_bar<R: Runtime>(
    windows: impl IntoIterator<Item = WebviewWindow<R>>,
    config: &AppConfig,
) {
    let overlay = overlay_title_bar_enabled(config);
    for window in windows {
        if !shows_main_layout(window.label()) {
            continue;
        }
        #[cfg(target_os = "macos")]
        if let Err(error) = set_macos_title_bar(&window, overlay) {
            log::warn!(
                "Failed to set the title bar style for window '{}': {}",
                window.label(),
                error
            );
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (&window, overlay);
    }
}

#[cfg(all(feature = "desktop", target_os = "macos"))]
fn set_macos_title_bar<R: Runtime>(window: &WebviewWindow<R>, overlay: bool) -> tauri::Result<()> {
    use objc2_app_kit::{NSWindow, NSWindowTitleVisibility};

    let target = window.clone();
    let apply = move || {
        let style = if overlay {
            tauri::TitleBarStyle::Overlay
        } else {
            tauri::TitleBarStyle::Visible
        };
        if let Err(error) = target.set_title_bar_style(style) {
            log::warn!("Failed to set the title bar style: {}", error);
        }
        // The title itself is kept: Mission Control and the Window menu show it.
        if let Ok(ns_window) = target.ns_window() {
            // SAFETY: Tauri returns a valid NSWindow for a live window, and AppKit
            // is only used here on the main thread.
            let ns_window = unsafe { &*ns_window.cast::<NSWindow>() };
            ns_window.setTitleVisibility(if overlay {
                NSWindowTitleVisibility::Hidden
            } else {
                NSWindowTitleVisibility::Visible
            });
            super::full_screen_title_bar::sync(ns_window);
        }
    };
    // `set_decorations` replaces the style mask from the main queue, so queue up behind it.
    window.run_on_main_thread(move || dispatch2::DispatchQueue::main().exec_async(apply))
}

fn native_decorations_enabled_for_mode<F>(
    mode: Option<&WindowDecorationsMode>,
    get_variable: F,
) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    match mode.unwrap_or(&WindowDecorationsMode::Automatic) {
        WindowDecorationsMode::AlwaysShow => true,
        WindowDecorationsMode::AlwaysHide => false,
        WindowDecorationsMode::Automatic => automatic_native_decorations_enabled(get_variable),
    }
}

#[cfg(target_os = "linux")]
fn automatic_native_decorations_enabled<F>(get_variable: F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    !is_tiling_session(get_variable)
}

#[cfg(not(target_os = "linux"))]
fn automatic_native_decorations_enabled<F>(_get_variable: F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    true
}

#[cfg(target_os = "linux")]
fn is_tiling_session<F>(get_variable: F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    if TILING_SESSION_VARIABLES
        .iter()
        .any(|name| get_variable(name).is_some())
    {
        return true;
    }

    [
        "XDG_CURRENT_DESKTOP",
        "XDG_SESSION_DESKTOP",
        "DESKTOP_SESSION",
    ]
    .iter()
    .filter_map(|name| get_variable(name))
    .flat_map(|value| {
        value
            .split([':', ';'])
            .map(|part| part.trim().to_ascii_lowercase())
            .collect::<Vec<_>>()
    })
    .any(|desktop| TILING_DESKTOPS.contains(&desktop.as_str()))
}

#[cfg(test)]
#[path = "window_decorations_tests.rs"]
mod tests;
