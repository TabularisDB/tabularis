import {describe, it, expect, vi, beforeEach} from 'vitest';
import {render, screen, fireEvent} from '@testing-library/react';
import {GeneralTab} from '@/components/settings/GeneralTab';
import type {Settings} from '@/contexts/SettingsContext';

const {updateSetting, updateSettings, settingsState} = vi.hoisted(() => ({
    updateSetting: vi.fn(),
    updateSettings: vi.fn().mockResolvedValue(undefined),
    settingsState: {} as Partial<Settings>,
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: settingsState, updateSetting, updateSettings}),
}));

const overlayTitleBar = vi.hoisted(() => ({
    supported: false,
    enabled: false,
    items: ['logo', 'connection'],
}));
vi.mock('@/hooks/useOverlayTitleBar', () => ({useOverlayTitleBar: () => overlayTitleBar}));

describe('GeneralTab', () => {
    beforeEach(() => {
        updateSetting.mockClear();
        updateSettings.mockClear();
        Object.assign(overlayTitleBar, {supported: false, enabled: false});
        delete settingsState.windowDecorations;
        delete settingsState.nullDisplay;
        delete settingsState.christmasMode;
    });

    it.each([undefined, true, false])(
        'uses the saved Christmas mode (%s) and toggles it',
        (mode) => {
            settingsState.christmasMode = mode;
            render(<GeneralTab />);
            const toggle = screen.getByRole('checkbox', {name: 'settings.christmasMode'});
            expect(toggle).toHaveProperty('checked', mode !== false);
            fireEvent.click(toggle);
            expect(updateSetting).toHaveBeenCalledExactlyOnceWith('christmasMode', mode === false);
        },
    );

    describe('window decorations', () => {
        const button = (name: string) =>
            screen.queryByRole('button', {name: `settings.windowDecorations${name}`});

        it('keeps the three modes where the title bar cannot be merged', () => {
            render(<GeneralTab />);
            expect(button('Merged')).toBeNull();
            fireEvent.click(button('AlwaysHide')!);
            expect(updateSetting).toHaveBeenCalledExactlyOnceWith(
                'windowDecorations',
                'alwaysHide',
            );
            expect(updateSettings).not.toHaveBeenCalled();
        });

        it('offers the merged title bar as a fourth choice where it works', () => {
            overlayTitleBar.supported = true;
            settingsState.windowDecorations = 'alwaysHide';
            render(<GeneralTab />);
            expect(button('AlwaysHide')).toHaveAttribute('aria-pressed', 'true');
            expect(button('Merged')).toHaveAttribute('aria-pressed', 'false');
            fireEvent.click(button('Merged')!);
            expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
                windowDecorations: 'automatic',
                overlayTitleBar: true,
            });
        });

        it('leaves the merged title bar when another mode is chosen', () => {
            Object.assign(overlayTitleBar, {supported: true, enabled: true});
            render(<GeneralTab />);
            expect(button('Merged')).toHaveAttribute('aria-pressed', 'true');
            expect(button('Automatic')).toHaveAttribute('aria-pressed', 'false');
            fireEvent.click(button('AlwaysShow')!);
            expect(updateSettings).toHaveBeenCalledExactlyOnceWith({
                windowDecorations: 'alwaysShow',
                overlayTitleBar: false,
            });
        });
    });

    it('chooses what the merged title bar shows, once it is merged', () => {
        const {unmount} = render(<GeneralTab />);
        expect(screen.queryByText('settings.titleBarItems')).toBeNull();
        unmount();

        Object.assign(overlayTitleBar, {supported: true, enabled: true});
        render(<GeneralTab />);
        const connection = screen.getByRole('button', {name: 'settings.titleBarItemsConnection'});
        const schema = screen.getByRole('button', {name: 'settings.titleBarItemsSchema'});
        expect(connection).toHaveAttribute('aria-pressed', 'true');
        expect(schema).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(connection);
        expect(updateSetting).toHaveBeenLastCalledWith('titleBarItems', ['logo']);
        fireEvent.click(schema);
        expect(updateSetting).toHaveBeenLastCalledWith('titleBarItems', [
            'logo',
            'connection',
            'schema',
        ]);
    });

    describe('NULL display (#1300)', () => {
        it('selects the default NULL label when nothing is saved', () => {
            render(<GeneralTab />);
            expect(screen.getByRole('button', {name: 'dataGrid.null'})).toHaveAttribute(
                'aria-pressed',
                'true',
            );
            expect(screen.getByRole('button', {name: '∅'})).toHaveAttribute(
                'aria-pressed',
                'false',
            );
        });

        it('saves the chosen NULL display', () => {
            render(<GeneralTab />);
            fireEvent.click(screen.getByRole('button', {name: '∅'}));
            expect(updateSetting).toHaveBeenCalledWith('nullDisplay', 'emptySet');

            fireEvent.click(screen.getByRole('button', {name: 'settings.nullDisplayEmpty'}));
            expect(updateSetting).toHaveBeenCalledWith('nullDisplay', 'empty');
        });

        it('shows the saved NULL display as selected', () => {
            settingsState.nullDisplay = 'parenthesized';
            render(<GeneralTab />);
            expect(screen.getByRole('button', {name: '(null)'})).toHaveAttribute(
                'aria-pressed',
                'true',
            );
        });
    });
});
