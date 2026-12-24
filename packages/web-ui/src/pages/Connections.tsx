import {hasReceivedEditorRequest} from '@/utils/editorRequests';
import {restoreSession} from '@/utils/restoreSession';
import {
    lazy,
    Suspense,
    useState,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useCallback,
} from 'react';
import {createPortal} from 'react-dom';
import {useNavigate, useLocation} from 'react-router-dom';
import {useTranslation} from 'react-i18next';
import {SlotAnchor} from '@/components/ui/SlotAnchor';
import {LoadingState} from '@/components/ui/LoadingState';
import {Select} from '@/components/ui/Select';
import {ConfirmModal} from '@/components/modals/ConfirmModal';
import {ExportConnectionsModal, type ExportMode} from '@/components/modals/ExportConnectionsModal';
import {
    Database,
    Plus,
    Edit,
    Trash2,
    Search,
    X,
    LayoutGrid,
    List,
    FolderPlus,
    Folder,
    Download,
    FileSpreadsheet,
    FolderInput,
    FolderTree,
    ChevronDown,
    AppWindow,
    Link,
    Loader2,
    Share2,
    Users,
} from 'lucide-react';
import {useDatabase} from '@/hooks/useDatabase';
import {useConfirmDisconnect} from '@/hooks/useConfirmDisconnect';
import {useDrivers} from '@/hooks/useDrivers';
import {useSettings} from '@/hooks/useSettings';
import clsx from 'clsx';
import {ContextMenu} from '@/components/ui/ContextMenu';
import type {SavedConnection} from '@/contexts/DatabaseContext';
import {flattenGroupTree} from '@/utils/groupTree';
import {
    buildConnectionUrl,
    CONNECTION_URL_TUNNEL_NAMES,
    type ConnectionUrlTunnel,
} from '@/utils/connectionUrl';
import {toErrorMessage} from '@/utils/errors';
import {
    connectionOrderAfterMove,
    getDriverLabel,
    planGroupDrop,
    connectionDropZone,
    groupDropZone,
    type ConnectionDropPosition,
    type GroupDropPosition,
} from '@/utils/connections';
import {fuzzyFilter} from '@/utils/fuzzy';
import {isRtl, startEdge} from '@/utils/direction';
import {useTeamShare} from '@/hooks/useTeamShare';
import {
    countShared,
    filterByShare,
    isTeamShared,
    needsUnlockPrompt,
    requestTeamShareUnlock,
    type ShareFilter,
} from '@/utils/teamShare';
import {useOpenConnectionInNewWindow} from '@/hooks/useOpenConnectionInNewWindow';
import {useConnectionTags} from '@/hooks/useConnectionTags';
import {useConnectionCapabilities} from '@/hooks/useConnectionCapabilities';
import {ManagedConnectionsNotice} from '@/components/connections/ManagedConnectionsNotice';
import {GroupHeader} from '@/components/connections/GroupHeader';
import {ConnectionCard} from '@/components/connections/ConnectionCard';
import {ConnectionListItem} from '@/components/connections/ConnectionListItem';
import {classifyConnectionError} from '@/utils/connectionErrors';
import {ConnectionErrorBanner} from '@/components/ConnectionErrorBanner';
import {BetaBadge} from '@/components/ui/BetaBadge';
import {useCreateSqliteDatabase} from '@/hooks/useCreateSqliteDatabase';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useToast} from '@/hooks/useToast';
import {saveGeneratedFile} from '@/utils/connectionFiles';
import {requestOpenDataFiles} from '@/utils/dataFiles';
import {buildEditorRoute, type ConnectionsRouteState} from '@/routing';
import {useEscapeKey} from '@/hooks/useEscapeKey';

const NewConnectionModal = lazy(() =>
    import('../components/modals/NewConnectionModal').then((m) => ({
        default: m.NewConnectionModal,
    })),
);
const ImportFromAppModal = lazy(() =>
    import('../components/modals/ImportFromAppModal').then((m) => ({
        default: m.ImportFromAppModal,
    })),
);

const ALL_DRIVERS_FILTER = '__all__';

let autoConnectAttempted = false;

export const Connections = () => {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const {showToast} = useToast();
    const caps = useConnectionCapabilities();
    // Bulk selection only exists to export, move or delete.
    const canSelect = caps.canExport || caps.canEditOrganization || caps.canDelete;
    const {settings, isLoading: isSettingsLoading} = useSettings();
    const navigate = useNavigate();
    const location = useLocation();
    const {
        connect,
        disconnect,
        isConnectionOpen,
        isConnectionOpenAnywhere,
        switchConnection,
        connectionGroups,
        createGroupPath,
        updateGroup,
        moveGroupToParent,
        deleteGroup,
        moveConnectionToGroup,
        reorderConnectionsInGroup,
        reorderGroups,
        toggleGroupCollapsed,
        loadConnections,
        connections: contextConnections,
    } = useDatabase();
    const {drivers, allDrivers} = useDrivers();
    const confirmDisconnect = useConfirmDisconnect();
    const {tags, refresh: refreshTags} = useConnectionTags();
    const openConnectionInNewWindow = useOpenConnectionInNewWindow();
    const {createSqliteDatabase, isCreating: isCreatingSqliteDatabase} = useCreateSqliteDatabase();
    const [editorOpen, setEditorOpen] = useState(false);
    const [dismissedRequest, setDismissedRequest] = useState<string | null>(null);
    const routeRequest = (location.state as ConnectionsRouteState | null)?.openNew
        ? location.key
        : null;
    const openingNew = routeRequest !== null && routeRequest !== dismissedRequest;
    const isModalOpen = editorOpen || openingNew;
    const [isImportAppModalOpen, setIsImportAppModalOpen] = useState(false);
    const [isImportMenuOpen, setIsImportMenuOpen] = useState(false);
    const importMenuBtnRef = useRef<HTMLButtonElement>(null);
    const [importMenuPos, setImportMenuPos] = useState({top: 0, end: 0});
    const closeImportMenu = useCallback(() => setIsImportMenuOpen(false), []);
    useEscapeKey(isImportMenuOpen, closeImportMenu);

    // The header clips its overflow, so the dropup menu is portaled to the body
    // and positioned just under the trigger button.
    const toggleImportMenu = () => {
        if (!isImportMenuOpen && importMenuBtnRef.current) {
            const rect = importMenuBtnRef.current.getBoundingClientRect();
            setImportMenuPos({
                top: rect.bottom + 8,
                end: isRtl() ? rect.left : window.innerWidth - rect.right,
            });
        }
        setIsImportMenuOpen((v) => !v);
    };
    const [promptForPassword, setPromptForPassword] = useState(false);
    const [editingConnection, setEditingConnection] = useState<SavedConnection | null>(null);
    const connections = contextConnections as SavedConnection[];
    const [error, setError] = useState<string | null>(() => {
        const linkError = (location.state as ConnectionsRouteState | null)?.connectionLinkError;
        return linkError === undefined
            ? null
            : `${t('connections.linkUnavailable')}\n\nError: ${linkError}`;
    });
    const [connectingId, setConnectingId] = useState<string | null>(null);
    const connectAttempt = useRef(0);
    // The menu and keyboard shortcut can request a new connection while
    // this page is already mounted. A new history entry owns the editor.
    useLayoutEffect(() => {
        if (routeRequest !== null) connectAttempt.current++;
    }, [routeRequest]);
    const openEditor = useCallback((connection: SavedConnection | null, prompt = false) => {
        // A pending connection must stay superseded even after this editor closes.
        connectAttempt.current++;
        setConnectingId(null);
        setEditingConnection(connection);
        setPromptForPassword(prompt);
        setEditorOpen(true);
    }, []);
    const [search, setSearch] = useState('');
    const {status: teamShare, setConnectionsShared} = useTeamShare();
    const [shareFilter, setShareFilter] = useState<ShareFilter>('all');
    const [isSharing, setIsSharing] = useState(false);
    const [driverFilter, setDriverFilter] = useState<string>(ALL_DRIVERS_FILTER);
    const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
    const [isCreatingGroup, setIsCreatingGroup] = useState(false);
    const [newGroupName, setNewGroupName] = useState('');
    const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
    const [groupContextMenu, setGroupContextMenu] = useState<{
        x: number;
        y: number;
        groupId: string;
    } | null>(null);
    const [connectionContextMenu, setConnectionContextMenu] = useState<{
        x: number;
        y: number;
        connId: string;
    } | null>(null);
    const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
    const [editGroupName, setEditGroupName] = useState('');
    const [subgroupInputFor, setSubgroupInputFor] = useState<string | null>(null);
    const [subgroupInputValue, setSubgroupInputValue] = useState('');
    const [confirmModal, setConfirmModal] = useState<{
        title: string;
        message: string;
        confirmLabel?: string;
        confirmClassName?: string;
        variant?: 'danger' | 'warning' | 'info';
        onConfirm: () => void;
    } | null>(null);
    const [isExportModalOpen, setIsExportModalOpen] = useState(false);
    const [exportSelectionOnly, setExportSelectionOnly] = useState(false);
    const [dragOverGroupId, setDragOverGroupId] = useState<string | null>(null);
    const [groupDrop, setGroupDrop] = useState<{
        id: string;
        position: GroupDropPosition;
    } | null>(null);
    const [connectionDrop, setConnectionDrop] = useState<{
        id: string;
        position: ConnectionDropPosition;
        axis: 'x' | 'y';
    } | null>(null);
    const isRenameCancelledRef = useRef(false);
    // Multi-select for bulk actions (delete / move to group)
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [bulkMoveMenu, setBulkMoveMenu] = useState<{x: number; y: number} | null>(null);

    useEffect(() => {
        void loadConnections({ifNeeded: true});
    }, [loadConnections]);

    // Surface the migration outcome as a toast per the design's post-migration
    // spec: success gets an Undo action; failures (connection- or process-level)
    // get both Undo and Report an issue. The toast is the courtesy nudge, not
    // the only way back — the per-connection action stays bidirectional even
    // after this toast is dismissed.
    //
    useEffect(() => {
        if (autoConnectAttempted) return;
        // Dedicated connection windows have their own URL-driven restore flow.
        // Browser sessions have no native windows; they behave like the main window.
        const windowLabel = platform.currentWindowLabel();
        if (windowLabel && windowLabel !== 'main') return;
        if (isSettingsLoading) return;
        if (connections.length === 0) return;
        if (settings.autoConnectLastConnection === false) return;
        autoConnectAttempted = true;
        // Restore only owns navigation until the first explicit user action, or
        // a query sent to the editor from outside.
        const ownsNavigation = () => connectAttempt.current === 0 && !hasReceivedEditorRequest();
        if (!ownsNavigation()) return;
        void (async () => {
            try {
                const [openIds, activeId] = await Promise.all([
                    client.call('get_last_open_connections', undefined),
                    client.call('get_last_active_connection', undefined),
                ]);
                if (!ownsNavigation()) return;
                const toRestore = (openIds ?? []).filter(
                    (id) => connections.some((c) => c.id === id) && !isConnectionOpen(id),
                );
                if (toRestore.length === 0) return;
                let foregroundId: string | null = null;
                await restoreSession({
                    connectionIds: toRestore,
                    activeId,
                    connect,
                    onForegroundStart: (id) => {
                        if (!ownsNavigation()) return;
                        foregroundId = id;
                        setConnectingId(id);
                    },
                    onForegroundReady: () => {
                        if (!ownsNavigation()) return;
                        setConnectingId(null);
                        if (foregroundId) navigate(buildEditorRoute(foregroundId));
                    },
                    onError: (id, error) =>
                        console.error(`Auto-connect to connection ${id} failed:`, error),
                });
            } catch (e) {
                console.error('Auto-connect to last connections failed:', e);
            } finally {
                if (connectAttempt.current === 0) setConnectingId(null);
            }
        })();
    }, [
        client,
        connections,
        settings.autoConnectLastConnection,
        isSettingsLoading,
        isConnectionOpen,
        connect,
        navigate,
        platform,
    ]);

    // Initialize collapsed groups from saved state
    useEffect(() => {
        const collapsed = new Set(connectionGroups.filter((g) => g.collapsed).map((g) => g.id));
        setCollapsedGroups(collapsed);
    }, [connectionGroups]);

    // Sort groups by sort_order
    const sortedGroups = useMemo(
        () => [...connectionGroups].sort((a, b) => a.sort_order - b.sort_order),
        [connectionGroups],
    );

    // parentId -> children, with null key for top-level groups
    const groupsByParent = useMemo(() => {
        const map = new Map<string | null, typeof connectionGroups>();
        for (const g of connectionGroups) {
            const key = g.parent_id ?? null;
            const arr = map.get(key) ?? [];
            arr.push(g);
            map.set(key, arr);
        }
        for (const [, arr] of map) {
            arr.sort((a, b) => a.sort_order - b.sort_order);
        }
        return map;
    }, [connectionGroups]);

    // Organize connections by group, after the team share filter: hiding a
    // connection also hides the group that would otherwise render empty.
    const {groupedConnections, ungroupedConnections} = useMemo(() => {
        const grouped: Record<string, SavedConnection[]> = {};
        const ungrouped: SavedConnection[] = [];

        for (const conn of filterByShare(connections, shareFilter)) {
            if (conn.group_id) {
                if (!grouped[conn.group_id]) {
                    grouped[conn.group_id] = [];
                }
                grouped[conn.group_id].push(conn);
            } else {
                ungrouped.push(conn);
            }
        }

        // Unordered connections (new, duplicated) go after explicitly ordered ones
        const order = (c: SavedConnection) => c.sort_order ?? Number.MAX_SAFE_INTEGER;
        for (const groupId in grouped) {
            grouped[groupId].sort((a, b) => order(a) - order(b));
        }
        ungrouped.sort((a, b) => order(a) - order(b));

        return {groupedConnections: grouped, ungroupedConnections: ungrouped};
    }, [connections, shareFilter]);

    // Group management functions
    const handleCreateGroup = async (parentId?: string | null) => {
        if (!newGroupName.trim()) return;
        try {
            // `/` separates nested levels: "TEST/flexways" creates `flexways`
            // inside the existing `TEST` group, or both if TEST doesn't exist.
            await createGroupPath(newGroupName.trim(), parentId ?? null);
            setNewGroupName('');
            setIsCreatingGroup(false);
            await loadConnections();
        } catch (e) {
            console.error('Failed to create group:', e);
            setError(t('groups.createError'));
        }
    };

    const handleCreateSubgroup = async (parentGroupId: string) => {
        const name = window.prompt(
            t('groups.subgroupNamePrompt', {
                defaultValue: 'Subfolder name (use / for nested levels)',
            }),
        );
        if (!name || !name.trim()) return;
        try {
            await createGroupPath(name.trim(), parentGroupId);
            await loadConnections();
        } catch (e) {
            console.error('Failed to create subgroup:', e);
            setError(t('groups.createError'));
        }
    };

    const startInlineSubgroupInput = (parentGroupId: string) => {
        setSubgroupInputFor(parentGroupId);
        setSubgroupInputValue('');
    };

    const cancelInlineSubgroupInput = () => {
        setSubgroupInputFor(null);
        setSubgroupInputValue('');
    };

    const confirmInlineSubgroupInput = async () => {
        if (!subgroupInputFor) return;
        const name = subgroupInputValue.trim();
        if (!name) {
            cancelInlineSubgroupInput();
            return;
        }
        try {
            await createGroupPath(name, subgroupInputFor);
            cancelInlineSubgroupInput();
            await loadConnections();
        } catch (e) {
            console.error('Failed to create subgroup:', e);
            setError(t('groups.createError'));
        }
    };

    const handleToggleGroupCollapsed = async (groupId: string) => {
        setCollapsedGroups((prev) => {
            const next = new Set(prev);
            if (next.has(groupId)) {
                next.delete(groupId);
            } else {
                next.add(groupId);
            }
            return next;
        });
        // Collapsing is stored with the shared groups, so a session that cannot
        // change them keeps the state in this view only.
        if (caps.canEditOrganization) await toggleGroupCollapsed(groupId);
    };

    const handleExport = async (mode: ExportMode, password?: string) => {
        try {
            const generated = await client.call('export_connections_file', {
                mode,
                ...(password ? {password} : {}),
                connectionIds:
                    exportSelectionOnly && selectedIds.size > 0 ? [...selectedIds] : null,
            });
            await saveGeneratedFile(client, platform, generated);
        } catch (e) {
            if (String(e).includes('SECRET_EXPORT_CANCELLED')) return;
            console.error('Export failed:', e);
            setError(toErrorMessage(e));
        }
    };

    const handleRenameGroup = async (groupId: string) => {
        if (!editGroupName.trim()) return;
        try {
            await updateGroup(groupId, {name: editGroupName.trim()});
            setEditingGroupId(null);
            await loadConnections();
        } catch (e) {
            console.error('Failed to rename group:', e);
            setError(
                t('groups.renameError', {defaultValue: 'Failed to rename group'}) +
                    `: ${toErrorMessage(e)}`,
            );
        }
    };

    const handleDeleteGroup = (groupId: string) => {
        const group = connectionGroups.find((g) => g.id === groupId);
        setConfirmModal({
            title: t('groups.deleteTitle'),
            message: t('groups.deleteConfirm', {name: group?.name}),
            onConfirm: async () => {
                setConfirmModal(null);
                try {
                    await deleteGroup(groupId);
                    await loadConnections();
                } catch (e) {
                    console.error('Failed to delete group:', e);
                    setError(
                        t('groups.deleteError', {defaultValue: 'Failed to delete group'}) +
                            `: ${toErrorMessage(e)}`,
                    );
                }
            },
        });
    };

    const nextSortOrderIn = (groupId: string | null) => {
        const siblings = groupId ? (groupedConnections[groupId] ?? []) : ungroupedConnections;
        return Math.max(-1, ...siblings.map((c) => c.sort_order ?? -1)) + 1;
    };

    const handleMoveToGroup = async (connectionId: string, groupId: string | null) => {
        try {
            await moveConnectionToGroup(connectionId, groupId, nextSortOrderIn(groupId));
            await loadConnections();
        } catch (e) {
            console.error('Failed to move connection:', e);
            setError(
                t('groups.moveError', {defaultValue: 'Failed to move connection'}) +
                    `: ${toErrorMessage(e)}`,
            );
        }
    };

    const handleDropOnConnection = async (
        connId: string,
        drop: {id: string; position: ConnectionDropPosition},
    ) => {
        const source = connections.find((c) => c.id === connId);
        const target = connections.find((c) => c.id === drop.id);
        if (!source || !target) return;
        const targetGroupId = target.group_id ?? null;
        const siblings = targetGroupId
            ? (groupedConnections[targetGroupId] ?? [])
            : ungroupedConnections;
        const orders = connectionOrderAfterMove(
            siblings.map((c) => c.id),
            connId,
            drop.id,
            drop.position,
        );
        if (!orders) return;
        try {
            if ((source.group_id ?? null) !== targetGroupId) {
                const slot = orders.find(([id]) => id === connId)?.[1];
                await moveConnectionToGroup(connId, targetGroupId, slot);
            }
            await reorderConnectionsInGroup(orders);
        } catch (e) {
            console.error('Failed to reorder connections:', e);
            setError(
                t('groups.moveError', {defaultValue: 'Failed to move connection'}) +
                    `: ${toErrorMessage(e)}`,
            );
        }
    };

    // ── Multi-select bulk actions ────────────────────────────────────────────
    const toggleSelect = (id: string) => {
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const clearSelection = () => setSelectedIds(new Set());

    // Editing or deleting an open connection disconnects it first, which asks
    // about its Manual commit transactions. False when the user keeps them.
    const closeBeforeChange = async (id: string): Promise<boolean> => {
        if (!isConnectionOpenAnywhere(id)) return true;
        if (!(await confirmDisconnect(id))) return false;
        await disconnect(id);
        return true;
    };

    const handleBulkDelete = () => {
        const ids = [...selectedIds];
        if (ids.length === 0) return;
        setConfirmModal({
            title: t('connections.deleteSelectedTitle'),
            message: t('connections.confirmDeleteSelected', {count: ids.length}),
            onConfirm: async () => {
                setConfirmModal(null);
                try {
                    for (const id of ids) {
                        if (!(await closeBeforeChange(id))) break;
                        await client.call('delete_connection', {id});
                    }
                } catch (e) {
                    console.error(e);
                    setError(`${t('connections.failDelete')}\n\nError: ${toErrorMessage(e)}`);
                } finally {
                    clearSelection();
                    void loadConnections();
                }
            },
        });
    };

    const selectedConnections = useMemo(
        () => connections.filter((c) => selectedIds.has(c.id)),
        [connections, selectedIds],
    );
    const selectedSharedCount = countShared(selectedConnections);
    const selectedLocalCount = selectedConnections.length - selectedSharedCount;

    /**
     * Move the whole selection in or out of the team share in one call, so the
     * shared folder is read-merged-written once instead of once per connection.
     */
    const handleBulkShare = async (shared: boolean) => {
        const ids = selectedConnections
            // Connections owned by another source or provisioned by an
            // administrator are never shared from here.
            .filter((conn) => !conn.managed && (!conn.managed_by || isTeamShared(conn)))
            .filter((conn) => isTeamShared(conn) !== shared)
            .map((conn) => conn.id);
        if (ids.length === 0) return;
        setIsSharing(true);
        try {
            await setConnectionsShared(ids, shared);
            await loadConnections();
            clearSelection();
        } catch (e) {
            console.error('Failed to change the team share membership:', e);
            setError(toErrorMessage(e));
        } finally {
            setIsSharing(false);
        }
    };

    const handleBulkMoveToGroup = async (groupId: string | null) => {
        const ids = [...selectedIds];
        if (ids.length === 0) return;
        try {
            let sortOrder = nextSortOrderIn(groupId);
            for (const id of ids) {
                await moveConnectionToGroup(id, groupId, sortOrder++);
            }
            await loadConnections();
        } catch (e) {
            console.error('Failed to move connections:', e);
            setError(
                t('groups.moveError', {defaultValue: 'Failed to move connection'}) +
                    `: ${toErrorMessage(e)}`,
            );
        } finally {
            clearSelection();
        }
    };

    // The modal owns closing, so plugin setup can show import results and warnings first.
    // Connecting by ID after a save could open a different revision. Let the
    // user choose Connect from the refreshed list.
    const handleSave = () => loadConnections();

    const handleConnect = async (conn: SavedConnection) => {
        const attempt = ++connectAttempt.current;
        setError(null);
        setConnectingId(null);
        if (isConnectionOpen(conn.id)) {
            switchConnection(conn.id);
            navigate(buildEditorRoute(conn.id));
            return;
        }
        // Open in another window: focus that window instead of opening a duplicate.
        if (isConnectionOpenAnywhere(conn.id)) {
            await openConnectionInNewWindow(conn.id, conn.name);
            return;
        }
        // Connecting to a shared connection while the share is locked is an
        // explicit request for it: ask for the master password, even if the
        // prompt was dismissed earlier.
        if (isTeamShared(conn) && needsUnlockPrompt(teamShare)) {
            requestTeamShareUnlock();
            return;
        }
        setConnectingId(conn.id);
        try {
            await connect(conn.id);
            if (attempt !== connectAttempt.current) return;
            navigate(buildEditorRoute(conn.id));
        } catch (e) {
            // A newer attempt or a manually opened editor owns the UI now.
            if (attempt !== connectAttempt.current) return;
            // Let trust authentication succeed first. Only offer the existing
            // credential editor when the database specifically rejects a password.
            const message = toErrorMessage(e);
            const {params} = conn;
            if (
                caps.canUpdate &&
                !conn.managed &&
                !params.unix_socket_path &&
                !params.credential_profile_id &&
                !params.connection_uri_in_keychain &&
                !params.save_in_keychain &&
                !params.has_inline_password &&
                !params.password &&
                classifyConnectionError(message).kind === 'db-auth' &&
                /password authentication failed|using password: NO/i.test(message)
            ) {
                openEditor(conn, true);
                return;
            }
            setError(
                `${t('connections.failConnect', {name: conn.name})}\n\nError: ${toErrorMessage(e)}`,
            );
        } finally {
            if (attempt === connectAttempt.current) setConnectingId(null);
        }
    };

    const handleCreateSqliteDatabase = async () => {
        const attempt = ++connectAttempt.current;
        setConnectingId(null);
        setIsImportMenuOpen(false);
        setError(null);
        try {
            const connection = await createSqliteDatabase();
            if (!connection) return;

            await loadConnections();
            if (attempt !== connectAttempt.current) return;
            await handleConnect(connection);
        } catch (e) {
            if (attempt !== connectAttempt.current) return;
            setError(`${t('connections.newSqliteDatabase.error')}\n\nError: ${toErrorMessage(e)}`);
        }
    };

    // The drivers the connection-string import knows, so a copied URL uses a
    // scheme that imports back to the same driver (plugins included).
    const connectionUrlDrivers = useMemo(
        () => drivers.map((item) => ({id: item.id, capabilities: item.capabilities})),
        [drivers],
    );

    const handleCopyConnectionUrl = useCallback(
        async (url: string, tunnel?: ConnectionUrlTunnel) => {
            try {
                await platform.writeClipboard(url);
                showToast(
                    tunnel
                        ? t('connections.connectionUrlCopiedTunnel', {
                              tunnel: CONNECTION_URL_TUNNEL_NAMES[tunnel],
                          })
                        : t('connections.connectionUrlCopied'),
                    {kind: 'success'},
                );
            } catch {
                showToast(t('connections.connectionUrlCopyFailed'), {kind: 'error'});
            }
        },
        [platform, showToast, t],
    );

    const handleOpenInNewWindow = async (conn: SavedConnection) => {
        setError(null);
        setConnectingId(conn.id);
        try {
            // Validates connectivity before the window is spawned; only opens on success.
            await openConnectionInNewWindow(conn.id, conn.name);
        } catch (e) {
            setError(
                `${t('connections.failConnect', {name: conn.name})}\n\nError: ${toErrorMessage(e)}`,
            );
        } finally {
            setConnectingId(null);
        }
    };

    const handleDisconnect = async (connId: string) => {
        setError(null);
        if (!(await confirmDisconnect(connId))) return;
        try {
            await disconnect(connId);
        } catch (e) {
            setError(`${t('connections.failDisconnect')}\n\nError: ${toErrorMessage(e)}`);
        }
    };

    const handleDelete = (id: string) => {
        setConfirmModal({
            title: t('connections.deleteTitle'),
            message: t('connections.confirmDelete'),
            onConfirm: async () => {
                setConfirmModal(null);
                try {
                    if (!(await closeBeforeChange(id))) return;
                    await client.call('delete_connection', {id});
                    void loadConnections();
                } catch (e) {
                    console.error(e);
                    setError(`${t('connections.failDelete')}\n\nError: ${toErrorMessage(e)}`);
                }
            },
        });
    };

    // Bidirectional built-in <-> plugin migration confirm. A connection-URI
    // connection gets an extra warning: the driver flip drops the stored URI
    // (by design), so re-entering it after switching is the tradeoff being
    // confirmed, not a surprise discovered after the fact.
    const openEdit = async (conn: SavedConnection) => {
        if (!(await closeBeforeChange(conn.id))) return;
        openEditor(conn);
    };

    const handleDuplicate = async (id: string) => {
        try {
            const newConn = await client.call('duplicate_connection', {id});
            await loadConnections();
            void openEdit(newConn);
        } catch (e) {
            console.error(e);
            setError(t('connections.failDuplicate'));
        }
    };

    // Filter grouped/ungrouped based on search. Tag names take part in the
    // match so typing a tag (e.g. "prod") narrows the list to tagged connections.
    const searchTarget = useMemo(() => {
        const tagNameById = new Map(tags.map((t) => [t.id, t.name]));
        return (c: SavedConnection) =>
            `${c.name} ${c.params.driver} ${(c.tag_ids ?? [])
                .map((id) => tagNameById.get(id) ?? '')
                .join(' ')}`;
    }, [tags]);

    const driverById = useMemo(() => new Map(allDrivers.map((d) => [d.id, d])), [allDrivers]);

    const availableDrivers = useMemo(() => {
        const seen = new Set<SavedConnection['params']['driver']>();
        for (const conn of connections) {
            seen.add(conn.params.driver);
        }
        return Array.from(seen)
            .map((id) => ({id, label: getDriverLabel(driverById.get(id) ?? id)}))
            .sort((a, b) => a.label.localeCompare(b.label));
    }, [connections, driverById]);

    const effectiveDriverFilter =
        driverFilter !== ALL_DRIVERS_FILTER && availableDrivers.some((d) => d.id === driverFilter)
            ? driverFilter
            : ALL_DRIVERS_FILTER;

    // Reset during render rather than in an effect so react-hooks/set-state-in-effect stays happy.
    if (
        driverFilter !== ALL_DRIVERS_FILTER &&
        !availableDrivers.some((d) => d.id === driverFilter)
    ) {
        setDriverFilter(ALL_DRIVERS_FILTER);
    }

    const hasSearch = search.trim().length > 0;
    const hasDriverFilter = effectiveDriverFilter !== ALL_DRIVERS_FILTER;
    const hasActiveFilter = hasSearch || hasDriverFilter;

    const driverFilterOptions = useMemo(
        () => [ALL_DRIVERS_FILTER, ...availableDrivers.map((d) => d.id)],
        [availableDrivers],
    );

    const driverFilterLabels = useMemo(() => {
        const labels: Record<string, string> = {[ALL_DRIVERS_FILTER]: t('connections.allDrivers')};
        for (const driver of availableDrivers) {
            labels[driver.id] = driver.label;
        }
        return labels;
    }, [availableDrivers, t]);

    const filteredGroupedConnections = useMemo(() => {
        if (!hasActiveFilter) return groupedConnections;
        const result: Record<string, SavedConnection[]> = {};
        for (const groupId in groupedConnections) {
            const driverConns = hasDriverFilter
                ? groupedConnections[groupId].filter(
                      (conn) => conn.params.driver === effectiveDriverFilter,
                  )
                : groupedConnections[groupId];
            const filteredConns = hasSearch
                ? fuzzyFilter(driverConns, search, searchTarget)
                : driverConns;
            if (filteredConns.length > 0) {
                result[groupId] = filteredConns;
            }
        }
        return result;
    }, [
        groupedConnections,
        hasActiveFilter,
        hasDriverFilter,
        effectiveDriverFilter,
        hasSearch,
        search,
        searchTarget,
    ]);

    const filteredUngroupedConnections = useMemo(() => {
        const driverConns = hasDriverFilter
            ? ungroupedConnections.filter((conn) => conn.params.driver === effectiveDriverFilter)
            : ungroupedConnections;
        return hasSearch ? fuzzyFilter(driverConns, search, searchTarget) : driverConns;
    }, [
        ungroupedConnections,
        hasDriverFilter,
        effectiveDriverFilter,
        hasSearch,
        search,
        searchTarget,
    ]);

    const openCount = connections.filter((c) => isConnectionOpenAnywhere(c.id)).length;
    // Connections open in THIS window — gates the "Open in New Window" action,
    // which detaches an open connection from the current window.
    const hasLocalOpenConnections = connections.some((c) => isConnectionOpen(c.id));

    // ── Shared helpers for connection card/item rendering ────────────────────────
    const handleConnContextMenu = (e: React.MouseEvent, conn: SavedConnection) => {
        e.preventDefault();
        setConnectionContextMenu({x: e.clientX, y: e.clientY, connId: conn.id});
    };

    const connCardProps = (conn: SavedConnection) => ({
        conn,
        connectingId,
        allDrivers,
        enabledDrivers: drivers,
        tags,
        onConnect: () => handleConnect(conn),
        onDisconnect: () => handleDisconnect(conn.id),
        onEdit: () => void openEdit(conn),
        onDuplicate: () => handleDuplicate(conn.id),
        onDelete: () => handleDelete(conn.id),
        onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => handleConnContextMenu(e, conn),
        // Dragging moves a connection between groups, which is organization.
        onMouseDown: caps.canEditOrganization
            ? (e: React.MouseEvent<HTMLDivElement>) =>
                  handleConnectionMouseDown(e, conn.id, conn.group_id)
            : undefined,
        selected: selectedIds.has(conn.id),
        dropPosition: connectionDrop?.id === conn.id ? connectionDrop.position : null,
        dropAxis: connectionDrop?.axis ?? 'y',
        selectionActive: selectedIds.size > 0,
        onToggleSelect: canSelect ? () => toggleSelect(conn.id) : undefined,
    });

    const handleConnectionMouseDown = (
        e: React.MouseEvent,
        connId: string,
        currentGroupId: string | undefined,
    ) => {
        if (e.button !== 0) return;
        const startX = e.clientX;
        const startY = e.clientY;
        let isDragging = false;

        const connectionDropAt = (
            el: Element | null,
            x: number,
            y: number,
        ): {id: string; position: ConnectionDropPosition; axis: 'x' | 'y'} | null => {
            const connEl = (el as HTMLElement)?.closest(
                '[data-connection-id]',
            ) as HTMLElement | null;
            const id = connEl?.dataset.connectionId;
            if (!connEl || !id || id === connId) return null;
            // Side by side only when the grid really has several columns (it collapses to one on narrow windows)
            const columns = connEl.parentElement
                ? getComputedStyle(connEl.parentElement).gridTemplateColumns
                : '';
            const axis =
                columns && columns !== 'none' && columns.trim().split(/\s+/).length > 1 ? 'x' : 'y';
            return {
                id,
                position: connectionDropZone(connEl.getBoundingClientRect(), x, y, axis, isRtl()),
                axis,
            };
        };

        const onMouseMove = (ev: MouseEvent) => {
            if (!isDragging) {
                const dx = ev.clientX - startX;
                const dy = ev.clientY - startY;
                if (dx * dx + dy * dy < 25) return;
                isDragging = true;
            }
            const el = document.elementFromPoint(ev.clientX, ev.clientY);
            const drop = connectionDropAt(el, ev.clientX, ev.clientY);
            setConnectionDrop((prev) =>
                prev?.id === drop?.id &&
                prev?.position === drop?.position &&
                prev?.axis === drop?.axis
                    ? prev
                    : drop,
            );
            const groupEl = (el as HTMLElement)?.closest('[data-group-id]') as HTMLElement | null;
            setDragOverGroupId(drop ? null : (groupEl?.dataset.groupId ?? null));
        };

        const onMouseUp = (ev: MouseEvent) => {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            setDragOverGroupId(null);
            setConnectionDrop(null);
            if (!isDragging) return;
            const el = document.elementFromPoint(ev.clientX, ev.clientY);
            const drop = connectionDropAt(el, ev.clientX, ev.clientY);
            if (drop) {
                void handleDropOnConnection(connId, drop);
                return;
            }
            const groupEl = (el as HTMLElement)?.closest('[data-group-id]') as HTMLElement | null;
            const targetGroupId = groupEl?.dataset.groupId ?? null;
            if (!targetGroupId || targetGroupId === currentGroupId) return;
            void handleMoveToGroup(connId, targetGroupId);
        };

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    };

    const groupDropAt = (
        x: number,
        y: number,
        sourceGroupId: string,
    ): {id: string; position: GroupDropPosition} | null => {
        const header = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest(
            '[data-group-header-id]',
        ) as HTMLElement | null;
        const id = header?.dataset.groupHeaderId;
        if (!header || !id || id === sourceGroupId) return null;
        // "After" an expanded folder with content would land below its whole subtree, far from the marker
        const hasVisibleContent =
            !collapsedGroups.has(id) &&
            ((groupsByParent.get(id)?.length ?? 0) > 0 ||
                (groupedConnections[id]?.length ?? 0) > 0);
        return {
            id,
            position: groupDropZone(header.getBoundingClientRect(), y, !hasVisibleContent),
        };
    };

    const handleGripMouseDown = (e: React.MouseEvent, sourceGroupId: string) => {
        e.preventDefault();

        const onMouseMove = (ev: MouseEvent) => {
            const next = groupDropAt(ev.clientX, ev.clientY, sourceGroupId);
            setGroupDrop((prev) =>
                prev?.id === next?.id && prev?.position === next?.position ? prev : next,
            );
        };

        const onMouseUp = (ev: MouseEvent) => {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            const drop = groupDropAt(ev.clientX, ev.clientY, sourceGroupId);
            setGroupDrop(null);
            if (!drop) return;

            const plan = planGroupDrop(connectionGroups, sourceGroupId, drop.id, drop.position);
            if (!plan) return;
            if (plan === 'cycle') {
                setError(
                    t('groups.cannotMoveIntoDescendant', {
                        defaultValue: 'Cannot move a group into one of its own subfolders',
                    }),
                );
                return;
            }
            const source = connectionGroups.find((g) => g.id === sourceGroupId);
            void (async () => {
                if ((source?.parent_id ?? null) !== plan.parentId) {
                    await moveGroupToParent(sourceGroupId, plan.parentId);
                }
                await reorderGroups(plan.order);
            })().catch((err) => {
                console.error('Failed to move group:', err);
                setError(String(err));
            });
        };

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    };

    const groupHeaderProps = (group: (typeof sortedGroups)[number]) => ({
        group,
        isCollapsed: collapsedGroups.has(group.id),
        editingGroupId,
        editGroupName,
        isRenameCancelledRef,
        onToggleCollapse: () => void handleToggleGroupCollapsed(group.id),
        onOpenContextMenu: caps.canEditOrganization
            ? (x: number, y: number, groupId: string) => setGroupContextMenu({x, y, groupId})
            : undefined,
        setEditGroupName,
        setEditingGroupId,
        onRenameConfirm: handleRenameGroup,
        onGripMouseDown: caps.canEditOrganization
            ? (e: React.MouseEvent) => handleGripMouseDown(e, group.id)
            : undefined,
        isDragOver: dragOverGroupId === group.id,
        dropPosition: groupDrop?.id === group.id ? groupDrop.position : null,
        onCreateSubgroup: caps.canEditOrganization ? startInlineSubgroupInput : undefined,
    });

    const renderGroupTree = (
        parentId: string | null,
        mode: 'grid' | 'list',
        depth: number = 0,
    ): React.ReactNode => {
        const children = groupsByParent.get(parentId) ?? [];
        if (children.length === 0) return null;
        return children.map((group) => {
            const groupConns = filteredGroupedConnections[group.id] || [];
            const isCollapsed = collapsedGroups.has(group.id);
            if (hasActiveFilter && !hasAnyMatchingDescendant(group.id, search)) {
                return null;
            }
            const indentPx = Math.min(depth, 6) * 16;
            const connCount = countDescendantConnections(group.id);
            return (
                <div
                    key={group.id}
                    data-group-id={group.id}
                    data-group-depth={depth}
                    className={mode === 'grid' ? 'space-y-3' : 'space-y-2'}
                >
                    <GroupHeader {...groupHeaderProps(group)} connCount={connCount} depth={depth} />
                    {subgroupInputFor === group.id && (
                        <div
                            className="flex items-center gap-2"
                            style={{paddingInlineStart: 24 + indentPx}}
                        >
                            <FolderPlus size={12} className="text-accent-warning shrink-0" />
                            <input
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                type="text"
                                value={subgroupInputValue}
                                onChange={(e) => setSubgroupInputValue(e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter') void confirmInlineSubgroupInput();
                                    if (e.key === 'Escape') cancelInlineSubgroupInput();
                                }}
                                onBlur={() => {
                                    if (subgroupInputValue.trim()) {
                                        void confirmInlineSubgroupInput();
                                    } else {
                                        cancelInlineSubgroupInput();
                                    }
                                }}
                                placeholder={t('groups.subfolderPlaceholder', {
                                    defaultValue: 'Subfolder name (use / for nested)',
                                })}
                                autoFocus
                                className="flex-1 px-2 py-1 bg-elevated border border-strong rounded text-sm text-primary placeholder:text-muted focus:border-accent-warning/70 focus:outline-none"
                            />
                            <button
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => void confirmInlineSubgroupInput()}
                                disabled={!subgroupInputValue.trim()}
                                className="p-1 rounded bg-accent-warning hover:bg-accent-warning/90 text-on-accent-warning disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                            >
                                <Plus size={12} />
                            </button>
                            <button
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={cancelInlineSubgroupInput}
                                className="p-1 rounded text-muted hover:text-primary hover:bg-surface-secondary transition-colors"
                            >
                                <X size={12} />
                            </button>
                        </div>
                    )}
                    {!isCollapsed && (
                        <div
                            className={
                                mode === 'grid'
                                    ? 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3'
                                    : 'flex flex-col gap-1.5'
                            }
                            style={{paddingInlineStart: 24 + indentPx + (depth + 1) * 20}}
                        >
                            {groupConns.map((conn) =>
                                mode === 'grid' ? (
                                    <ConnectionCard key={conn.id} {...connCardProps(conn)} />
                                ) : (
                                    <ConnectionListItem key={conn.id} {...connCardProps(conn)} />
                                ),
                            )}
                        </div>
                    )}
                    {!isCollapsed && renderGroupTree(group.id, mode, depth + 1)}
                </div>
            );
        });
    };

    const hasAnyMatchingDescendant = (rootGroupId: string, query: string): boolean => {
        const lc = query.trim().toLowerCase();
        const stack: string[] = [rootGroupId];
        const visited = new Set<string>();
        while (stack.length > 0) {
            const id = stack.pop()!;
            if (visited.has(id)) continue;
            visited.add(id);
            const conns = filteredGroupedConnections[id] || [];
            if (conns.length > 0) return true;
            const g = connectionGroups.find((x) => x.id === id);
            if (lc && !hasDriverFilter && g && g.name.toLowerCase().includes(lc)) return true;
            const kids = groupsByParent.get(id) ?? [];
            for (const kid of kids) stack.push(kid.id);
        }
        return false;
    };

    const countDescendantConnections = (groupId: string): number => {
        let total = 0;
        const stack: string[] = [groupId];
        const visited = new Set<string>();
        while (stack.length > 0) {
            const id = stack.pop()!;
            if (visited.has(id)) continue;
            visited.add(id);
            total += (filteredGroupedConnections[id] || []).length;
            const kids = groupsByParent.get(id) ?? [];
            for (const kid of kids) stack.push(kid.id);
        }
        return total;
    };

    const emptyFilterNotice = Object.keys(filteredGroupedConnections).length === 0 &&
        filteredUngroupedConnections.length === 0 &&
        hasActiveFilter && (
            <div className="text-center py-12 text-sm text-muted space-y-2">
                <p>
                    {hasSearch
                        ? t('connections.noSearchResults', {query: search})
                        : t('connections.noDriverResults', {
                              driver:
                                  driverFilterLabels[effectiveDriverFilter] ??
                                  effectiveDriverFilter,
                          })}
                </p>
                {hasDriverFilter && (
                    <button
                        type="button"
                        onClick={() => setDriverFilter(ALL_DRIVERS_FILTER)}
                        className="mt-2 text-xs text-accent hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus rounded px-2 py-1"
                    >
                        {t('connections.clearDriverFilter')}
                    </button>
                )}
            </div>
        );

    return (
        <div className="h-full flex flex-col overflow-hidden bg-base">
            {/* ── Header ────────────────────────────────────────────────────────── */}
            <div className="relative flex items-center justify-between px-8 pt-7 pb-6 border-b border-default bg-elevated shrink-0 overflow-hidden">
                {/* Decorative gradients */}
                <div className="absolute top-0 end-0 w-72 h-full bg-gradient-to-bl rtl:bg-gradient-to-br from-accent-primary/10 via-accent-primary/3 to-transparent pointer-events-none" />
                <div className="absolute top-0 end-0 w-32 h-full bg-gradient-to-l rtl:bg-gradient-to-r from-accent-primary/6 to-transparent pointer-events-none" />

                <div className="relative">
                    <div className="flex items-center gap-1.5 mb-2">
                        <Database size={12} className="text-accent" />
                        <span className="text-[10px] font-bold text-accent/80 uppercase tracking-[0.15em]">
                            {t('connections.eyebrow', {defaultValue: 'Database Manager'})}
                        </span>
                    </div>
                    <h1 className="text-xl font-bold text-primary tracking-tight">
                        {t('connections.title')}
                    </h1>
                    <div className="flex items-center gap-3 mt-1.5">
                        <span className="text-xs text-muted">
                            {connections.length === 0
                                ? t('connections.noConnections')
                                : t('connections.connectionCount', {
                                      count: connections.length,
                                  })}
                        </span>
                        {openCount > 0 && (
                            <>
                                <span className="w-1 h-1 rounded-full bg-default" />
                                <span className="flex items-center gap-1.5 text-xs text-accent-success">
                                    <span className="w-1.5 h-1.5 rounded-full bg-accent-success animate-pulse" />
                                    {t('connections.openCount', {
                                        count: openCount,
                                        defaultValue: '{{count}} active',
                                    })}
                                </span>
                            </>
                        )}
                    </div>
                </div>

                {caps.canCreate && (
                    <div className="flex items-center gap-3">
                        <SlotAnchor
                            name="connections.actions"
                            context={{onConnectionCreated: loadConnections}}
                            className="flex items-center gap-2"
                        />
                        <div className="relative flex items-stretch shadow-lg shadow-accent-primary/20 rounded-xl">
                            <button
                                onClick={() => openEditor(null)}
                                className="flex items-center gap-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse ps-4 pe-3.5 py-2.5 rounded-s-xl font-semibold text-sm transition-colors duration-150"
                            >
                                <Plus size={15} />
                                {t('connections.addConnection')}
                            </button>
                            <button
                                ref={importMenuBtnRef}
                                onClick={toggleImportMenu}
                                className="flex items-center bg-accent-primary hover:bg-accent-primary/90 text-inverse px-2 rounded-e-xl border-s border-inverse/20 transition-colors duration-150"
                                title={t('connections.addConnection')}
                                aria-haspopup="menu"
                                aria-expanded={isImportMenuOpen}
                            >
                                <ChevronDown
                                    size={15}
                                    className={clsx(
                                        'transition-transform',
                                        isImportMenuOpen && 'rotate-180',
                                    )}
                                />
                            </button>
                            {isImportMenuOpen &&
                                createPortal(
                                    <>
                                        <div
                                            role="presentation"
                                            className="fixed inset-0 z-[200]"
                                            onClick={closeImportMenu}
                                        />
                                        <div
                                            style={{
                                                top: importMenuPos.top,
                                                insetInlineEnd: importMenuPos.end,
                                            }}
                                            className="fixed z-[201] w-60 bg-elevated border border-strong rounded-xl shadow-2xl py-1 overflow-hidden"
                                        >
                                            <button
                                                onClick={() => void handleCreateSqliteDatabase()}
                                                disabled={isCreatingSqliteDatabase}
                                                className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-sm text-secondary hover:text-primary hover:bg-surface-secondary disabled:opacity-50 disabled:cursor-not-allowed transition-colors text-start"
                                            >
                                                {isCreatingSqliteDatabase ? (
                                                    <Loader2
                                                        size={15}
                                                        className="shrink-0 text-accent animate-spin"
                                                    />
                                                ) : (
                                                    <Database
                                                        size={15}
                                                        className="shrink-0 text-accent"
                                                    />
                                                )}
                                                <span className="flex-1">
                                                    {t('connections.newSqliteDatabase.menuLabel')}
                                                </span>
                                            </button>
                                            <button
                                                onClick={() => {
                                                    setIsImportMenuOpen(false);
                                                    requestOpenDataFiles();
                                                }}
                                                className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-sm text-secondary hover:text-primary hover:bg-surface-secondary transition-colors text-start"
                                            >
                                                <FileSpreadsheet
                                                    size={15}
                                                    className="shrink-0 text-accent"
                                                />
                                                <span className="flex-1">
                                                    {t('dataFiles.openMenu')}
                                                </span>
                                            </button>
                                            {caps.canImport && (
                                                <>
                                                    <div className="h-px bg-default mx-2" />
                                                    <button
                                                        onClick={() => {
                                                            setIsImportMenuOpen(false);
                                                            setIsImportAppModalOpen(true);
                                                        }}
                                                        className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-sm text-secondary hover:text-primary hover:bg-surface-secondary transition-colors text-start"
                                                    >
                                                        <FolderInput
                                                            size={15}
                                                            className="shrink-0 text-accent"
                                                        />
                                                        <span className="flex-1">
                                                            {t(
                                                                'connections.importFromApp.menuLabel',
                                                            )}
                                                        </span>
                                                        <BetaBadge />
                                                    </button>
                                                </>
                                            )}
                                        </div>
                                    </>,
                                    document.body,
                                )}
                        </div>
                    </div>
                )}
            </div>

            {caps.managed && <ManagedConnectionsNotice />}

            {/* ── Error banner ──────────────────────────────────────────────────── */}
            {error && (
                <ConnectionErrorBanner key={error} message={error} onClose={() => setError(null)} />
            )}

            {/* ── Built-in → plugin migration banner ────────────────────────────── */}
            {/* ── Selection bar (bulk actions) ──────────────────────────────────── */}
            {selectedIds.size > 0 && (
                <div className="flex items-center gap-2.5 px-6 py-2.5 bg-elevated border-b border-accent-primary/40 shadow-sm shrink-0">
                    <span className="text-sm font-semibold text-accent">
                        {t('connections.selectedCount', {count: selectedIds.size})}
                    </span>
                    <div className="flex-1" />
                    {caps.canExport && (
                        <button
                            onClick={() => {
                                setExportSelectionOnly(true);
                                setIsExportModalOpen(true);
                            }}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-base border border-strong text-sm text-secondary hover:text-accent hover:border-accent-primary/50 transition-colors"
                        >
                            <Download size={14} />
                            {t('connections.exportSelected')}
                        </button>
                    )}
                    {caps.canEditOrganization && (
                        <button
                            onClick={(e) => {
                                const r = e.currentTarget.getBoundingClientRect();
                                setBulkMoveMenu({x: startEdge(r), y: r.bottom + 4});
                            }}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-base border border-strong text-sm text-secondary hover:text-accent-warning hover:border-accent-warning/50 transition-colors"
                        >
                            <FolderInput size={14} />
                            {t('connections.moveSelected')}
                        </button>
                    )}
                    {teamShare?.unlocked && selectedLocalCount > 0 && (
                        <button
                            onClick={() => void handleBulkShare(true)}
                            disabled={isSharing}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-base border border-strong text-sm text-secondary hover:text-accent-secondary hover:border-accent-secondary/50 disabled:opacity-50 transition-colors"
                            title={t('connections.shareSelectedTooltip')}
                        >
                            {isSharing ? (
                                <Loader2 size={14} className="animate-spin" />
                            ) : (
                                <Share2 size={14} />
                            )}
                            {t('connections.shareSelected', {count: selectedLocalCount})}
                        </button>
                    )}
                    {teamShare?.unlocked && selectedSharedCount > 0 && (
                        <button
                            onClick={() => void handleBulkShare(false)}
                            disabled={isSharing}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-base border border-strong text-sm text-secondary hover:text-accent-secondary hover:border-accent-secondary/50 disabled:opacity-50 transition-colors"
                            title={t('connections.unshareSelectedTooltip')}
                        >
                            <Users size={14} />
                            {t('connections.unshareSelected', {count: selectedSharedCount})}
                        </button>
                    )}
                    {caps.canDelete && (
                        <button
                            onClick={handleBulkDelete}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-accent-error/10 border border-accent-error/30 text-sm text-accent-error hover:bg-accent-error/20 transition-colors"
                        >
                            <Trash2 size={14} />
                            {t('connections.deleteSelected')}
                        </button>
                    )}
                    <button
                        onClick={clearSelection}
                        className="p-1.5 rounded-lg text-muted hover:text-primary hover:bg-surface-secondary transition-colors"
                        title={t('connections.deselectAll')}
                    >
                        <X size={14} />
                    </button>
                </div>
            )}

            {/* ── Content ───────────────────────────────────────────────────────── */}
            <div className="flex-1 overflow-y-auto px-6 py-5">
                {connections.length === 0 ? (
                    /* Empty state */
                    <div className="flex flex-col items-center justify-center h-full min-h-[300px] text-center">
                        <div className="relative mb-6">
                            <div className="w-20 h-20 rounded-2xl bg-elevated border border-default flex items-center justify-center shadow-sm">
                                <Database size={32} className="text-muted" />
                            </div>
                            <div className="absolute -bottom-1 -end-1 w-7 h-7 rounded-lg bg-accent-primary flex items-center justify-center shadow-lg">
                                <Plus size={14} className="text-inverse" />
                            </div>
                        </div>
                        <p className="text-base font-bold text-primary mb-1.5">
                            {t('connections.noConnections')}
                        </p>
                        <p className="text-sm text-muted mb-6 max-w-xs leading-relaxed">
                            {caps.canCreate
                                ? t('connections.noConnectionsHint')
                                : t('managed.noConnections')}
                        </p>
                        <div className="flex flex-wrap items-center justify-center gap-2.5">
                            {caps.canCreate && (
                                <>
                                    <button
                                        onClick={() => openEditor(null)}
                                        className="flex items-center gap-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse px-4 py-2.5 rounded-xl font-semibold text-sm transition-all shadow-lg shadow-accent-primary/20 hover:-translate-y-px"
                                    >
                                        <Plus size={14} />
                                        {t('connections.createFirst')}
                                    </button>
                                    <button
                                        onClick={() => void handleCreateSqliteDatabase()}
                                        disabled={isCreatingSqliteDatabase}
                                        className="flex items-center gap-2 bg-elevated border border-strong hover:border-accent-primary/50 text-secondary hover:text-accent disabled:opacity-50 disabled:cursor-not-allowed px-4 py-2.5 rounded-xl font-semibold text-sm transition-all hover:-translate-y-px"
                                    >
                                        {isCreatingSqliteDatabase ? (
                                            <Loader2 size={14} className="animate-spin" />
                                        ) : (
                                            <Database size={14} />
                                        )}
                                        {t('connections.newSqliteDatabase.menuLabel')}
                                    </button>
                                    <button
                                        onClick={() => requestOpenDataFiles()}
                                        className="flex items-center gap-2 bg-elevated border border-strong hover:border-accent-primary/50 text-secondary hover:text-accent px-4 py-2.5 rounded-xl font-semibold text-sm transition-all hover:-translate-y-px"
                                    >
                                        <FileSpreadsheet size={14} />
                                        {t('dataFiles.openMenu')}
                                    </button>
                                </>
                            )}
                            {caps.canImport && (
                                <button
                                    onClick={() => setIsImportAppModalOpen(true)}
                                    className="flex items-center gap-2 bg-elevated border border-strong hover:border-accent-primary/50 text-secondary hover:text-accent px-4 py-2.5 rounded-xl font-semibold text-sm transition-all hover:-translate-y-px"
                                >
                                    <FolderInput size={14} />
                                    {t('connections.importFromApp.menuLabel')}
                                    <BetaBadge />
                                </button>
                            )}
                        </div>
                    </div>
                ) : (
                    <>
                        {/* ── Toolbar: search + new group + view toggle ─────────────────── */}
                        <div className="flex items-center gap-3 mb-5">
                            <div className="relative flex-1">
                                <Search
                                    size={14}
                                    className="absolute start-3.5 top-1/2 -translate-y-1/2 text-muted pointer-events-none"
                                />
                                <input
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    type="text"
                                    value={search}
                                    onChange={(e) => setSearch(e.target.value)}
                                    placeholder={t('connections.searchPlaceholder')}
                                    className="w-full ps-10 pe-9 py-2.5 bg-elevated border border-strong rounded-xl text-sm text-primary placeholder:text-muted focus:border-focus/70 focus:outline-none transition-colors"
                                />
                                {search && (
                                    <button
                                        onClick={() => setSearch('')}
                                        className="absolute end-3 top-1/2 -translate-y-1/2 text-muted hover:text-primary transition-colors"
                                    >
                                        <X size={13} />
                                    </button>
                                )}
                            </div>
                            <Select
                                ariaLabel={t('connections.filterByDriver')}
                                value={effectiveDriverFilter}
                                options={driverFilterOptions}
                                labels={driverFilterLabels}
                                onChange={setDriverFilter}
                                variant="field"
                                active={hasDriverFilter}
                                className="shrink-0"
                                triggerClassName="bg-elevated rounded-xl py-2.5 min-w-36"
                            />

                            {/* New Group button or input */}
                            {!caps.canEditOrganization ? null : isCreatingGroup ? (
                                <div className="flex items-center gap-2 shrink-0">
                                    <input
                                        autoCorrect="off"
                                        autoCapitalize="off"
                                        autoComplete="off"
                                        spellCheck={false}
                                        type="text"
                                        value={newGroupName}
                                        onChange={(e) => setNewGroupName(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter') void handleCreateGroup();
                                            if (e.key === 'Escape') {
                                                setIsCreatingGroup(false);
                                                setNewGroupName('');
                                            }
                                        }}
                                        placeholder={t('groups.groupName', {
                                            defaultValue: 'Group name (use / for nested)',
                                        })}
                                        autoFocus
                                        className="w-40 px-3 py-2 bg-elevated border border-strong rounded-xl text-sm text-primary placeholder:text-muted focus:border-accent-warning/70 focus:outline-none transition-colors"
                                    />
                                    <button
                                        onClick={() => void handleCreateGroup()}
                                        disabled={!newGroupName.trim()}
                                        className="p-2 rounded-lg bg-accent-warning hover:bg-accent-warning/90 text-on-accent-warning disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                    >
                                        <Plus size={14} />
                                    </button>
                                    <button
                                        onClick={() => {
                                            setIsCreatingGroup(false);
                                            setNewGroupName('');
                                        }}
                                        className="p-2 rounded-lg text-muted hover:text-primary hover:bg-surface-secondary transition-colors"
                                    >
                                        <X size={14} />
                                    </button>
                                </div>
                            ) : (
                                <button
                                    onClick={() => setIsCreatingGroup(true)}
                                    className="flex items-center gap-1.5 px-3 py-2 bg-elevated border border-strong rounded-xl text-sm text-muted hover:text-accent-warning hover:border-accent-warning/50 transition-colors shrink-0"
                                    title={t('groups.newGroup')}
                                >
                                    <FolderPlus size={14} />
                                    <span className="hidden sm:inline">{t('groups.newGroup')}</span>
                                </button>
                            )}

                            {/* Export button (import lives in the New Connection dropup) */}
                            {caps.canExport && (
                                <div className="flex items-center gap-1.5 px-1 py-1 bg-elevated border border-strong rounded-xl shrink-0">
                                    <button
                                        onClick={() => {
                                            setExportSelectionOnly(false);
                                            setIsExportModalOpen(true);
                                        }}
                                        className="p-1.5 rounded-lg text-muted hover:text-accent hover:bg-accent-primary/10 transition-all duration-150"
                                        title={t('connections.export')}
                                    >
                                        <Download size={14} />
                                    </button>
                                </div>
                            )}

                            {/* Team share filter: only worth the space once a share exists */}
                            {teamShare?.configured && (
                                <div className="flex items-center gap-0.5 bg-elevated border border-strong rounded-xl p-1 shrink-0">
                                    {(['all', 'shared', 'local'] as const).map((value) => (
                                        <button
                                            key={value}
                                            onClick={() => setShareFilter(value)}
                                            aria-pressed={shareFilter === value}
                                            className={clsx(
                                                'px-2 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150',
                                                shareFilter === value
                                                    ? 'bg-accent-secondary/15 text-accent-secondary shadow-sm'
                                                    : 'text-muted hover:text-secondary hover:bg-surface-secondary',
                                            )}
                                            title={t(`connections.shareFilter.${value}Tooltip`)}
                                        >
                                            {t(`connections.shareFilter.${value}`)}
                                        </button>
                                    ))}
                                </div>
                            )}

                            {/* View toggle */}
                            <div className="flex items-center gap-0.5 bg-elevated border border-strong rounded-xl p-1 shrink-0">
                                <button
                                    onClick={() => setViewMode('grid')}
                                    className={clsx(
                                        'p-1.5 rounded-lg transition-all duration-150',
                                        viewMode === 'grid'
                                            ? 'bg-accent-primary/15 text-accent shadow-sm'
                                            : 'text-muted hover:text-secondary hover:bg-surface-secondary',
                                    )}
                                    title={t('connections.gridView')}
                                >
                                    <LayoutGrid size={15} />
                                </button>
                                <button
                                    onClick={() => setViewMode('list')}
                                    className={clsx(
                                        'p-1.5 rounded-lg transition-all duration-150',
                                        viewMode === 'list'
                                            ? 'bg-accent-primary/15 text-accent shadow-sm'
                                            : 'text-muted hover:text-secondary hover:bg-surface-secondary',
                                    )}
                                    title={t('connections.listView')}
                                >
                                    <List size={15} />
                                </button>
                            </div>
                        </div>

                        {/* ── Grid view ─────────────────────────────────────────────── */}
                        {viewMode === 'grid' ? (
                            <div className="space-y-6">
                                {renderGroupTree(null, 'grid')}

                                {filteredUngroupedConnections.length > 0 && (
                                    <div className="space-y-3">
                                        {sortedGroups.length > 0 && (
                                            <div className="flex items-center gap-2">
                                                <span className="text-sm font-semibold text-muted">
                                                    {t('groups.ungrouped')}
                                                </span>
                                                <span className="text-xs text-muted">
                                                    ({filteredUngroupedConnections.length})
                                                </span>
                                            </div>
                                        )}
                                        <div
                                            className={clsx(
                                                'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3',
                                                sortedGroups.length > 0 && 'ps-6',
                                            )}
                                        >
                                            {filteredUngroupedConnections.map((conn) => (
                                                <ConnectionCard
                                                    key={conn.id}
                                                    {...connCardProps(conn)}
                                                />
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {emptyFilterNotice}
                            </div>
                        ) : (
                            /* ── List view ──────────────────────────────────────────────── */
                            <div className="space-y-6">
                                {renderGroupTree(null, 'list')}

                                {filteredUngroupedConnections.length > 0 && (
                                    <div className="space-y-2">
                                        {sortedGroups.length > 0 && (
                                            <div className="flex items-center gap-2">
                                                <span className="text-sm font-semibold text-muted">
                                                    {t('groups.ungrouped')}
                                                </span>
                                                <span className="text-xs text-muted">
                                                    ({filteredUngroupedConnections.length})
                                                </span>
                                            </div>
                                        )}
                                        <div
                                            className={clsx(
                                                'flex flex-col gap-1.5',
                                                sortedGroups.length > 0 && 'ps-6',
                                            )}
                                        >
                                            {filteredUngroupedConnections.map((conn) => (
                                                <ConnectionListItem
                                                    key={conn.id}
                                                    {...connCardProps(conn)}
                                                />
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {emptyFilterNotice}
                            </div>
                        )}
                    </>
                )}
            </div>

            <Suspense fallback={<LoadingState />}>
                {isModalOpen && (
                    <NewConnectionModal
                        key={openingNew ? routeRequest : 'manual'}
                        isOpen={isModalOpen}
                        onClose={() => {
                            setEditorOpen(false);
                            setDismissedRequest(routeRequest);
                            setConnectingId(null);
                            setEditingConnection(null);
                            setPromptForPassword(false);
                            // Tag renames/deletions apply immediately, even when the modal is
                            // cancelled, so re-fetch for the chips and the search filter.
                            void refreshTags();
                        }}
                        onSave={handleSave}
                        initialConnection={openingNew ? null : editingConnection}
                        promptForPassword={!openingNew && promptForPassword}
                    />
                )}
                <ExportConnectionsModal
                    isOpen={isExportModalOpen}
                    onClose={() => setIsExportModalOpen(false)}
                    onExport={handleExport}
                    selectedCount={exportSelectionOnly ? selectedIds.size : 0}
                />
                {isImportAppModalOpen && (
                    <ImportFromAppModal
                        isOpen={isImportAppModalOpen}
                        onClose={() => setIsImportAppModalOpen(false)}
                        onImported={() => void loadConnections()}
                    />
                )}
            </Suspense>
            <ConfirmModal
                isOpen={confirmModal !== null}
                onClose={() => setConfirmModal(null)}
                title={confirmModal?.title ?? ''}
                message={confirmModal?.message ?? ''}
                confirmLabel={confirmModal?.confirmLabel}
                confirmClassName={confirmModal?.confirmClassName}
                variant={confirmModal?.variant}
                onConfirm={() => {
                    confirmModal?.onConfirm();
                    setConfirmModal(null);
                }}
            />

            {/* Group context menu */}
            {groupContextMenu && (
                <ContextMenu
                    x={groupContextMenu.x}
                    y={groupContextMenu.y}
                    items={[
                        {
                            label: t('groups.newSubfolder', {defaultValue: 'New subfolder'}),
                            icon: FolderPlus,
                            action: () => {
                                void handleCreateSubgroup(groupContextMenu.groupId);
                            },
                        },
                        {separator: true as const},
                        {
                            label: t('groups.rename'),
                            icon: Edit,
                            action: () => {
                                const group = connectionGroups.find(
                                    (g) => g.id === groupContextMenu.groupId,
                                );
                                if (group) {
                                    setEditGroupName(group.name);
                                    setEditingGroupId(groupContextMenu.groupId);
                                }
                            },
                        },
                        {separator: true as const},
                        {
                            label: t('groups.delete'),
                            icon: Trash2,
                            action: () => handleDeleteGroup(groupContextMenu.groupId),
                            danger: true,
                        },
                    ]}
                    onClose={() => setGroupContextMenu(null)}
                />
            )}

            {/* Connection context menu for moving to groups */}
            {connectionContextMenu &&
                (() => {
                    const conn = connections.find((c) => c.id === connectionContextMenu.connId);
                    const currentGroupId = conn?.group_id;
                    const isInGroup = !!currentGroupId;
                    // Flatten the group tree in DFS order so the menu mirrors the
                    // nested sidebar structure. The group the connection already
                    // lives in is skipped, but its descendants remain valid targets.
                    const groupTree = flattenGroupTree(connectionGroups).filter(
                        ({group}) => group.id !== currentGroupId,
                    );
                    const hasAvailableGroups = groupTree.length > 0;
                    return (
                        <ContextMenu
                            x={connectionContextMenu.x}
                            y={connectionContextMenu.y}
                            items={[
                                {
                                    label: t('sidebar.openInNewWindow'),
                                    icon: AppWindow,
                                    disabled: !hasLocalOpenConnections,
                                    action: () => {
                                        if (conn) void handleOpenInNewWindow(conn);
                                    },
                                },
                                // Only for drivers whose connection-string scheme is known;
                                // hidden otherwise. The password is never part of the URL.
                                ...(() => {
                                    if (!conn) return [];
                                    const connectionUrl = buildConnectionUrl(
                                        conn.params,
                                        connectionUrlDrivers,
                                    );
                                    if (!connectionUrl.success) return [];
                                    return [
                                        {
                                            label: t('connections.copyAsConnectionUrl'),
                                            icon: Link,
                                            action: () =>
                                                void handleCopyConnectionUrl(
                                                    connectionUrl.url,
                                                    connectionUrl.tunnel,
                                                ),
                                        },
                                    ];
                                })(),
                                ...(caps.canEditOrganization && hasAvailableGroups
                                    ? [
                                          {separator: true as const},
                                          {
                                              label: t('groups.moveToGroup'),
                                              icon: FolderTree,
                                              submenu: groupTree.map(({group, depth}) => ({
                                                  label: group.name,
                                                  icon: Folder,
                                                  indent: depth,
                                                  action: () =>
                                                      void handleMoveToGroup(
                                                          connectionContextMenu.connId,
                                                          group.id,
                                                      ),
                                              })),
                                          },
                                      ]
                                    : []),
                                ...(caps.canEditOrganization && isInGroup
                                    ? [
                                          {separator: true as const},
                                          {
                                              label: t('groups.removeFromGroup'),
                                              icon: X,
                                              action: () =>
                                                  void handleMoveToGroup(
                                                      connectionContextMenu.connId,
                                                      null,
                                                  ),
                                          },
                                      ]
                                    : []),
                            ]}
                            onClose={() => setConnectionContextMenu(null)}
                        />
                    );
                })()}

            {/* Bulk "move selected to group" menu */}
            {bulkMoveMenu && (
                <ContextMenu
                    x={bulkMoveMenu.x}
                    y={bulkMoveMenu.y}
                    items={[
                        {
                            label: t('groups.ungrouped'),
                            icon: X,
                            action: () => void handleBulkMoveToGroup(null),
                        },
                        ...(connectionGroups.length > 0 ? [{separator: true as const}] : []),
                        ...flattenGroupTree(connectionGroups).map(({group, depth}) => ({
                            label: group.name,
                            icon: Folder,
                            indent: depth,
                            action: () => void handleBulkMoveToGroup(group.id),
                        })),
                    ]}
                    onClose={() => setBulkMoveMenu(null)}
                />
            )}
        </div>
    );
};
