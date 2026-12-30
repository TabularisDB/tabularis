import {render, screen} from '@testing-library/react';
import type {ReactNode} from 'react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {describe, expect, it, vi} from 'vitest';

import {MainLayout} from '@/components/layout/MainLayout';

vi.mock('@/contexts/PluginRegistryProvider', () => ({
    PluginRegistryProvider: ({children}: {children: ReactNode}) => <>{children}</>,
}));

vi.mock('@/components/plugins/PluginUpdateToast', () => ({
    PluginUpdateToast: () => null,
}));

vi.mock('@/components/layout/Sidebar', () => ({
    Sidebar: () => <aside>Sidebar</aside>,
}));

vi.mock('@/components/layout/RightSidebar', () => ({
    RightSidebar: () => <aside>Right sidebar</aside>,
}));

vi.mock('@/components/layout/SplitPaneLayout', () => ({
    SplitPaneLayout: () => <div>Split pane</div>,
}));

vi.mock('@/components/layout/ProductionBanner', () => ({
    ProductionBanner: () => <div data-testid="production-banner" />,
}));

vi.mock('@/components/layout/ConnectionColorBar', () => ({
    ConnectionColorBar: () => <div data-testid="connection-color-bar" />,
}));

vi.mock('@/components/layout/ReadOnlyBanner', () => ({
    ReadOnlyBanner: () => <div data-testid="read-only-banner" />,
}));

vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: ({scopeId}: {scopeId: string}) => (
        <div data-testid={`command-scope-${scopeId}`} />
    ),
}));

vi.mock('@/contexts/CommandPaletteProvider', () => ({
    CommandPaletteProvider: ({children}: {children: ReactNode}) => <>{children}</>,
}));

vi.mock('@/components/modals/CommandPaletteModal', () => ({
    CommandPaletteModal: () => <div data-testid="palette-host" />,
}));

vi.mock('@/components/modals/DataFileGate', () => ({
    DataFileGate: () => <div data-testid="data-file-gate" />,
}));

vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => ({
        splitView: null,
        isSplitVisible: false,
    }),
}));

vi.mock('@/hooks/useEditorRequests', () => ({
    useEditorRequests: vi.fn(),
}));

vi.mock('@/hooks/useGlobalShortcuts', () => ({
    useGlobalShortcuts: vi.fn(),
}));

vi.mock('@/hooks/useAppMenu', () => ({
    useAppMenu: vi.fn(),
}));

vi.mock('@/hooks/useAutoConnectFromUrl', () => ({
    useAutoConnectFromUrl: vi.fn(),
}));

vi.mock('@/hooks/useConnectionWindowLifecycle', () => ({
    useConnectionWindowLifecycle: vi.fn(),
}));

const overlayTitleBar = vi.hoisted(
    (): {enabled: boolean; items: string[]; dragRegion?: object} => ({
        enabled: false,
        items: ['logo', 'connection', 'database'],
    }),
);
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeCapabilities: {file_based: true},
        activeConnectionName: 'Local',
        activeDatabaseName: '/data/shop.db',
    }),
}));
vi.mock('@/hooks/useOverlayTitleBar', () => ({useOverlayTitleBar: () => overlayTitleBar}));

describe('MainLayout', () => {
    it('should add a title strip to drag the window by, except above the editor tabs', () => {
        const strip = (path: string) => {
            const {container, unmount} = render(
                <MemoryRouter initialEntries={[path]}>
                    <Routes>
                        <Route element={<MainLayout />}>
                            <Route path="*" element={<div>Page</div>} />
                        </Route>
                    </Routes>
                </MemoryRouter>,
            );
            const found = container.querySelector('main [data-tauri-drag-region]');
            unmount();
            return found?.textContent ?? null;
        };
        expect(strip('/settings')).toBeNull();

        Object.assign(overlayTitleBar, {
            enabled: true,
            dragRegion: {'data-tauri-drag-region': true},
        });
        expect(strip('/settings')).toBe('tabularisLocal › shop.db');
        expect(strip('/editor')).toBeNull();
        Object.assign(overlayTitleBar, {enabled: false, dragRegion: undefined});
    });

    it('should keep the shared palette host mounted while its input is closed', () => {
        render(
            <MemoryRouter>
                <Routes>
                    <Route element={<MainLayout />}>
                        <Route index element={<div>Content</div>} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        expect(screen.getByTestId('palette-host')).toBeInTheDocument();
    });

    it('should mount the data file gate once, over every page', () => {
        render(
            <MemoryRouter initialEntries={['/settings']}>
                <Routes>
                    <Route element={<MainLayout />}>
                        <Route path="settings" element={<div>Settings</div>} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        expect(screen.getAllByTestId('data-file-gate')).toHaveLength(1);
    });

    it('should size the shell to the visible viewport and pad it for safe areas', () => {
        render(
            <MemoryRouter>
                <Routes>
                    <Route element={<MainLayout />}>
                        <Route index element={<div>Content</div>} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        // The shell wraps the main row and ConnectionColorBar, so <main>'s
        // parent is the inner row, not the shell.
        const shell = screen.getByRole('main').closest('.h-dvh');
        expect(shell).toHaveClass('h-dvh', 'safe-area-padding', 'flex-col');
        expect(shell).not.toHaveClass('h-screen');
    });

    it('should show the production banner only on the connection editor route', () => {
        const {unmount} = render(
            <MemoryRouter initialEntries={['/connections/prod-id/editor']}>
                <Routes>
                    <Route element={<MainLayout />}>
                        <Route
                            path="connections/:connectionId/editor"
                            element={<div>Editor</div>}
                        />
                        <Route path="settings" element={<div>Settings</div>} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        expect(screen.getByTestId('production-banner')).toBeInTheDocument();

        unmount();

        render(
            <MemoryRouter initialEntries={['/settings']}>
                <Routes>
                    <Route element={<MainLayout />}>
                        <Route
                            path="connections/:connectionId/editor"
                            element={<div>Editor</div>}
                        />
                        <Route path="settings" element={<div>Settings</div>} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        expect(screen.queryByTestId('production-banner')).not.toBeInTheDocument();
    });

    it('should delegate the root command scope to the editor route', () => {
        const {unmount} = render(
            <MemoryRouter initialEntries={['/editor']}>
                <Routes>
                    <Route element={<MainLayout />}>
                        <Route path="editor" element={<div>Editor</div>} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        expect(screen.queryByTestId('command-scope-root')).not.toBeInTheDocument();

        unmount();

        render(
            <MemoryRouter initialEntries={['/settings']}>
                <Routes>
                    <Route element={<MainLayout />}>
                        <Route path="settings" element={<div>Settings</div>} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        expect(screen.getByTestId('command-scope-root')).toBeInTheDocument();
    });

    it('should provide root commands while the editor route is loading', () => {
        const pending = new Promise<never>(() => {});
        const SuspendedEditor = () => {
            throw pending;
        };

        render(
            <MemoryRouter initialEntries={['/editor']}>
                <Routes>
                    <Route element={<MainLayout />}>
                        <Route path="editor" element={<SuspendedEditor />} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        expect(screen.getByTestId('command-scope-root')).toBeInTheDocument();
    });
});
