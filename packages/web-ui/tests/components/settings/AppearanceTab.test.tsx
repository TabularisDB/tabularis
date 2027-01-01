import {describe, it, expect, vi, beforeEach} from 'vitest';
import {render, screen, fireEvent} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import React from 'react';
import userEvent from '@testing-library/user-event';
import type {Settings} from '@/contexts/SettingsContext';

const updateSettings = vi.fn(async () => undefined);
const setTheme = vi.fn(async () => undefined);
let loading = false;
const updateAppSettings = vi.fn(async () => undefined);
let appearanceSettings: Partial<Settings> = {};
// A saved setting re-renders its readers, as the real settings context does.
const settingsListeners = new Set<() => void>();
const updateSetting = vi.fn((key: keyof Settings, value: unknown) => {
    appearanceSettings = {...appearanceSettings, [key]: value};
    settingsListeners.forEach((listener) => listener());
});
const subscribeSettings = (listener: () => void) => {
    settingsListeners.add(listener);
    return () => settingsListeners.delete(listener);
};

const lightTheme = {
    id: 'tabularis-light',
    name: 'Tabularis Light',
    monacoTheme: {base: 'vs'},
    colors: {
        accent: {primary: '#007acc', secondary: '#0098ff'},
        bg: {base: '#ffffff'},
        surface: {primary: '#f5f5f5'},
    },
};
const darkTheme = {
    id: 'tabularis-dark',
    name: 'Tabularis Dark',
    monacoTheme: {base: 'vs-dark'},
    colors: {
        accent: {primary: '#007acc', secondary: '#0098ff'},
        bg: {base: '#1a1a1a'},
        surface: {primary: '#2a2a2a'},
    },
};

let themeSettings = {
    activeThemeId: 'tabularis-dark',
    followSystemTheme: false,
    lightThemeId: 'tabularis-light',
    darkThemeId: 'tabularis-dark',
    customThemes: [],
};

// The unified theme toolbar uses the same icons as its management menus.
vi.mock('@/hooks/useTabularisClient', () => import('../../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../../support/tauriBackedHooks'));
vi.mock('lucide-react', async () => await vi.importActual('lucide-react'));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => {
        const saved = React.useSyncExternalStore(subscribeSettings, () => appearanceSettings);
        return {
            settings: {fontFamily: 'System', fontSize: 14, ...saved},
            updateSetting,
            updateSettings: updateAppSettings,
        };
    },
}));

vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({
        currentTheme: darkTheme,
        allThemes: [lightTheme, darkTheme],
        setTheme,
        settings: themeSettings,
        isLoading: loading,
        catalog: {themes: [], issues: []},
        updateSettings,
    }),
}));

vi.mock('@/components/settings/ResultColorsSection', () => ({
    ResultColorsSection: () => null,
}));

import {AppearanceTab} from '@/components/settings/AppearanceTab';
import {exportSqlFormatStyleJson, SQL_FORMAT_PRESETS} from '@/utils/sqlFormatStyles';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';

describe('AppearanceTab theme mode', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
        themeSettings = {...themeSettings, followSystemTheme: false};
        loading = false;
        appearanceSettings = {};
    });

    it.each(['none', 'selection', 'all'] as const)(
        'saves whitespace mode %s independently of Unicode highlighting',
        async (mode) => {
            const user = userEvent.setup();
            render(
                <MemoryRouter>
                    <AppearanceTab />
                </MemoryRouter>,
            );
            await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));
            expect(
                screen.getByRole('button', {name: 'settings.appearance_whitespaceSelection'}),
            ).toHaveAttribute('aria-pressed', 'true');
            const labels = {none: 'None', selection: 'Selection', all: 'All'};
            await user.click(
                screen.getByRole('button', {name: `settings.appearance_whitespace${labels[mode]}`}),
            );
            expect(updateSetting).toHaveBeenCalledExactlyOnceWith('editorRenderWhitespace', mode);
        },
    );

    it('disables theme choices while preferences are hydrating', () => {
        loading = true;
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        expect(screen.getByText('Tabularis Light').closest('button')).toBeDisabled();
    });

    it('surfaces preference save failures instead of an unhandled promise', async () => {
        updateSettings.mockRejectedValueOnce(new Error('settings unavailable'));
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        fireEvent.click(screen.getByText('settings.themeModeSystem'));
        expect(await screen.findByRole('alert')).toHaveTextContent('settings unavailable');
    });

    it('shows a single theme picker in static mode', () => {
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        expect(screen.getByText('Tabularis Dark')).toBeTruthy();
        expect(screen.getByText('Tabularis Light')).toBeTruthy();
        expect(screen.queryByText('settings.lightTheme')).toBeNull();
    });

    it('keeps theme management out of the independent SQL editor picker', () => {
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        fireEvent.click(screen.getByText('settings.appearance_sqlEditor'));
        expect(
            screen.getByRole('button', {name: 'settings.appearance_sameAsApp'}),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole('region', {name: 'settings.themeSelection'}),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole('button', {name: 'themePackages.import', exact: true}),
        ).not.toBeInTheDocument();
    });

    it('toggles follow-system via the mode button group', () => {
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        fireEvent.click(screen.getByText('settings.themeModeSystem'));
        expect(updateSettings).toHaveBeenCalledWith({followSystemTheme: true});
    });

    it.each([
        [undefined, 'horizontal'],
        ['horizontal', 'horizontal'],
        ['vertical', 'vertical'],
    ] as const)('shows the %s tab layout as %s and lets you change it', async (stored, shown) => {
        appearanceSettings = {tabLayout: stored};
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        const other = shown === 'vertical' ? 'horizontal' : 'vertical';
        expect(screen.getByRole('button', {name: `settings.tabLayout.${shown}`})).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        await user.click(screen.getByRole('button', {name: `settings.tabLayout.${other}`}));
        expect(updateSetting).toHaveBeenCalledWith('tabLayout', other);
    });

    it.each([
        [undefined, 'Top', 'Bottom', 'bottom'],
        ['bottom', 'Bottom', 'Top', 'top'],
    ] as const)(
        'shows the %s result toolbar position as %s and lets you change it',
        async (stored, shown, other, value) => {
            appearanceSettings = {resultToolbarPosition: stored};
            const user = userEvent.setup();
            render(
                <MemoryRouter>
                    <AppearanceTab />
                </MemoryRouter>,
            );
            const name = (position: string) => ({
                name: `settings.dataGrid.toolbarPosition${position}`,
            });
            expect(screen.getByRole('button', name(shown))).toHaveAttribute('aria-pressed', 'true');
            await user.click(screen.getByRole('button', name(other)));
            expect(updateSetting).toHaveBeenCalledWith('resultToolbarPosition', value);
        },
    );

    it.each([
        [undefined, 'Comfortable'],
        ['comfortable', 'Comfortable'],
        ['compact', 'Compact'],
        ['spacious', 'Comfortable'],
    ] as const)(
        'shows the %s row density as %s and lets you change it (#339)',
        async (stored, shown) => {
            appearanceSettings = {
                resultGridDensity: stored as Settings['resultGridDensity'],
            };
            const user = userEvent.setup();
            render(
                <MemoryRouter>
                    <AppearanceTab />
                </MemoryRouter>,
            );
            const other = shown === 'Compact' ? 'Comfortable' : 'Compact';
            expect(
                screen.getByRole('button', {name: `settings.dataGrid.rowDensity${shown}`}),
            ).toHaveAttribute('aria-pressed', 'true');
            expect(
                screen.getByRole('button', {name: `settings.dataGrid.rowDensity${other}`}),
            ).toHaveAttribute('aria-pressed', 'false');
            await user.click(
                screen.getByRole('button', {name: `settings.dataGrid.rowDensity${other}`}),
            );
            expect(updateSetting).toHaveBeenCalledWith('resultGridDensity', other.toLowerCase());
        },
    );

    it.each([undefined, true, false])(
        'exposes a keyboard-accessible connection color bar toggle for value %s',
        async (connectionColorBar) => {
            appearanceSettings = {connectionColorBar};
            const user = userEvent.setup();
            render(
                <MemoryRouter>
                    <AppearanceTab />
                </MemoryRouter>,
            );
            const toggle = screen.getByRole('checkbox', {
                name: 'settings.connectionColor.bottomBar',
            });
            expect(toggle).toHaveProperty('checked', connectionColorBar ?? false);
            toggle.focus();
            await user.keyboard(' ');
            expect(updateSetting).toHaveBeenCalledWith(
                'connectionColorBar',
                !(connectionColorBar ?? false),
            );
        },
    );

    it.each([undefined, true, false])(
        'exposes a keyboard-accessible clicked-cell scroll toggle for value %s',
        async (scrollToClickedCell) => {
            appearanceSettings = {scrollToClickedCell};
            const user = userEvent.setup();
            render(
                <MemoryRouter>
                    <AppearanceTab />
                </MemoryRouter>,
            );
            const toggle = screen.getByRole('checkbox', {
                name: 'settings.dataGrid.scrollToClickedCell',
            });
            // Defaults to on: the grid reveals a clicked cell that is partly hidden.
            expect(toggle).toHaveProperty('checked', scrollToClickedCell ?? true);
            toggle.focus();
            await user.keyboard(' ');
            expect(updateSetting).toHaveBeenCalledWith(
                'scrollToClickedCell',
                !(scrollToClickedCell ?? true),
            );
        },
    );

    it.each([undefined, true, false])(
        'exposes a keyboard-accessible minimap toggle for value %s',
        async (editorMinimap) => {
            appearanceSettings = {editorMinimap};
            const user = userEvent.setup();
            render(
                <MemoryRouter>
                    <AppearanceTab />
                </MemoryRouter>,
            );
            await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));
            const toggle = screen.getByRole('checkbox', {
                name: 'settings.appearance_editorMinimap',
            });
            expect(toggle).toHaveProperty('checked', editorMinimap ?? false);
            expect(toggle).toHaveAccessibleDescription('settings.appearance_editorMinimapDesc');
            toggle.focus();
            await user.keyboard(' ');
            expect(toggle).toHaveFocus();
            expect(updateSetting).toHaveBeenCalledWith('editorMinimap', !editorMinimap);
        },
    );

    it('hides the smell rules until SQL smells are on', async () => {
        appearanceSettings = {sqlSmellsEnabled: false};
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));
        const ruleName = {name: 'settings.smells_rule_selectStar'};
        expect(screen.queryByRole('checkbox', ruleName)).toBeNull();
        await user.click(screen.getByRole('checkbox', {name: 'settings.smells_enabled'}));
        expect(updateSetting).toHaveBeenCalledWith('sqlSmellsEnabled', true);
        expect(screen.getByRole('checkbox', ruleName)).toHaveProperty('checked', true);
    });

    it('turns single smell rules on and off', async () => {
        // A config saved before the setting existed comes back as null.
        appearanceSettings = {sqlSmellsEnabled: true, sqlSmellsDisabledRules: null};
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));
        const semicolon = screen.getByRole('checkbox', {
            name: 'settings.smells_rule_missingSemicolon',
        });
        expect(semicolon).toHaveProperty('checked', false);
        await user.click(semicolon);
        expect(updateSetting).toHaveBeenLastCalledWith('sqlSmellsDisabledRules', []);
        expect(semicolon).toHaveProperty('checked', true);
        await user.click(screen.getByRole('checkbox', {name: 'settings.smells_rule_selectStar'}));
        expect(updateSetting).toHaveBeenLastCalledWith('sqlSmellsDisabledRules', ['selectStar']);
        expect(semicolon).toHaveProperty('checked', true);
    });

    it('shows filtered light/dark pickers in follow-system mode', () => {
        themeSettings = {...themeSettings, followSystemTheme: true};
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        // Light picker: only light themes
        const lightSection = screen.getByText('settings.lightTheme').parentElement!;
        expect(lightSection.textContent).toContain('Tabularis Light');
        expect(lightSection.textContent).not.toContain('Tabularis Dark');
        // Dark picker: only dark themes
        const darkSection = screen.getByText('settings.darkTheme').parentElement!;
        expect(darkSection.textContent).toContain('Tabularis Dark');
        expect(darkSection.textContent).not.toContain('Tabularis Light');
    });

    it('updates lightThemeId when a light theme is picked', () => {
        themeSettings = {...themeSettings, followSystemTheme: true};
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        const lightSection = screen.getByText('settings.lightTheme').parentElement!;
        fireEvent.click(
            Array.from(lightSection.querySelectorAll('button')).find((b) =>
                b.textContent?.includes('Tabularis Light'),
            )!,
        );
        expect(updateSettings).toHaveBeenCalledWith({
            lightThemeId: 'tabularis-light',
        });
    });

    it('renders SQL format style preset Select, live preview, and off-by-default post-actions', async () => {
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));

        expect(screen.getByTestId('sql-format-preview')).toBeInTheDocument();
        expect(
            screen.getByRole('checkbox', {name: 'settings.formatter_insertSemicolons'}),
        ).not.toBeChecked();
        expect(
            screen.getByRole('checkbox', {name: 'settings.formatter_qualifyIdentifiers'}),
        ).not.toBeChecked();
        expect(
            screen.getByRole('checkbox', {name: 'settings.formatter_expandStar'}),
        ).not.toBeChecked();

        const presetTrigger = screen.getByRole('button', {name: 'settings.formatter_preset'});
        await user.click(presetTrigger);
        await user.click(screen.getByRole('option', {name: 'settings.formatter_presetCompact'}));

        expect(updateAppSettings).toHaveBeenCalledExactlyOnceWith({
            formatterPreset: 'compact',
            formatterKeywordCase: 'lower',
            formatterFunctionCase: 'lower',
            formatterIndentStyle: 'standard',
            formatterTabWidth: 2,
            formatterUseTabs: false,
            formatterLinesBetweenQueries: 0,
            formatterDenseOperators: true,
        });
        expect(updateSetting).not.toHaveBeenCalled();
    });

    it('reports persistence failures when selecting a SQL format preset', async () => {
        updateAppSettings.mockRejectedValueOnce(new Error('disk full'));
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));
        await user.click(screen.getByRole('button', {name: 'settings.formatter_preset'}));
        await user.click(screen.getByRole('option', {name: 'settings.formatter_presetCompact'}));

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'settings.formatter_styleImportError',
        );
    });

    it('persists post-format semicolons in AppSettings and reflects it in the live preview', async () => {
        const user = userEvent.setup();
        const {rerender} = render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));

        expect(screen.getByTestId('sql-format-preview').textContent?.trimEnd().endsWith(';')).toBe(
            false,
        );
        const toggle = screen.getByRole('checkbox', {name: 'settings.formatter_insertSemicolons'});
        await user.click(toggle);
        expect(updateSetting).toHaveBeenCalledWith('formatterInsertSemicolons', true);

        appearanceSettings = {formatterInsertSemicolons: true};
        rerender(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        expect(screen.getByTestId('sql-format-preview').textContent?.trimEnd().endsWith(';')).toBe(
            true,
        );
    });

    it('exports SQL format style via the platform downloadFile capability', async () => {
        const platform = usePlatformCapabilities();
        const downloadSpy = vi.spyOn(platform, 'downloadFile').mockResolvedValueOnce(true);
        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));
        await user.click(screen.getByRole('button', {name: 'settings.formatter_exportStyle'}));

        expect(downloadSpy).toHaveBeenCalledTimes(1);
        const req = downloadSpy.mock.calls[0][0];
        expect(req.fileName).toBe('tabularis-sql-format-style.json');
        expect(req.mimeType).toBe('application/json');
        const exported = JSON.parse(new TextDecoder().decode(req.contents));
        expect(exported.preset).toBe('tabularis-default');
        downloadSpy.mockRestore();
    });

    it('imports SQL format style via platform.chooseInputFile in a single updateSettings call', async () => {
        const platform = usePlatformCapabilities();
        const json = exportSqlFormatStyleJson({
            preset: 'compact',
            options: SQL_FORMAT_PRESETS.compact,
            postActions: {
                insertSemicolons: true,
                qualifyIdentifiers: false,
                expandStar: true,
            },
        });
        const chooseSpy = vi
            .spyOn(platform, 'chooseInputFile')
            .mockResolvedValueOnce({name: 'style.json', reference: 'ref-1'});
        const readSpy = vi
            .spyOn(platform, 'readInputFile')
            .mockResolvedValueOnce(new TextEncoder().encode(json));

        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));
        await user.click(screen.getByRole('button', {name: 'settings.formatter_importStyle'}));

        expect(await screen.findByRole('status')).toHaveTextContent(
            'settings.formatter_styleImported',
        );
        expect(updateAppSettings).toHaveBeenCalledExactlyOnceWith({
            formatterPreset: 'compact',
            formatterKeywordCase: 'lower',
            formatterFunctionCase: 'lower',
            formatterIndentStyle: 'standard',
            formatterTabWidth: 2,
            formatterUseTabs: false,
            formatterLinesBetweenQueries: 0,
            formatterDenseOperators: true,
            formatterInsertSemicolons: true,
            formatterQualifyIdentifiers: false,
            formatterExpandStar: true,
        });
        expect(updateSetting).not.toHaveBeenCalled();
        chooseSpy.mockRestore();
        readSpy.mockRestore();
    });

    it('reports persistence errors when importing SQL format style fails', async () => {
        const platform = usePlatformCapabilities();
        const json = exportSqlFormatStyleJson({
            preset: 'compact',
            options: SQL_FORMAT_PRESETS.compact,
            postActions: {
                insertSemicolons: true,
                qualifyIdentifiers: false,
                expandStar: true,
            },
        });
        const chooseSpy = vi
            .spyOn(platform, 'chooseInputFile')
            .mockResolvedValueOnce({name: 'style.json', reference: 'ref-1'});
        const readSpy = vi
            .spyOn(platform, 'readInputFile')
            .mockResolvedValueOnce(new TextEncoder().encode(json));
        updateAppSettings.mockRejectedValueOnce(new Error('disk full'));

        const user = userEvent.setup();
        render(
            <MemoryRouter>
                <AppearanceTab />
            </MemoryRouter>,
        );
        await user.click(screen.getByRole('button', {name: 'settings.appearance_sqlEditor'}));
        await user.click(screen.getByRole('button', {name: 'settings.formatter_importStyle'}));

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'settings.formatter_styleImportError',
        );
        expect(updateSetting).not.toHaveBeenCalled();
        chooseSpy.mockRestore();
        readSpy.mockRestore();
    });
});
