//! Keeps the merged title bar in one piece in macOS full screen.
//!
//! In full screen AppKit moves the title bar into a window of its own, which slides
//! over the page together with the menu bar. That would cover the app's own title bar
//! with a second one. So that window is emptied, the page gets window buttons that
//! stay, and the page moves down as far as the menu bar would cover it.

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, NSObjectProtocol};
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSAutoresizingMaskOptions, NSUserInterfaceItemIdentification, NSView, NSWindow, NSWindowButton,
    NSWindowDidEnterFullScreenNotification, NSWindowDidMoveNotification, NSWindowStyleMask,
    NSWindowTitleVisibility, NSWindowWillExitFullScreenNotification,
};
use objc2_foundation::{
    ns_string, NSNotification, NSNotificationCenter, NSNotificationName, NSPoint, NSRect, NSSize,
};
use std::ptr::NonNull;
use std::sync::Once;

const BUTTONS: [NSWindowButton; 3] = [
    NSWindowButton::CloseButton,
    NSWindowButton::MiniaturizeButton,
    NSWindowButton::ZoomButton,
];

/// Applies the current title bar style to a window that may be in full screen already,
/// and from the first call on follows every window in and out of full screen.
pub fn sync(window: &NSWindow) {
    static FOLLOW: Once = Once::new();
    FOLLOW.call_once(|| {
        // SAFETY: AppKit's notification names are constants.
        unsafe {
            observe(NSWindowDidEnterFullScreenNotification, |window| {
                update(window, true)
            });
            observe(NSWindowWillExitFullScreenNotification, |window| {
                update(window, false)
            });
            observe(NSWindowDidMoveNotification, follow_system_title_bar);
        }
    });
    update(
        window,
        window.styleMask().contains(NSWindowStyleMask::FullScreen),
    );
}

fn observe(name: &NSNotificationName, handler: fn(&NSWindow)) {
    let block = RcBlock::new(move |notification: NonNull<NSNotification>| {
        // SAFETY: the notification is valid during the call.
        let object = unsafe { notification.as_ref() }.object();
        if let Some(window) = object.and_then(|object| object.downcast::<NSWindow>().ok()) {
            handler(&window);
        }
    });
    // SAFETY: AppKit posts window notifications on the main thread, where the block
    // runs too. The center keeps the observer for as long as the app runs.
    unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(name),
            None,
            None,
            &block,
        );
    }
}

fn update(window: &NSWindow, full_screen: bool) {
    let (Some(mtm), Some(page)) = (MainThreadMarker::new(), window.contentView()) else {
        return;
    };
    let had_buttons = page_buttons(&page).map(|buttons| buttons.removeFromSuperview());
    let merged = full_screen
        && window.titlebarAppearsTransparent()
        && window.titleVisibility() == NSWindowTitleVisibility::Hidden;
    if !merged && had_buttons.is_none() {
        return;
    }

    page.setFrameOrigin(NSPoint::ZERO);
    if merged {
        add_buttons(window, &page, mtm);
    }
}

fn page_buttons(page: &NSView) -> Option<Retained<NSView>> {
    page.subviews()
        .iter()
        .find(|view| view.identifier().as_deref() == Some(ns_string!("merged-title-bar-buttons")))
}

/// Puts a working copy of the window buttons where the originals are outside full screen.
fn add_buttons(window: &NSWindow, page: &NSView, mtm: MainThreadMarker) {
    let holder = NSView::new(mtm);
    let mut size = NSSize::ZERO;
    for kind in BUTTONS {
        let (Some(original), Some(copy)) = (
            window.standardWindowButton(kind),
            NSWindow::standardWindowButton_forStyleMask(kind, window.styleMask(), mtm),
        ) else {
            continue;
        };
        let frame = original.frame();
        size.width = size.width.max(frame.origin.x + frame.size.width);
        // SAFETY: the superview is only read here, while the window keeps it alive.
        if let Some(bar) = unsafe { original.superview() } {
            size.height = bar.frame().size.height;
        }
        copy.setFrame(frame);
        copy.setEnabled(original.isEnabled());
        holder.addSubview(&copy);
    }
    let top = page.bounds().size.height - size.height;
    holder.setFrame(NSRect::new(NSPoint::new(0.0, top), size));
    holder.setAutoresizingMask(NSAutoresizingMaskOptions::ViewMinYMargin);
    holder.setIdentifier(Some(ns_string!("merged-title-bar-buttons")));
    page.addSubview(&holder);
}

/// Empties the system's title bar as it slides in. It hangs below the menu bar, so on
/// a display without a camera housing it tells how much of the page the menu bar covers.
fn follow_system_title_bar(bar: &NSWindow) {
    // Not by class name: AppKit observes this window, which gives it a generated subclass.
    if !AnyClass::get(c"NSToolbarFullScreenWindow").is_some_and(|class| bar.isKindOfClass(class)) {
        return;
    }
    let Some(window) = bar.parentWindow() else {
        return;
    };
    let Some(page) = window.contentView() else {
        return;
    };
    let merged = page_buttons(&page).is_some();
    if let Some(content) = bar.contentView() {
        content.setHidden(merged);
    }
    bar.setIgnoresMouseEvents(merged);
    if merged {
        let covered = top(&window) - top(bar);
        page.setFrameOrigin(NSPoint::new(0.0, -covered.max(0.0)));
    }
}

fn top(window: &NSWindow) -> f64 {
    let frame = window.frame();
    frame.origin.y + frame.size.height
}
