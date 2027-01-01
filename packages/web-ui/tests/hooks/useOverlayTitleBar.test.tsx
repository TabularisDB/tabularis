import type {ReactNode} from 'react';
import {renderHook} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {KeybindingsContext, type KeybindingsContextType} from '@/contexts/KeybindingsContext';
import {PlatformCapabilitiesContext} from '@/contexts/PlatformCapabilitiesContext';
import type {Settings} from '@/contexts/SettingsContext';
import {useOverlayTitleBar} from '@/hooks/useOverlayTitleBar';
import type {PlatformCapabilities} from '@/platform/capabilities';

const settings = vi.hoisted(() => ({}) as Partial<Settings>);
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings})}));

function run({isMac = true, environment = 'tauri', label = 'main'} = {}) {
    const platform = {
        negotiation: {environment},
        currentWindowLabel: () => label,
    } as unknown as PlatformCapabilities;
    const wrapper = ({children}: {children: ReactNode}) => (
        <PlatformCapabilitiesContext.Provider value={platform}>
            <KeybindingsContext.Provider value={{isMac} as KeybindingsContextType}>
                {children}
            </KeybindingsContext.Provider>
        </PlatformCapabilitiesContext.Provider>
    );
    return renderHook(() => useOverlayTitleBar(), {wrapper}).result.current;
}

describe('useOverlayTitleBar', () => {
    beforeEach(() => {
        delete settings.windowDecorations;
        delete settings.titleBarItems;
        settings.overlayTitleBar = true;
    });

    it.each(['main', 'connection-window-1'])('is on for the %s window on macOS', (label) => {
        expect(run({label})).toEqual({
            supported: true,
            enabled: true,
            items: ['logo', 'connection', 'database', 'schema', 'table'],
            dragRegion: {'data-tauri-drag-region': true},
        });
    });

    it.each([
        ['other systems', {isMac: false}],
        ['the browser', {environment: 'web'}],
        ['windows with their own page', {label: 'task-manager'}],
    ])('is not offered on %s', (_name, host) => {
        expect(run(host)).toMatchObject({supported: false, enabled: false});
    });

    it('is off by default and drags nothing', () => {
        delete settings.overlayTitleBar;
        expect(run()).toMatchObject({supported: true, enabled: false, dragRegion: undefined});
    });

    it('shows only the chosen items', () => {
        settings.titleBarItems = [];
        expect(run().items).toEqual([]);
    });

    it('is off without native decorations, which have no window buttons', () => {
        settings.windowDecorations = 'alwaysHide';
        expect(run()).toMatchObject({supported: true, enabled: false});
    });
});
