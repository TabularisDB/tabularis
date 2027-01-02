import {useContext} from 'react';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import {PlatformCapabilitiesContext} from '@/contexts/PlatformCapabilitiesContext';
import {TITLE_BAR_ITEMS, type TitleBarItem} from '@/contexts/SettingsContext';
import {useSettings} from './useSettings';

const DRAG_REGION = {'data-tauri-drag-region': true} as const;

/**
 * The macOS title bar merged into the app: the window buttons float over the
 * page, so the page leaves room for them and offers places to drag the window.
 * Keep `supported` in sync with `shows_main_layout` in `window_decorations.rs`.
 */
export function useOverlayTitleBar() {
    const platform = useContext(PlatformCapabilitiesContext);
    const isMac = useContext(KeybindingsContext)?.isMac;
    const {settings} = useSettings();

    const windowLabel =
        isMac && platform?.negotiation.environment === 'tauri' ? platform.currentWindowLabel() : '';
    const supported = windowLabel === 'main' || windowLabel.startsWith('connection-window-');
    const enabled =
        supported &&
        settings.overlayTitleBar === true &&
        settings.windowDecorations !== 'alwaysHide';

    return {
        supported,
        enabled,
        items: (settings.titleBarItems ?? TITLE_BAR_ITEMS) as readonly TitleBarItem[],
        /** Spread on an element whose empty area drags the window. */
        dragRegion: enabled ? DRAG_REGION : undefined,
    };
}
