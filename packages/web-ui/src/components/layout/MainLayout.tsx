import {lazy, Suspense} from 'react';
import {Outlet, useLocation} from 'react-router-dom';
import {LoadingState} from '@/components/ui/LoadingState';

import {CommandPaletteProvider} from '@/contexts/CommandPaletteProvider';
import {PluginRegistryProvider} from '@/contexts/PluginRegistryProvider';
import {PluginUpdateToast} from '@/components/plugins/PluginUpdateToast';
import {useAppMenu} from '@/hooks/useAppMenu';
import {useAutoConnectFromUrl} from '@/hooks/useAutoConnectFromUrl';
import {useConnectionLayoutContext} from '@/hooks/useConnectionLayoutContext';
import {useConnectionWindowLifecycle} from '@/hooks/useConnectionWindowLifecycle';
import {useDatabase} from '@/hooks/useDatabase';
import {useEditorRequests} from '@/hooks/useEditorRequests';
import {useGlobalShortcuts} from '@/hooks/useGlobalShortcuts';
import {useOverlayTitleBar} from '@/hooks/useOverlayTitleBar';
import {isEditorRoute} from '@/routing';
import {resolveRenderedSplitLayout} from '@/utils/connectionLayout';
import {getSqlFileName} from '@/utils/sqlFile';
import {ROOT_COMMAND_SCOPE_ID} from '@/utils/commandScopeStore';
import {CommandPaletteModal} from '@/components/modals/CommandPaletteModal';
import {DataFileGate} from '@/components/modals/DataFileGate';
import {ShortcutsOverlayGate} from '@/components/modals/ShortcutsOverlayModal';
import {CommandPaletteScopeBridge} from './CommandPaletteScopeBridge';
import {ConnectionColorBar} from './ConnectionColorBar';
import {ProductionBanner} from './ProductionBanner';
import {ReadOnlyBanner} from './ReadOnlyBanner';
import {RightSidebar} from './RightSidebar';
import {Sidebar} from './Sidebar';
import {TitleBarBrand, TitleBarPath} from './TitleBarParts';
const SplitPaneLayout = lazy(() =>
    import('./SplitPaneLayout').then((m) => ({default: m.SplitPaneLayout})),
);

const MainLayoutContent = () => {
    const {splitView, isSplitVisible} = useConnectionLayoutContext();
    const location = useLocation();
    const overlayTitleBar = useOverlayTitleBar();
    const {activeConnectionName, activeDatabaseName} = useDatabase();
    useGlobalShortcuts();
    useAppMenu();
    useAutoConnectFromUrl();
    useConnectionWindowLifecycle();
    useEditorRequests();

    const renderedSplit = resolveRenderedSplitLayout({
        splitView,
        isSplitVisible,
        pathname: location.pathname,
    });

    return (
        <div className="flex flex-col h-dvh safe-area-padding bg-base text-primary overflow-hidden">
            <div className="group/layout flex flex-1 min-h-0">
                {location.pathname !== '/editor' && (
                    <CommandPaletteScopeBridge scopeId={ROOT_COMMAND_SCOPE_ID} />
                )}
                <Sidebar />
                <main className="flex-1 flex flex-col min-w-0 overflow-hidden">
                    {/* The editor's tab bar drags the window; other pages get a strip for it. */}
                    {overlayTitleBar.enabled && !isEditorRoute(location.pathname) && (
                        <div
                            {...overlayTitleBar.dragRegion}
                            className="relative flex h-title-bar shrink-0 items-center bg-elevated border-b border-default"
                        >
                            <TitleBarBrand />
                            <TitleBarPath
                                connection={activeConnectionName}
                                database={activeDatabaseName && getSqlFileName(activeDatabaseName)}
                                className="absolute inset-x-28 text-center"
                            />
                        </div>
                    )}
                    {isEditorRoute(location.pathname) && <ProductionBanner />}
                    {isEditorRoute(location.pathname) && <ReadOnlyBanner />}
                    {/* Routed pages size themselves with h-full, which resolves against
            this wrapper — not against <main>. Without it the production banner
            would push the page down without shrinking it, clipping the bottom
            row of the results grid. */}
                    <div className="flex-1 min-h-0 min-w-0">
                        <Suspense
                            fallback={
                                <>
                                    {location.pathname === '/editor' && (
                                        <CommandPaletteScopeBridge
                                            scopeId={ROOT_COMMAND_SCOPE_ID}
                                        />
                                    )}
                                    <LoadingState />
                                </>
                            }
                        >
                            {renderedSplit ? <SplitPaneLayout {...renderedSplit} /> : <Outlet />}
                        </Suspense>
                    </div>
                </main>
                <RightSidebar />
                <CommandPaletteModal />
                <DataFileGate />
                <ShortcutsOverlayGate />
            </div>
            <ConnectionColorBar />
        </div>
    );
};

export const MainLayout = () => (
    <PluginRegistryProvider>
        <PluginUpdateToast />
        <CommandPaletteProvider>
            <MainLayoutContent />
        </CommandPaletteProvider>
    </PluginRegistryProvider>
);
