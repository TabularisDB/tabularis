import {webPath} from '@/utils/webBasePath';
import {lazy, Suspense, useState, useEffect, useMemo, useCallback, useRef} from 'react';
import {useNavigate, useLocation} from 'react-router-dom';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {
    Plug2,
    Settings,
    Cpu,
    PanelLeft,
    Layers,
    Star,
    Clock,
    BookOpen,
    FolderTree,
} from 'lucide-react';
import {DiscordIcon} from '@/components/icons/DiscordIcon';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {DISCORD_URL} from '@/config/links';
import {useDatabase} from '@/hooks/useDatabase';
import {useTheme} from '@/hooks/useTheme';
import {SlotAnchor} from '@/components/ui/SlotAnchor';

// Sub-components
import {ActiveTabPath, TitleBarBrand} from './TitleBarParts';
import {NavItem} from './sidebar/NavItem';
import {HolidaySupport} from './sidebar/HolidaySupport';
import {AvailableUpdateButton} from './sidebar/AvailableUpdateButton';
import {RailIndicator} from './sidebar/RailIndicator';
import {OpenConnectionItem} from './sidebar/OpenConnectionItem';
import {ConnectionGroupItem} from './sidebar/ConnectionGroupItem';
import {ConnectionGroupFolder} from './sidebar/ConnectionGroupFolder';
import type {SidebarTab} from './ExplorerSidebar';
import {LoadingState} from '@/components/ui/LoadingState';
import {PanelDatabaseProvider} from './PanelDatabaseProvider';
import {DiscordCommunityCallout} from './sidebar/DiscordCommunityCallout';

// Hooks & Utils
import {useSidebarResize} from '@/hooks/useSidebarResize';
import {useConnectionManager, type ConnectionStatus} from '@/hooks/useConnectionManager';
import {useOpenConnectionInNewWindow} from '@/hooks/useOpenConnectionInNewWindow';
import {useConnectionLayoutContext} from '@/hooks/useConnectionLayoutContext';
import {canAddToSplit, isConnectionGrouped} from '@/utils/connectionLayout';
import {rectContains, startPointerDrag} from '@/utils/pointerDrag';
import {useDrivers} from '@/hooks/useDrivers';
import {useKeybindings} from '@/hooks/useKeybindings';
import {useOverlayTitleBar} from '@/hooks/useOverlayTitleBar';
import {useSettings} from '@/hooks/useSettings';
import {groupSidebarConnections} from '@/utils/connectionManager';
import {useAvailableUpdates} from '@/hooks/useAvailableUpdates';
import {UpdateBadge} from '@/components/ui/UpdateBadge';

const ExplorerSidebar = lazy(() =>
    import('./ExplorerSidebar').then((module) => ({
        default: module.ExplorerSidebar,
    })),
);

export const Sidebar = () => {
    const platform = usePlatformCapabilities();
    const {t} = useTranslation();
    const updates = useAvailableUpdates();
    const {currentTheme} = useTheme();
    const isDarkTheme = !currentTheme?.id?.includes('-light');
    const {activeConnectionId, activeDriver, connections, connectionGroups} = useDatabase();
    const {settings, isLoading: settingsLoading} = useSettings();
    const overlayTitleBar = useOverlayTitleBar();
    const navigate = useNavigate();
    const location = useLocation();

    const [isExplorerCollapsed, setIsExplorerCollapsed] = useState(false);
    const [sidebarTab, setSidebarTab] = useState<SidebarTab>('structure');
    const [showShortcutHints, setShowShortcutHints] = useState(false);
    const {isMac} = useKeybindings();

    useEffect(() => {
        const handler = () => setIsExplorerCollapsed((prev) => !prev);
        window.addEventListener('tabularis:toggle-sidebar', handler);
        return () => window.removeEventListener('tabularis:toggle-sidebar', handler);
    }, []);

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            const modifierHeld = isMac ? e.metaKey || e.ctrlKey : e.ctrlKey;
            if (modifierHeld && e.shiftKey) setShowShortcutHints(true);
        };
        const handleKeyUp = () => setShowShortcutHints(false);
        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('keyup', handleKeyUp);
        window.addEventListener('blur', handleKeyUp);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('keyup', handleKeyUp);
            window.removeEventListener('blur', handleKeyUp);
        };
    }, [isMac]);

    const {
        openConnections,
        handleDisconnect: disconnectConnection,
        handleSwitch,
    } = useConnectionManager();

    const {allDrivers} = useDrivers();

    const {
        splitView,
        isSplitVisible,
        selectedConnectionIds,
        toggleSelection,
        activateSplit,
        hideSplitView,
        addConnectionToSplit,
        explorerConnectionId,
    } = useConnectionLayoutContext();

    const collapseExplorer = useCallback(() => setIsExplorerCollapsed(true), []);
    const {sidebarWidth, startResize} = useSidebarResize(
        collapseExplorer,
        overlayTitleBar.enabled ? 72 : undefined, // the rail's width below
    );

    // Sidebar-only ordering (in-memory, resets when connections close)
    const [sidebarOrder, setSidebarOrder] = useState<string[]>([]);

    // Build a flat list of non-split open connections, sorted by sidebar order
    const sortedSidebarConnections = useMemo(() => {
        const nonSplit = openConnections.filter((conn) => !isConnectionGrouped(conn.id, splitView));
        const orderMap = new Map(sidebarOrder.map((id, i) => [id, i]));
        return nonSplit.sort((a, b) => {
            const oa = orderMap.get(a.id);
            const ob = orderMap.get(b.id);
            // Connections not in sidebarOrder go at the end, in their original order
            if (oa === undefined && ob === undefined) return 0;
            if (oa === undefined) return 1;
            if (ob === undefined) return -1;
            return oa - ob;
        });
    }, [openConnections, splitView, sidebarOrder]);

    const sidebarFolders = useMemo(
        () =>
            settings.groupSidebarConnectionsByFolder === true
                ? groupSidebarConnections(sortedSidebarConnections, connections, connectionGroups)
                : null,
        [
            settings.groupSidebarConnectionsByFolder,
            sortedSidebarConnections,
            connections,
            connectionGroups,
        ],
    );
    const folderOfConnection = useMemo(
        () =>
            new Map(
                sidebarFolders?.folders.flatMap((f) =>
                    f.connections.map((c) => [c.id, f.group.id] as const),
                ) ?? [],
            ),
        [sidebarFolders],
    );
    // Hints must match the Cmd/Ctrl+Shift+N shortcut, which switches by open order
    const shortcutIndex = useMemo(
        () => new Map(openConnections.map((c, i) => [c.id, i])),
        [openConnections],
    );
    const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());
    const toggleFolder = useCallback((groupId: string) => {
        setCollapsedFolders((prev) => {
            const next = new Set(prev);
            if (next.has(groupId)) next.delete(groupId);
            else next.add(groupId);
            return next;
        });
    }, []);

    // Pointer-based rail drag: reorder connections or drop one onto the split
    // group badge (HTML5 DnD can freeze the WebKitGTK compositor)
    const [dropTarget, setDropTarget] = useState<{
        id: string;
        position: 'above' | 'below';
    } | null>(null);
    const [isGroupDropTarget, setIsGroupDropTarget] = useState(false);
    const itemRefs = useRef(new Map<string, HTMLDivElement>());
    const groupRef = useRef<HTMLDivElement | null>(null);
    const railDropRef = useRef<{id: string; position: 'above' | 'below'} | 'group' | null>(null);

    const applySidebarReorder = useCallback(
        (draggedId: string, target: {id: string; position: 'above' | 'below'}) => {
            const currentOrder = sortedSidebarConnections.map((c) => c.id);
            const reordered = currentOrder.filter((id) => id !== draggedId);
            let toIdx = reordered.indexOf(target.id);
            if (target.position === 'below') toIdx += 1;
            reordered.splice(toIdx, 0, draggedId);
            setSidebarOrder(reordered);
        },
        [sortedSidebarConnections],
    );

    const handleConnectionMoveStart = useCallback(
        (connId: string, connName: string, e: React.MouseEvent) => {
            if (e.button !== 0 || e.ctrlKey || e.metaKey) return;
            startPointerDrag(e.clientX, e.clientY, {
                threshold: 5,
                createGhost: () => {
                    const ghost = document.createElement('div');
                    ghost.className =
                        'px-2 py-1 rounded text-xs bg-surface-secondary text-primary border border-default shadow-lg';
                    ghost.textContent = connName;
                    return ghost;
                },
                onDragMove: (x, y) => {
                    const groupEl = groupRef.current;
                    if (
                        groupEl &&
                        canAddToSplit(splitView, connId) &&
                        rectContains(groupEl.getBoundingClientRect(), x, y)
                    ) {
                        railDropRef.current = 'group';
                        setIsGroupDropTarget(true);
                        setDropTarget(null);
                        return;
                    }
                    let found: {id: string; position: 'above' | 'below'} | null = null;
                    for (const [id, el] of itemRefs.current) {
                        if (id === connId) continue;
                        if (folderOfConnection.get(id) !== folderOfConnection.get(connId)) {
                            continue;
                        }
                        const rect = el.getBoundingClientRect();
                        if (rectContains(rect, x, y)) {
                            found = {
                                id,
                                position: y < rect.top + rect.height / 2 ? 'above' : 'below',
                            };
                            break;
                        }
                    }
                    railDropRef.current = found;
                    setIsGroupDropTarget(false);
                    setDropTarget((prev) =>
                        prev?.id === found?.id && prev?.position === found?.position ? prev : found,
                    );
                },
                onDrop: () => {
                    const target = railDropRef.current;
                    if (target === 'group') {
                        addConnectionToSplit(connId);
                    } else if (target) {
                        applySidebarReorder(connId, target);
                    }
                },
                onEnd: () => {
                    railDropRef.current = null;
                    setDropTarget(null);
                    setIsGroupDropTarget(false);
                },
            });
        },
        [splitView, addConnectionToSplit, applySidebarReorder, folderOfConnection],
    );

    const handleSwitchToConnection = (connectionId: string) => {
        handleSwitch(connectionId);
        if (
            location.pathname === '/' ||
            location.pathname === '/connections' ||
            location.pathname === '/mcp' ||
            location.pathname === '/settings'
        ) {
            navigate('/editor');
        }
    };

    const handleSwitchOrSetExplorer = (connectionId: string) => {
        if (splitView) {
            hideSplitView();
        }
        handleSwitchToConnection(connectionId);
    };

    const handleDisconnectConnection = async (connectionId: string) => {
        const isLast = openConnections.length <= 1;
        const disconnected = await disconnectConnection(connectionId);
        if (disconnected && isLast) {
            navigate('/');
        }
    };

    const handleOpenInEditor = (connectionId: string) => {
        handleSwitch(connectionId);
        navigate('/editor');
    };

    const openConnectionInNewWindow = useOpenConnectionInNewWindow();

    const handleOpenInNewWindow = (connectionId: string) => {
        const conn = connections.find((c) => c.id === connectionId);
        // Rail connections are already open (known-good), so this won't re-validate.
        void openConnectionInNewWindow(connectionId, conn?.name ?? null).catch((e) => {
            console.error(`[Sidebar] Failed to open connection in new window:`, e);
        });
    };

    const renderRailConnection = (conn: ConnectionStatus) => {
        const idx = shortcutIndex.get(conn.id) ?? 0;
        return (
            <div
                key={conn.id}
                ref={(el) => {
                    if (el) itemRefs.current.set(conn.id, el);
                    else itemRefs.current.delete(conn.id);
                }}
                className="w-full flex flex-col items-center"
            >
                <OpenConnectionItem
                    connection={conn}
                    driverManifest={allDrivers.find((d) => d.id === conn.driver)}
                    isSelected={selectedConnectionIds.has(conn.id)}
                    onSwitch={() => handleSwitchOrSetExplorer(conn.id)}
                    onOpenInEditor={() => handleOpenInEditor(conn.id)}
                    onOpenInNewWindow={() => handleOpenInNewWindow(conn.id)}
                    onDisconnect={() => handleDisconnectConnection(conn.id)}
                    onToggleSelect={(isCtrlHeld) => toggleSelection(conn.id, isCtrlHeld)}
                    selectedConnectionIds={selectedConnectionIds}
                    onActivateSplit={activateSplit}
                    shortcutIndex={idx + 1}
                    showShortcutHint={showShortcutHints && idx < 9}
                    onMoveMouseDown={(e) => handleConnectionMoveStart(conn.id, conn.name, e)}
                    dropIndicator={dropTarget?.id === conn.id ? dropTarget.position : null}
                />
            </div>
        );
    };

    const explorerConnId = splitView && isSplitVisible ? explorerConnectionId : activeConnectionId;
    const shouldShowExplorer =
        !!explorerConnId &&
        location.pathname !== '/settings' &&
        location.pathname !== '/mcp' &&
        location.pathname !== '/connections';

    const showHoliday = !settingsLoading && settings.christmasMode !== false;
    // The merged title bar may have the logo already; the Santa hat still needs one to sit on.
    const showRailLogo =
        !overlayTitleBar.enabled || !overlayTitleBar.items.includes('logo') || showHoliday;

    return (
        <div className={clsx('relative flex h-full', overlayTitleBar.enabled && 'pt-title-bar')}>
            {/* Room for the macOS window buttons, level with the editor's tab bar. */}
            {overlayTitleBar.enabled && (
                <div
                    {...overlayTitleBar.dragRegion}
                    className="absolute inset-x-0 top-0 h-title-bar flex items-center overflow-hidden pl-[72px] bg-elevated border-b border-default"
                >
                    {/* Without the Explorer the strip is too narrow; other pages show it beside. */}
                    {shouldShowExplorer && <TitleBarBrand showName={!isExplorerCollapsed} />}
                    {/* In a split view every pane has its own, in its header. */}
                    {shouldShowExplorer &&
                        !isExplorerCollapsed &&
                        !(splitView && isSplitVisible) && (
                            <div data-sidebar-path className="flex min-w-0 pl-1 pr-3">
                                <ActiveTabPath />
                            </div>
                        )}
                </div>
            )}
            {/* Primary Navigation Bar (Narrow) */}
            <aside
                className={clsx(
                    'bg-elevated border-r border-default flex flex-col items-center py-4 z-20',
                    // The window buttons are wider than the usual rail and do not scale with the font.
                    overlayTitleBar.enabled ? 'w-[72px]' : 'w-16',
                )}
            >
                {showRailLogo && (
                    <div className="relative mb-8">
                        <img
                            src={webPath('/logo.svg')}
                            alt="tabularis"
                            title="tabularis"
                            className="w-12 h-12 p-1.5 rounded-2xl mx-auto mb-4 shadow-lg shadow-accent-primary/30"
                            style={{
                                backgroundColor: isDarkTheme
                                    ? currentTheme?.colors?.surface?.secondary || '#334155'
                                    : currentTheme?.colors?.bg?.elevated || '#f8fafc',
                            }}
                        />
                        {showHoliday && <HolidaySupport />}
                    </div>
                )}

                <nav className="flex-1 w-full flex flex-col items-center">
                    <NavItem
                        to="/connections"
                        icon={Plug2}
                        label={t('sidebar.connections')}
                        isConnected={!!activeConnectionId}
                    />

                    {/* Open connections */}
                    {openConnections.length > 0 && (
                        <div className="w-full flex flex-col items-center mt-2 pt-2 border-t border-default">
                            {/* Show group item once if there is a split view */}
                            {splitView && (
                                <div ref={groupRef} className="w-full">
                                    <ConnectionGroupItem
                                        connections={openConnections.filter((c) =>
                                            isConnectionGrouped(c.id, splitView),
                                        )}
                                        mode={splitView.mode}
                                        isDropTarget={isGroupDropTarget}
                                    />
                                </div>
                            )}

                            {sidebarFolders ? (
                                <>
                                    {sidebarFolders.folders
                                        .filter(
                                            (folder) =>
                                                !folder.ancestorIds.some((id) =>
                                                    collapsedFolders.has(id),
                                                ),
                                        )
                                        .map((folder) => (
                                            <ConnectionGroupFolder
                                                key={folder.group.id}
                                                name={folder.group.name}
                                                path={folder.path}
                                                count={folder.connections.length}
                                                isCollapsed={collapsedFolders.has(folder.group.id)}
                                                hasActiveConnection={
                                                    location.pathname === '/editor' &&
                                                    folder.connections.some((c) => c.isActive)
                                                }
                                                onToggle={() => toggleFolder(folder.group.id)}
                                            >
                                                {folder.connections.map(renderRailConnection)}
                                            </ConnectionGroupFolder>
                                        ))}
                                    {sidebarFolders.ungrouped.map(renderRailConnection)}
                                </>
                            ) : (
                                sortedSidebarConnections.map(renderRailConnection)
                            )}
                        </div>
                    )}
                </nav>

                <div className="mt-auto">
                    <div className="relative mb-2">
                        <button
                            onClick={() => void platform.openExternalUrl(DISCORD_URL)}
                            className="flex items-center justify-center w-12 h-12 rounded-lg transition-colors relative group text-secondary hover:bg-surface-secondary hover:text-accent"
                        >
                            <RailIndicator isActive={false} className="-left-2" />
                            <div className="relative">
                                <DiscordIcon size={24} />
                            </div>
                            <span className="absolute left-14 bg-surface-secondary text-primary text-xs px-2 py-1 rounded opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap z-30 pointer-events-none">
                                Discord
                            </span>
                        </button>
                        <DiscordCommunityCallout />
                    </div>

                    <AvailableUpdateButton />

                    <NavItem to="/mcp" icon={Cpu} label={t('sidebar.mcpServer')} />

                    <NavItem
                        to="/settings"
                        icon={Settings}
                        label={t('sidebar.settings')}
                        tooltip={updates.summary}
                        badge={
                            // One aggregated counter on the rail; the Settings navigation
                            // splits it into core (Info) and plugin (Plugins) counts.
                            <UpdateBadge
                                count={updates.totalCount}
                                tooltip={updates.summary}
                                className="absolute -right-1 -top-1"
                            />
                        }
                    />

                    <SlotAnchor
                        name="sidebar.footer.actions"
                        context={{
                            connectionId: activeConnectionId,
                            driver: activeDriver,
                        }}
                        className="flex flex-col items-center gap-1 mt-1"
                    />
                </div>
            </aside>

            {/* Secondary Sidebar (Schema Explorer) */}
            {shouldShowExplorer && !isExplorerCollapsed && explorerConnId && (
                <PanelDatabaseProvider connectionId={explorerConnId}>
                    <Suspense
                        fallback={
                            <div style={{width: sidebarWidth}}>
                                <LoadingState />
                            </div>
                        }
                    >
                        <ExplorerSidebar
                            sidebarWidth={sidebarWidth}
                            startResize={startResize}
                            onCollapse={() => setIsExplorerCollapsed(true)}
                            sidebarTab={sidebarTab}
                            onSidebarTabChange={setSidebarTab}
                        />
                    </Suspense>
                </PanelDatabaseProvider>
            )}

            {/* Collapsed Explorer (Icon strip) */}
            {shouldShowExplorer && isExplorerCollapsed && (
                <div className="w-12 bg-base border-r border-default flex flex-col items-center py-2 gap-1">
                    <button
                        onClick={() => setIsExplorerCollapsed(false)}
                        className="text-muted hover:text-secondary hover:bg-surface-secondary rounded-lg p-2 transition-colors group relative"
                        title={t('sidebar.expandExplorer')}
                    >
                        <PanelLeft size={18} />
                        <span className="absolute left-14 top-1/2 -translate-y-1/2 bg-surface-secondary text-primary text-xs px-2 py-1 rounded opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap z-30 pointer-events-none">
                            {t('sidebar.expandExplorer')}
                        </span>
                    </button>
                    <div className="w-6 h-px bg-default my-1" />
                    {[
                        {
                            id: 'structure' as SidebarTab,
                            icon: Layers,
                            label: t('sidebar.structure'),
                        },
                        {
                            id: 'favorites' as SidebarTab,
                            icon: Star,
                            label: t('sidebar.favorites'),
                        },
                        {
                            id: 'history' as SidebarTab,
                            icon: Clock,
                            label: t('sidebar.queryHistory'),
                        },
                        {
                            id: 'notebooks' as SidebarTab,
                            icon: BookOpen,
                            label: t('sidebar.notebooks.tab'),
                        },
                        {
                            id: 'sqlFiles' as SidebarTab,
                            icon: FolderTree,
                            label: t('linkedFolders.tab'),
                        },
                    ].map((tab) => (
                        <button
                            key={tab.id}
                            onClick={() => {
                                setSidebarTab(tab.id);
                                setIsExplorerCollapsed(false);
                            }}
                            className={`rounded-lg p-2 transition-colors group relative ${
                                sidebarTab === tab.id
                                    ? 'text-accent bg-accent-primary/10'
                                    : 'text-muted hover:text-secondary hover:bg-surface-secondary'
                            }`}
                            title={tab.label}
                        >
                            <tab.icon size={16} />
                            <span className="absolute left-14 top-1/2 -translate-y-1/2 bg-surface-secondary text-primary text-xs px-2 py-1 rounded opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap z-30 pointer-events-none">
                                {tab.label}
                            </span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
};
