import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type React from 'react';
import {useTranslation} from 'react-i18next';
import {
    Activity,
    AlertCircle,
    ArrowDown,
    ArrowUp,
    ArrowUpDown,
    Copy,
    Eye,
    Loader2,
    Lock,
    RefreshCw,
    Search,
    Square,
    TriangleAlert,
    X,
    XCircle,
} from 'lucide-react';
import clsx from 'clsx';
import type {ServerSession} from '@/api/contract';
import type {AutoRefreshInterval} from '@/types/editor';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {AUTO_REFRESH_INTERVALS, normalizeAutoRefreshInterval} from '@/utils/autoRefresh';
import {StyledSelect} from '@/components/ui/StyledSelect';
import {
    filterServerSessions,
    formatSessionDuration,
    parseSessionMinDuration,
    sortServerSessions,
    truncateSessionQuery,
    validateSessionMinDuration,
    type SessionMinDurationError,
    type SessionSortKey,
    type SortDirection,
} from '@/utils/serverSessions';

interface ServerSessionsViewProps {
    connectionId: string;
    isActive: boolean;
    readOnly?: boolean;
}

type PendingAction = {
    kind: 'cancel' | 'terminate';
    session: ServerSession;
};

const FOCUSABLE_SELECTOR =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const MIN_DURATION_ERROR_LABEL_KEYS: Record<SessionMinDurationError, string> = {
    invalid: 'serverSessions.minDurationInvalid',
    negative: 'serverSessions.minDurationNegative',
};

export function ServerSessionsView({
    connectionId,
    isActive,
    readOnly = false,
}: ServerSessionsViewProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();

    const [sessions, setSessions] = useState<ServerSession[]>([]);
    const [loading, setLoading] = useState(false);
    const [hasLoaded, setHasLoaded] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [search, setSearch] = useState('');
    const [onlyActive, setOnlyActive] = useState(false);
    const [minDuration, setMinDuration] = useState('');
    const [sortKey, setSortKey] = useState<SessionSortKey>('duration');
    const [sortDir, setSortDir] = useState<SortDirection>('desc');
    const [refreshInterval, setRefreshInterval] = useState<AutoRefreshInterval>(0);
    const [inspectedSession, setInspectedSession] = useState<ServerSession | null>(null);
    const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
    const [actionBusy, setActionBusy] = useState(false);
    const [copied, setCopied] = useState(false);

    const requestGenerationRef = useRef(0);
    const inFlightRef = useRef(false);
    const dialogRef = useRef<HTMLDivElement>(null);
    const returnFocusRef = useRef<HTMLElement | null>(null);

    const fetchSessions = useCallback(
        async (options?: {skipIfInFlight?: boolean; silentStart?: boolean}) => {
            if (options?.skipIfInFlight && inFlightRef.current) return;
            const gen = ++requestGenerationRef.current;
            inFlightRef.current = true;
            if (!options?.silentStart) {
                setLoading(true);
                setError(null);
            }
            try {
                const result = await client.call('list_server_sessions', {connectionId});
                if (requestGenerationRef.current !== gen) return;
                setSessions(result);
                setError(null);
                setHasLoaded(true);
            } catch (err) {
                if (requestGenerationRef.current !== gen) return;
                setError(err instanceof Error ? err.message : String(err));
                setHasLoaded(true);
            } finally {
                if (requestGenerationRef.current === gen) {
                    inFlightRef.current = false;
                    setLoading(false);
                }
            }
        },
        [client, connectionId],
    );

    useEffect(() => {
        if (!isActive) return;
        void fetchSessions({silentStart: true});
    }, [isActive, fetchSessions]);

    useEffect(() => {
        if (!isActive || refreshInterval <= 0 || pendingAction || inspectedSession) return;
        const timer = setInterval(() => {
            void fetchSessions({skipIfInFlight: true, silentStart: true});
        }, refreshInterval);
        return () => clearInterval(timer);
    }, [isActive, refreshInterval, pendingAction, inspectedSession, fetchSessions]);

    const openDialogActive = Boolean(pendingAction || inspectedSession);

    const closeDialogs = useCallback(() => {
        if (actionBusy) return;
        setPendingAction(null);
        setInspectedSession(null);
    }, [actionBusy]);

    useEffect(() => {
        if (!openDialogActive) {
            const trigger = returnFocusRef.current;
            returnFocusRef.current = null;
            if (trigger && trigger.isConnected) {
                trigger.focus();
            }
            return;
        }
        const frame = requestAnimationFrame(() => {
            const panel = dialogRef.current;
            if (!panel) return;
            const firstFocusable = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
            (firstFocusable ?? panel).focus();
        });
        return () => cancelAnimationFrame(frame);
    }, [openDialogActive]);

    const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape') {
            event.stopPropagation();
            closeDialogs();
            return;
        }
        if (event.key !== 'Tab') return;
        const panel = dialogRef.current;
        if (!panel) return;
        const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
        if (focusables.length === 0) {
            event.preventDefault();
            return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    };

    const openQueryModal = (session: ServerSession) => {
        returnFocusRef.current = document.activeElement as HTMLElement | null;
        setInspectedSession(session);
    };

    const openConfirmModal = (action: PendingAction) => {
        returnFocusRef.current = document.activeElement as HTMLElement | null;
        setPendingAction(action);
    };

    const minDurationError = validateSessionMinDuration(minDuration);
    const minDurationSeconds = parseSessionMinDuration(minDuration);

    const visibleSessions = useMemo(() => {
        const filtered = filterServerSessions(sessions, search, onlyActive, minDurationSeconds);
        return sortServerSessions(filtered, sortKey, sortDir);
    }, [sessions, search, onlyActive, minDurationSeconds, sortKey, sortDir]);

    const toggleSort = (key: SessionSortKey) => {
        if (sortKey === key) {
            setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
        } else {
            setSortKey(key);
            setSortDir(key === 'duration' ? 'desc' : 'asc');
        }
    };

    const handleConfirmAction = async () => {
        if (!pendingAction || readOnly) return;
        setActionBusy(true);
        setActionError(null);
        try {
            const command =
                pendingAction.kind === 'cancel'
                    ? 'cancel_server_session'
                    : 'terminate_server_session';
            await client.call(command, {
                connectionId,
                sessionId: pendingAction.session.id,
            });
            setPendingAction(null);
            await fetchSessions();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : String(err));
            setPendingAction(null);
        } finally {
            setActionBusy(false);
        }
    };

    const handleCopyQuery = async (sql: string) => {
        try {
            await navigator.clipboard.writeText(sql);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
        } catch {
            // Clipboard may be unavailable in restricted contexts.
        }
    };

    const renderSortIcon = (key: SessionSortKey) => {
        if (sortKey !== key) return <ArrowUpDown size={11} className="opacity-40" />;
        return sortDir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />;
    };

    return (
        <div className="flex-1 flex flex-col min-h-0 bg-base text-primary overflow-hidden">
            <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 border-b border-default bg-elevated shrink-0">
                <div className="flex items-center gap-2 mr-2">
                    <Activity size={16} className="text-accent" />
                    <h2 className="text-sm font-semibold text-primary">
                        {t('serverSessions.title')}
                    </h2>
                    <span className="text-xs text-muted px-1.5 py-0.5 rounded bg-surface-secondary font-mono">
                        {visibleSessions.length}
                    </span>
                    {readOnly && (
                        <span className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded bg-accent-warning/15 text-accent-warning border border-accent-warning/30">
                            <Lock size={11} />
                            {t('serverSessions.readOnlyNotice')}
                        </span>
                    )}
                </div>

                <div className="relative flex items-center bg-base border border-default rounded px-2 py-1 flex-1 min-w-44 max-w-xs focus-within:border-focus/50">
                    <Search size={13} className="text-muted shrink-0 mr-1.5" />
                    <input
                        type="text"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder={t('serverSessions.searchPlaceholder')}
                        aria-label={t('serverSessions.searchPlaceholder')}
                        className="bg-transparent border-none outline-none text-xs text-primary w-full placeholder:text-muted"
                    />
                    {search && (
                        <button
                            type="button"
                            onClick={() => setSearch('')}
                            aria-label={t('common.clear')}
                            className="text-muted hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            <X size={12} />
                        </button>
                    )}
                </div>

                <label className="flex items-center gap-1.5 text-xs text-secondary cursor-pointer select-none">
                    <input
                        type="checkbox"
                        checked={onlyActive}
                        onChange={(e) => setOnlyActive(e.target.checked)}
                        className="rounded border-default"
                    />
                    <span>{t('serverSessions.activeOnly')}</span>
                </label>

                <label className="flex items-center gap-1.5 text-xs text-secondary">
                    <span className="text-muted">{t('serverSessions.minDuration')}</span>
                    <span className="flex items-center gap-1 bg-base border border-default rounded px-2 py-1 focus-within:border-focus/50">
                        <input
                            type="text"
                            inputMode="numeric"
                            autoComplete="off"
                            spellCheck={false}
                            value={minDuration}
                            onChange={(e) => setMinDuration(e.target.value)}
                            placeholder="0"
                            aria-label={t('serverSessions.minDurationFilter')}
                            aria-invalid={minDurationError !== null}
                            className="bg-transparent border-none outline-none text-xs text-primary w-14 placeholder:text-muted"
                        />
                        <span className="text-[11px] text-muted">
                            {t('serverSessions.minDurationUnit')}
                        </span>
                    </span>
                </label>

                <div className="flex-1" />

                <div className="flex items-center gap-2 text-xs text-secondary shrink-0">
                    <button
                        type="button"
                        onClick={() => void fetchSessions()}
                        disabled={loading}
                        aria-label={t('serverSessions.refresh')}
                        title={t('serverSessions.refresh')}
                        className="flex items-center gap-1.5 px-2.5 py-1 rounded border border-default bg-base hover:bg-surface-secondary text-secondary hover:text-primary transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <RefreshCw size={13} className={clsx(loading && 'animate-spin')} />
                        <span>{t('serverSessions.refresh')}</span>
                    </button>

                    <div className="flex items-center gap-1.5">
                        <span className="text-muted">{t('toolbar.autoRefresh.label')}</span>
                        <StyledSelect
                            ariaLabel={t('toolbar.autoRefresh.label')}
                            value={String(refreshInterval)}
                            onChange={(v) =>
                                setRefreshInterval(normalizeAutoRefreshInterval(Number(v)))
                            }
                            options={AUTO_REFRESH_INTERVALS.map(String)}
                            getOptionLabel={(v) =>
                                Number(v)
                                    ? t('toolbar.autoRefresh.seconds', {seconds: Number(v) / 1000})
                                    : t('toolbar.autoRefresh.off')
                            }
                            active={refreshInterval > 0}
                        />
                    </div>
                </div>
            </div>

            {(error || actionError) && (
                <div
                    role="alert"
                    className="flex items-start gap-2 px-4 py-2.5 bg-accent-error/10 border-b border-accent-error/25 text-accent-error text-xs shrink-0"
                >
                    <AlertCircle size={14} className="shrink-0 mt-0.5" />
                    <span className="flex-1 break-words font-mono">{actionError ?? error}</span>
                    <button
                        type="button"
                        onClick={() => {
                            setError(null);
                            setActionError(null);
                        }}
                        aria-label={t('common.close')}
                        className="text-accent-error/80 hover:text-accent-error focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <X size={13} />
                    </button>
                </div>
            )}

            {minDurationError && (
                <div
                    role="alert"
                    className="flex items-center gap-2 px-4 py-1.5 bg-accent-warning/10 border-b border-accent-warning/25 text-accent-warning text-xs shrink-0"
                >
                    <TriangleAlert size={13} className="shrink-0" />
                    <span>{t(MIN_DURATION_ERROR_LABEL_KEYS[minDurationError])}</span>
                </div>
            )}

            <div className="flex-1 overflow-auto min-h-0">
                {!hasLoaded && sessions.length === 0 ? (
                    <div className="flex items-center justify-center h-full gap-2 text-sm text-muted">
                        <Loader2 size={16} className="animate-spin" />
                        <span>{t('serverSessions.loading')}</span>
                    </div>
                ) : visibleSessions.length === 0 ? (
                    <div className="flex items-center justify-center h-full text-sm text-muted">
                        {t('serverSessions.empty')}
                    </div>
                ) : (
                    <table className="w-full text-left border-collapse text-xs">
                        <thead className="sticky top-0 z-10 bg-elevated border-b border-default text-muted">
                            <tr>
                                {(
                                    [
                                        ['id', t('serverSessions.columns.id')],
                                        ['user', t('serverSessions.columns.user')],
                                        ['host', t('serverSessions.columns.host')],
                                        ['database', t('serverSessions.columns.database')],
                                        ['state', t('serverSessions.columns.state')],
                                        ['duration', t('serverSessions.columns.duration')],
                                    ] as Array<[SessionSortKey, string]>
                                ).map(([key, label]) => (
                                    <th
                                        key={key}
                                        className="px-3 py-2 font-medium whitespace-nowrap"
                                    >
                                        <button
                                            type="button"
                                            onClick={() => toggleSort(key)}
                                            className="inline-flex items-center gap-1 hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                        >
                                            <span>{label}</span>
                                            {renderSortIcon(key)}
                                        </button>
                                    </th>
                                ))}
                                <th className="px-3 py-2 font-medium">
                                    {t('serverSessions.columns.statement')}
                                </th>
                                <th className="px-3 py-2 font-medium text-right whitespace-nowrap">
                                    {t('serverSessions.columns.actions')}
                                </th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-default/60">
                            {visibleSessions.map((session) => {
                                const {preview, truncated} = truncateSessionQuery(session.query);
                                const stateLabel = session.state || session.command || '—';
                                return (
                                    <tr
                                        key={session.id}
                                        className={clsx(
                                            'hover:bg-surface-secondary/40 transition-colors',
                                            session.is_current && 'bg-accent-primary/5',
                                        )}
                                    >
                                        <td className="px-3 py-2 font-mono whitespace-nowrap">
                                            <div className="inline-flex items-center gap-1.5">
                                                <span>{session.id}</span>
                                                {session.is_current && (
                                                    <span className="px-1.5 py-0.5 rounded text-[10px] font-sans font-medium bg-accent-primary/15 text-accent border border-accent-primary/30">
                                                        {t('serverSessions.currentBadge')}
                                                    </span>
                                                )}
                                            </div>
                                        </td>
                                        <td className="px-3 py-2 font-mono whitespace-nowrap">
                                            {session.user || '—'}
                                        </td>
                                        <td className="px-3 py-2 font-mono text-secondary whitespace-nowrap">
                                            {session.host || '—'}
                                        </td>
                                        <td className="px-3 py-2 font-mono text-secondary whitespace-nowrap">
                                            {session.database || '—'}
                                        </td>
                                        <td className="px-3 py-2 whitespace-nowrap text-secondary">
                                            {stateLabel}
                                        </td>
                                        <td className="px-3 py-2 font-mono whitespace-nowrap text-secondary">
                                            {formatSessionDuration(session.duration_ms)}
                                        </td>
                                        <td className="px-3 py-2 max-w-md">
                                            {preview ? (
                                                <div className="flex items-center gap-1.5 min-w-0">
                                                    <code className="font-mono text-primary truncate">
                                                        {preview}
                                                    </code>
                                                    {truncated && (
                                                        <button
                                                            type="button"
                                                            onClick={() => openQueryModal(session)}
                                                            title={t(
                                                                'serverSessions.viewFullQuery',
                                                            )}
                                                            aria-label={t(
                                                                'serverSessions.viewFullQuery',
                                                            )}
                                                            className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-accent hover:bg-accent-primary/15 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                        >
                                                            <Eye size={11} />
                                                            <span>
                                                                {t('serverSessions.viewFullQuery')}
                                                            </span>
                                                        </button>
                                                    )}
                                                </div>
                                            ) : (
                                                <span className="text-muted">—</span>
                                            )}
                                        </td>
                                        <td className="px-3 py-2 text-right whitespace-nowrap">
                                            <div className="inline-flex items-center gap-1">
                                                <button
                                                    type="button"
                                                    disabled={readOnly}
                                                    onClick={() =>
                                                        openConfirmModal({
                                                            kind: 'cancel',
                                                            session,
                                                        })
                                                    }
                                                    title={
                                                        readOnly
                                                            ? t('serverSessions.readOnlyBlocked')
                                                            : t('serverSessions.cancelQuery')
                                                    }
                                                    className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs border border-accent-warning/30 bg-accent-warning/10 text-accent-warning hover:bg-accent-warning/20 disabled:opacity-40 disabled:pointer-events-none transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                >
                                                    <Square size={11} />
                                                    <span>{t('serverSessions.cancelQuery')}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    disabled={readOnly}
                                                    onClick={() =>
                                                        openConfirmModal({
                                                            kind: 'terminate',
                                                            session,
                                                        })
                                                    }
                                                    title={
                                                        readOnly
                                                            ? t('serverSessions.readOnlyBlocked')
                                                            : t('serverSessions.terminateSession')
                                                    }
                                                    className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs border border-accent-error/30 bg-accent-error/10 text-accent-error hover:bg-accent-error/20 disabled:opacity-40 disabled:pointer-events-none transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                >
                                                    <XCircle size={11} />
                                                    <span>
                                                        {t('serverSessions.terminateSession')}
                                                    </span>
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </div>

            {inspectedSession && (
                <div
                    role="presentation"
                    onClick={(event) => {
                        if (event.target === event.currentTarget) closeDialogs();
                    }}
                    className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 backdrop-blur-sm p-4"
                >
                    {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape and Tab focus trap belong on the dialog */}
                    <div
                        ref={dialogRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="session-query-modal-title"
                        tabIndex={-1}
                        onKeyDown={handleDialogKeyDown}
                        className="bg-elevated border border-strong rounded-xl shadow-2xl w-full max-w-2xl max-h-[80vh] flex flex-col overflow-hidden"
                    >
                        <div className="flex items-center justify-between px-4 py-3 border-b border-default bg-base">
                            <h3
                                id="session-query-modal-title"
                                className="text-sm font-semibold text-primary"
                            >
                                {t('serverSessions.queryModal.title', {
                                    id: inspectedSession.id,
                                })}
                            </h3>
                            <button
                                type="button"
                                onClick={closeDialogs}
                                aria-label={t('common.close')}
                                className="p-1 rounded text-muted hover:text-primary hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                <X size={16} />
                            </button>
                        </div>
                        <div className="p-4 overflow-auto flex-1 bg-base/40">
                            <pre className="text-xs font-mono text-primary whitespace-pre-wrap break-words">
                                {inspectedSession.query}
                            </pre>
                        </div>
                        <div className="flex justify-end gap-2 px-4 py-3 border-t border-default bg-base/50">
                            <button
                                type="button"
                                onClick={() => void handleCopyQuery(inspectedSession.query ?? '')}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs border border-default bg-elevated hover:bg-surface-secondary text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                <Copy size={13} />
                                <span>{copied ? t('common.copied') : t('common.copy')}</span>
                            </button>
                            <button
                                type="button"
                                onClick={closeDialogs}
                                className="px-3 py-1.5 rounded-lg text-xs text-muted hover:text-primary hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                {t('common.close')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {pendingAction && (
                <div
                    role="presentation"
                    onClick={(event) => {
                        if (event.target === event.currentTarget) closeDialogs();
                    }}
                    className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 backdrop-blur-sm p-4"
                >
                    {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape and Tab focus trap belong on the dialog */}
                    <div
                        ref={dialogRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="session-confirm-modal-title"
                        tabIndex={-1}
                        onKeyDown={handleDialogKeyDown}
                        className="bg-elevated border border-strong rounded-xl shadow-2xl w-full max-w-md overflow-hidden"
                    >
                        <div className="flex items-center gap-3 p-4 border-b border-default bg-base">
                            <div className="p-2 rounded-lg bg-accent-error/20 border border-accent-error/30">
                                <TriangleAlert size={18} className="text-accent-error" />
                            </div>
                            <h3
                                id="session-confirm-modal-title"
                                className="text-sm font-semibold text-primary flex-1"
                            >
                                {pendingAction.kind === 'cancel'
                                    ? t('serverSessions.confirmCancel.title')
                                    : t('serverSessions.confirmTerminate.title')}
                            </h3>
                            <button
                                type="button"
                                disabled={actionBusy}
                                onClick={closeDialogs}
                                aria-label={t('common.close')}
                                className="p-1 rounded text-muted hover:text-primary hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                <X size={16} />
                            </button>
                        </div>
                        <div className="p-4 space-y-3 text-xs text-secondary">
                            <p>
                                {pendingAction.kind === 'cancel'
                                    ? t('serverSessions.confirmCancel.message', {
                                          id: pendingAction.session.id,
                                          user: pendingAction.session.user || '—',
                                      })
                                    : t('serverSessions.confirmTerminate.message', {
                                          id: pendingAction.session.id,
                                          user: pendingAction.session.user || '—',
                                      })}
                            </p>
                            {pendingAction.session.is_current && (
                                <div className="flex items-start gap-2 p-2.5 rounded-lg bg-accent-warning/15 border border-accent-warning/30 text-accent-warning">
                                    <TriangleAlert size={14} className="shrink-0 mt-0.5" />
                                    <span>{t('serverSessions.currentSessionWarning')}</span>
                                </div>
                            )}
                        </div>
                        <div className="flex justify-end gap-2 px-4 py-3 border-t border-default bg-base/50">
                            <button
                                type="button"
                                disabled={actionBusy}
                                onClick={closeDialogs}
                                className="px-3 py-1.5 rounded-lg text-xs text-muted hover:text-primary hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                {t('common.cancel')}
                            </button>
                            <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => void handleConfirmAction()}
                                className={clsx(
                                    'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
                                    pendingAction.kind === 'cancel'
                                        ? 'bg-accent-warning/15 border-accent-warning/30 text-accent-warning hover:bg-accent-warning/25'
                                        : 'bg-accent-error/15 border-accent-error/30 text-accent-error hover:bg-accent-error/25',
                                )}
                            >
                                {actionBusy && <Loader2 size={12} className="animate-spin" />}
                                <span>
                                    {pendingAction.kind === 'cancel'
                                        ? t('serverSessions.cancelQuery')
                                        : t('serverSessions.terminateSession')}
                                </span>
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
