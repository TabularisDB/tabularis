import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {MemoryRouter, useLocation} from 'react-router-dom';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {ShortcutsOverlayGate} from '@/components/modals/ShortcutsOverlayModal';
import shortcutDefs from '@/config/shortcuts.json';
import {createBuiltInCommandItems} from '@/utils/builtInCommands';
import {mergeShortcuts, type ShortcutDef, type UserOverrides} from '@/utils/keybindings';

let isMacMock = true;
let overridesMock: UserOverrides = {};

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

vi.mock('lucide-react', () => {
    const Icon = () => null;
    return {Keyboard: Icon, Lock: Icon, Search: Icon, Settings: Icon, X: Icon};
});

vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({
        shortcuts: mergeShortcuts(shortcutDefs as ShortcutDef[], overridesMock, isMacMock),
        overrides: overridesMock,
        isMac: isMacMock,
    }),
}));

const DIALOG_NAME = 'settings.shortcuts.title';

function LocationProbe() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname + location.search}</output>;
}

function renderGate(children?: React.ReactNode) {
    return render(
        <MemoryRouter initialEntries={['/editor']}>
            {children}
            <ShortcutsOverlayGate />
            <LocationProbe />
        </MemoryRouter>,
    );
}

function pressQuestionMark(target: Element = document.body, init: KeyboardEventInit = {}) {
    fireEvent.keyDown(target, {key: '?', code: 'Slash', shiftKey: true, ...init});
}

function getDialog(): HTMLElement {
    return screen.getByRole('dialog', {name: DIALOG_NAME});
}

function rowOf(label: string): HTMLElement {
    const row = within(getDialog()).getByText(label).parentElement?.parentElement;
    if (!row) throw new Error(`Missing shortcut row: ${label}`);
    return row;
}

function search(query: string) {
    fireEvent.change(
        within(getDialog()).getByRole('searchbox', {
            name: 'settings.shortcuts.searchPlaceholder',
        }),
        {target: {value: query}},
    );
}

describe('ShortcutsOverlayGate', () => {
    beforeEach(() => {
        isMacMock = true;
        overridesMock = {};
    });

    describe('opening with ?', () => {
        it('opens outside editable fields and focuses the search field', () => {
            renderGate(<button type="button">Run</button>);
            const button = screen.getByRole('button', {name: 'Run'});
            button.focus();

            pressQuestionMark(button);

            const dialog = getDialog();
            expect(dialog).toHaveAttribute('aria-modal', 'true');
            expect(
                within(dialog).getByRole('searchbox', {
                    name: 'settings.shortcuts.searchPlaceholder',
                }),
            ).toHaveFocus();
        });

        it.each([
            ['an input', <input key="t" aria-label="target" />],
            ['a textarea', <textarea key="t" aria-label="target" />],
            [
                'a contenteditable element',
                <div key="t" aria-label="target" role="textbox" tabIndex={0} contentEditable />,
            ],
            [
                'the SQL editor',
                <div key="t" className="monaco-editor">
                    <div aria-label="target" role="textbox" tabIndex={0} />
                </div>,
            ],
            [
                'a grid cell editor',
                <div key="t" role="grid">
                    <div role="row">
                        <div role="gridcell">
                            <input aria-label="target" />
                        </div>
                    </div>
                </div>,
            ],
        ])('does not open while typing in %s', (_name, field) => {
            renderGate(field);
            const target = screen.getByLabelText('target');
            target.focus();

            pressQuestionMark(target);

            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });

        it('does not open for ? with a primary modifier', () => {
            renderGate();

            pressQuestionMark(document.body, {metaKey: true});
            pressQuestionMark(document.body, {ctrlKey: true});

            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });
    });

    describe('entries', () => {
        it('shows the macOS combinations with user overrides applied', () => {
            overridesMock = {
                toggle_sidebar: {
                    mac: {metaKey: true, shiftKey: true, key: 'j'},
                    win: {ctrlKey: true, shiftKey: true, key: 'j'},
                },
            };
            renderGate();
            pressQuestionMark();

            expect(
                within(rowOf('settings.shortcuts.toggleSidebar')).getByText('⌘+Shift+J'),
            ).toBeInTheDocument();
            expect(within(rowOf('settings.shortcuts.newTab')).getByText('⌘+T')).toBeInTheDocument();
            expect(
                within(rowOf('settings.shortcuts.showShortcuts')).getByText('?'),
            ).toBeInTheDocument();
            expect(
                within(rowOf('settings.shortcuts.toggleSidebar')).getByText(
                    'settings.shortcuts.customized',
                ),
            ).toBeInTheDocument();
            expect(
                within(rowOf('settings.shortcuts.newTab')).queryByText(
                    'settings.shortcuts.customized',
                ),
            ).not.toBeInTheDocument();
        });

        it('shows the Windows and Linux combinations on other platforms', () => {
            isMacMock = false;
            overridesMock = {
                toggle_sidebar: {
                    mac: {metaKey: true, shiftKey: true, key: 'j'},
                    win: {ctrlKey: true, altKey: true, key: 'j'},
                },
            };
            renderGate();
            pressQuestionMark();

            expect(
                within(rowOf('settings.shortcuts.toggleSidebar')).getByText('Ctrl+Alt+J'),
            ).toBeInTheDocument();
            expect(
                within(rowOf('settings.shortcuts.newTab')).getByText('Ctrl+T'),
            ).toBeInTheDocument();
        });

        it('groups the entries by category', () => {
            renderGate();
            pressQuestionMark();
            const dialog = getDialog();

            for (const category of ['editor', 'navigation', 'data_grid', 'notebook']) {
                expect(
                    within(dialog).getByText(`settings.shortcuts.categories.${category}`),
                ).toBeInTheDocument();
            }
        });
    });

    describe('search', () => {
        it('filters by action name', () => {
            renderGate();
            pressQuestionMark();

            search('toggleRightSidebar');

            const dialog = getDialog();
            expect(
                within(dialog).getByText('settings.shortcuts.toggleRightSidebar'),
            ).toBeInTheDocument();
            expect(
                within(dialog).queryByText('settings.shortcuts.toggleSidebar'),
            ).not.toBeInTheDocument();
            expect(
                within(dialog).queryByText('settings.shortcuts.categories.editor'),
            ).not.toBeInTheDocument();
        });

        it('filters by the effective key combination', () => {
            overridesMock = {
                toggle_sidebar: {
                    mac: {metaKey: true, shiftKey: true, key: 'j'},
                    win: {ctrlKey: true, shiftKey: true, key: 'j'},
                },
            };
            renderGate();
            pressQuestionMark();

            search('cmd+shift+j');
            const dialog = getDialog();
            expect(
                within(dialog).getByText('settings.shortcuts.toggleSidebar'),
            ).toBeInTheDocument();
            expect(within(dialog).queryByText('settings.shortcuts.newTab')).not.toBeInTheDocument();

            search('cmd+b');
            expect(
                within(dialog).queryByText('settings.shortcuts.toggleSidebar'),
            ).not.toBeInTheDocument();
        });

        it('shows an empty state when nothing matches', () => {
            renderGate();
            pressQuestionMark();

            search('no such action');

            expect(within(getDialog()).getByRole('status')).toHaveTextContent(
                'settings.shortcuts.noMatches',
            );
        });

        it('starts empty again when reopened', () => {
            renderGate();
            pressQuestionMark();
            search('no such action');
            fireEvent.keyDown(document.activeElement ?? document.body, {key: 'Escape'});

            pressQuestionMark();

            expect(
                within(getDialog()).getByRole('searchbox', {
                    name: 'settings.shortcuts.searchPlaceholder',
                }),
            ).toHaveValue('');
        });
    });

    describe('modal behavior', () => {
        it('closes on Escape and returns focus to the previous element', () => {
            renderGate(<button type="button">Run</button>);
            const button = screen.getByRole('button', {name: 'Run'});
            button.focus();
            pressQuestionMark(button);
            expect(button).not.toHaveFocus();

            fireEvent.keyDown(document.activeElement ?? document.body, {key: 'Escape'});

            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(button).toHaveFocus();
        });

        it('closes from the close button and returns focus', () => {
            renderGate(<button type="button">Run</button>);
            const button = screen.getByRole('button', {name: 'Run'});
            button.focus();
            pressQuestionMark(button);

            fireEvent.click(within(getDialog()).getByRole('button', {name: 'common.close'}));

            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(button).toHaveFocus();
        });

        it('keeps Tab focus inside the dialog', () => {
            renderGate(<button type="button">Run</button>);
            pressQuestionMark();
            const dialog = getDialog();
            const close = within(dialog).getByRole('button', {name: 'common.close'});
            const settings = within(dialog).getByRole('link', {
                name: 'settings.shortcuts.editInSettings',
            });

            settings.focus();
            fireEvent.keyDown(settings, {key: 'Tab'});
            expect(close).toHaveFocus();

            fireEvent.keyDown(close, {key: 'Tab', shiftKey: true});
            expect(settings).toHaveFocus();
        });

        it('does not reopen or stack on ? typed inside it', () => {
            renderGate();
            pressQuestionMark();
            const close = within(getDialog()).getByRole('button', {name: 'common.close'});
            close.focus();

            pressQuestionMark(close);

            expect(screen.getAllByRole('dialog')).toHaveLength(1);
        });

        it('links to Settings → Shortcuts for editing', () => {
            renderGate();
            pressQuestionMark();

            const link = within(getDialog()).getByRole('link', {
                name: 'settings.shortcuts.editInSettings',
            });
            expect(link).toHaveAttribute('href', '/settings?tab=shortcuts');

            fireEvent.click(link);

            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(screen.getByTestId('location')).toHaveTextContent('/settings?tab=shortcuts');
        });
    });

    describe('command palette entry', () => {
        const openFromPalette = () => {
            const items = createBuiltInCommandItems(
                {
                    connectionId: null,
                    driver: null,
                    table: null,
                    runtime: {navigate: vi.fn(), openEditor: vi.fn()},
                },
                {
                    openSettings: 'Open settings',
                    openConnections: 'Open connections',
                    openDataFile: 'Open data file',
                    showShortcuts: 'Show keyboard shortcuts',
                    newConsole: 'New console',
                    openTableInConsole: 'Open table in console',
                    inspectTable: 'Inspect',
                    generateSql: 'Generate SQL',
                    countRows: 'Count rows',
                    navigationCategory: 'Navigation',
                    connectionCategory: 'Connection',
                    editorCategory: 'Editor',
                    tableCategory: 'Table',
                    resultCategory: 'Results',
                    toggleWordWrapEnable: 'Enable word wrap',
                    toggleWordWrapDisable: 'Disable word wrap',
                    copySelectedCells: () => 'Copy cells',
                    copySelectedRows: () => 'Copy rows',
                    copySelectedColumns: () => 'Copy columns',
                    copyColumnValuesAsSqlIn: 'Copy IN',
                    copyAllRows: () => 'Copy all rows',
                },
                {inspect: vi.fn(), generateSql: vi.fn()},
                () => undefined,
            );
            const command = items.find((item) => item.id === 'app.show-shortcuts');
            if (!command) throw new Error('Missing show shortcuts command');
            return command.primaryAction.execute();
        };

        it('opens the same overlay', async () => {
            renderGate();

            await act(async () => {
                await openFromPalette();
            });

            expect(getDialog()).toBeInTheDocument();
            expect(within(getDialog()).getByText('settings.shortcuts.toggleSidebar')).toBeVisible();
        });

        // Mirrors CommandPaletteProvider.closePalette: on the next frame it
        // focuses the element it opened from, unless a dialog took focus.
        const closePalette = (palette: HTMLElement, returnTo: HTMLElement) => {
            window.requestAnimationFrame(() => {
                const current = document.activeElement;
                if (current === document.body || current?.closest('[data-spotlight-palette]')) {
                    returnTo.focus();
                }
            });
            return () => palette.remove();
        };

        it.each([
            ['before', true],
            ['after', false],
        ])(
            'returns focus to where it was before the palette opened (palette removed %s the overlay renders)',
            async (_when, removeFirst) => {
                renderGate(<button type="button">Run</button>);
                const button = screen.getByRole('button', {name: 'Run'});
                const palette = document.createElement('div');
                palette.setAttribute('data-spotlight-palette', '');
                const paletteInput = document.createElement('input');
                palette.append(paletteInput);
                document.body.append(palette);
                button.focus();
                paletteInput.focus();

                let removePalette = () => {};
                await act(async () => {
                    await openFromPalette();
                    removePalette = closePalette(palette, button);
                    if (removeFirst) removePalette();
                });
                removePalette();

                const searchbox = within(getDialog()).getByRole('searchbox', {
                    name: 'settings.shortcuts.searchPlaceholder',
                });
                await waitFor(() => expect(searchbox).toHaveFocus());

                fireEvent.keyDown(searchbox, {key: 'Escape'});

                expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
                expect(button).toHaveFocus();
            },
        );
    });
});
