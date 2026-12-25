import '@visactor/vbi-component/styles.css';

import {useCallback, useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {AlertTriangle, Loader2, RotateCcw, TableProperties} from 'lucide-react';
import type {VBIChartBuilder} from '@visactor/vbi';
import {ChartEditor} from '@visactor/vbi-component/chart-editor';
import {useChartPalette} from '@/hooks/useChartPalette';
import {useMaskedColumns} from '@/hooks/useMaskedColumns';
import {useTheme} from '@/hooks/useTheme';
import type {QueryResult, TableColumn} from '@/types/editor';
import {formatChartCount} from '@/utils/resultChart';
import {
    buildDefaultVbiDsl,
    createQueryResultVbiSession,
    getPivotScope,
    getPivotUnavailableReason,
    mapLocaleToVbi,
    reconcileVbiSnapshot,
    type QueryResultVbiSession,
    type ResultPivotSnapshot,
} from '@/utils/resultPivot';
import {
    buildTabularisHostThemeToken,
    registerTabularisVseedTheme,
    resolveTabularisThemeMode,
} from '@/utils/vbiTheme';

export interface ResultPivotProps {
    result: QueryResult;
    /** Saved VBI DSL snapshot for this tab/entry; null means build default PivotTable. */
    snapshot: ResultPivotSnapshot | null;
    onSnapshotChange: (snapshot: ResultPivotSnapshot) => void;
    /** Switches the panel back to the grid (offered from empty states). */
    onShowGrid?: () => void;
    /** A refresh is running: keep the view dimmed instead of blanking it. */
    isRefreshing?: boolean;
    /** Table and connection of the result, for column masking overrides. */
    tableName?: string | null;
    connectionId?: string | null;
    /** SQL column metadata resolved by Tabularis (active table schema or JOIN model). */
    columnMetadata?: readonly TableColumn[];
    /** Normalized SQL statement identity for safe snapshot restoration across different queries. */
    queryKey?: string | null;
    /** Loads every row of a paginated result via Tabularis's native page-size override. */
    onLoadAllRows?: () => void;
}

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

interface ActiveBuilderState {
    readonly result: QueryResult;
    readonly maskedKey: string;
    readonly rowCountLabel: string;
    readonly columnMetadata: readonly TableColumn[] | undefined;
    readonly builder: VBIChartBuilder;
    readonly session: QueryResultVbiSession;
    readonly precisionWarnings: readonly string[];
}

function PivotMessage({
    icon: Icon,
    title,
    hint,
    children,
}: {
    icon: typeof TableProperties;
    title: string;
    hint?: string;
    children?: ReactNode;
}) {
    return (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <Icon size={28} aria-hidden="true" className="text-muted" />
            <p className="text-sm font-medium text-secondary">{title}</p>
            {hint && <p className="text-xs text-muted max-w-md">{hint}</p>}
            {children}
        </div>
    );
}

/**
 * Opt-in VBI Pivot Table & Visual BI Workbench for loaded query results (#1861).
 * Connects loaded `QueryResult` rows into `@visactor/vquery` (`InMemoryQueryAdapter`)
 * via an isolated `VBIConnector` and renders `@visactor/vbi-component`'s `<ChartEditor />`:
 * - Canvas PivotTable + 36 Canvas chart types with lossless encoding transitions
 * - Drag-and-drop Visual Channel Mapping shelves (xAxis, yAxis, dualAxis, color, size, row, column, ...)
 * - Nested AND/OR Tree Filters (`whereFilter` & `havingFilter`) with distinct-value search
 * - Date granularities, statistical aggregations, number formatting, Aggregate vs Detail mode,
 *   row limit, view/edit preview toggle, CSV/PNG export, fullscreen, and Yjs Undo/Redo.
 */
export function ResultPivot({
    result,
    snapshot,
    onSnapshotChange,
    onShowGrid,
    isRefreshing = false,
    tableName,
    connectionId,
    columnMetadata,
    queryKey,
    onLoadAllRows,
}: ResultPivotProps) {
    const {t, i18n} = useTranslation();
    const locale = i18n?.language || 'en';
    const {currentTheme} = useTheme();
    const palette = useChartPalette();
    const maskedColumns = useMaskedColumns(result.columns, tableName, connectionId);

    const maskedKey = useMemo(
        () =>
            Array.from(maskedColumns)
                .sort((a, b) => a - b)
                .join(','),
        [maskedColumns],
    );
    const stableMaskedColumns = useMemo(
        () => new Set(maskedKey ? maskedKey.split(',').map(Number) : []),
        [maskedKey],
    );

    const unavailable = useMemo(
        () => getPivotUnavailableReason(result, stableMaskedColumns),
        [result, stableMaskedColumns],
    );
    const scope = useMemo(
        () => getPivotScope(result, stableMaskedColumns),
        [result, stableMaskedColumns],
    );

    const themeMode = useMemo(() => resolveTabularisThemeMode(currentTheme), [currentTheme]);
    const hostThemeToken = useMemo(
        () => buildTabularisHostThemeToken(currentTheme),
        [currentTheme],
    );
    const vseedThemeKey = useMemo(
        () => registerTabularisVseedTheme(currentTheme, palette),
        [currentTheme, palette],
    );
    const vbiLocale = useMemo(() => mapLocaleToVbi(locale), [locale]);
    const rowCountLabel = t('editor.resultPivot.rowCount');
    const normalizedQueryKey = queryKey?.trim() || undefined;

    const [activeState, setActiveState] = useState<ActiveBuilderState | null>(null);
    const snapshotRef = useRef(snapshot);
    const onSnapshotChangeRef = useRef(onSnapshotChange);
    const queryKeyRef = useRef(normalizedQueryKey);

    useEffect(() => {
        snapshotRef.current = snapshot;
    }, [snapshot]);

    useEffect(() => {
        onSnapshotChangeRef.current = onSnapshotChange;
    }, [onSnapshotChange]);

    useEffect(() => {
        queryKeyRef.current = normalizedQueryKey;
    }, [normalizedQueryKey]);

    useEffect(() => {
        if (unavailable) {
            return;
        }

        const capturedQueryKey = queryKeyRef.current;
        const session = createQueryResultVbiSession(
            result,
            stableMaskedColumns,
            rowCountLabel,
            columnMetadata,
        );
        const initialDsl = reconcileVbiSnapshot(
            snapshotRef.current,
            result,
            session.prepared,
            session.connectorId,
            capturedQueryKey,
        );
        let builder: VBIChartBuilder;
        try {
            builder = session.createChartBuilder(initialDsl);
        } catch {
            builder = session.createChartBuilder(
                buildDefaultVbiDsl(session.prepared, session.connectorId),
            );
        }
        builder.undoManager.clear();

        let disposed = false;

        const unsubscribe = builder.subscribe(({dsl: nextDsl}) => {
            if (disposed) return;
            onSnapshotChangeRef.current({
                dsl: nextDsl,
                columns: result.columns,
                ...(capturedQueryKey ? {queryKey: capturedQueryKey} : {}),
            });
        });

        // Hand off the ready builder asynchronously so React effects never invoke sync setState.
        void Promise.resolve().then(() => {
            if (disposed) return;
            setActiveState({
                result,
                maskedKey,
                rowCountLabel,
                columnMetadata,
                builder,
                session,
                precisionWarnings: session.prepared.precisionWarningColumns,
            });
        });

        return () => {
            disposed = true;
            unsubscribe();
            builder.undoManager.destroy();
            builder.doc.destroy();
            void session.dispose();
        };
    }, [result, stableMaskedColumns, maskedKey, unavailable, rowCountLabel, columnMetadata]);

    // Guard synchronously against ever handing a destroyed builder to <ChartEditor /> across
    // result re-runs, masking changes, metadata updates, or valid -> unavailable -> valid transitions.
    const currentActiveState =
        !unavailable &&
        activeState &&
        activeState.result === result &&
        activeState.maskedKey === maskedKey &&
        activeState.rowCountLabel === rowCountLabel &&
        activeState.columnMetadata === columnMetadata
            ? activeState
            : null;

    const handleReset = useCallback(() => {
        if (!currentActiveState) return;
        const defaults = buildDefaultVbiDsl(
            currentActiveState.session.prepared,
            currentActiveState.session.connectorId,
        );
        currentActiveState.builder.replaceDSL(defaults);
    }, [currentActiveState]);

    if (unavailable) {
        const titleKey =
            unavailable === 'allMasked'
                ? 'editor.resultPivot.emptyAllMaskedTitle'
                : 'editor.resultPivot.emptyNoRowsTitle';
        const hintKey =
            unavailable === 'allMasked' ? 'editor.resultPivot.emptyAllMaskedHint' : undefined;
        return (
            <PivotMessage
                icon={TableProperties}
                title={t(titleKey)}
                hint={hintKey ? t(hintKey) : undefined}
            >
                {onShowGrid && (
                    <button
                        type="button"
                        onClick={onShowGrid}
                        className={clsx(
                            'mt-1 px-2.5 py-1 text-xs rounded border border-strong text-secondary hover:text-primary hover:bg-surface-secondary transition-colors',
                            FOCUS_RING,
                        )}
                    >
                        {t('editor.resultChart.showGrid')}
                    </button>
                )}
            </PivotMessage>
        );
    }

    const precisionWarnings = currentActiveState?.precisionWarnings ?? [];

    return (
        <div
            aria-busy={isRefreshing || undefined}
            className={clsx(
                'flex-1 min-h-0 min-w-0 flex flex-col bg-base transition-opacity duration-200',
                isRefreshing && 'opacity-60 pointer-events-none',
            )}
        >
            {/* Compact Tabularis Scope & Privacy Header */}
            <div className="px-3 py-1 border-b border-default bg-elevated flex flex-wrap items-center gap-2 text-[11px] text-secondary shrink-0">
                <span className="font-mono">
                    {t('editor.resultPivot.scopeLoaded', {
                        count: formatChartCount(scope.loaded, locale),
                    })}
                </span>
                {scope.hasMore && (
                    <span className="px-1.5 py-0.5 rounded bg-accent-warning/15 text-accent-warning border border-accent-warning/40 text-[10px] font-medium">
                        {t('editor.resultChart.scopeMore')}
                    </span>
                )}
                {scope.hasMore && onLoadAllRows && (
                    <button
                        type="button"
                        onClick={onLoadAllRows}
                        disabled={isRefreshing}
                        title={t('pagination.allRowsHint')}
                        className={clsx(
                            'px-2 py-0.5 rounded border border-strong bg-base text-accent enabled:hover:bg-surface-secondary transition-colors text-[10px] font-medium disabled:opacity-50 disabled:cursor-not-allowed',
                            FOCUS_RING,
                        )}
                    >
                        {t('editor.resultPivot.loadAllRows')}
                    </button>
                )}
                {scope.maskedColumns > 0 && (
                    <span className="px-1.5 py-0.5 rounded bg-surface-secondary border border-default text-secondary text-[10px]">
                        {t('editor.resultPivot.maskedExcluded', {count: scope.maskedColumns})}
                    </span>
                )}
                {precisionWarnings.length > 0 && (
                    <span
                        title={t('editor.resultPivot.precisionWarningHint', {
                            columns: precisionWarnings.join(', '),
                        })}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-accent-warning/15 text-accent-warning border border-accent-warning/40 text-[10px]"
                    >
                        <AlertTriangle size={11} aria-hidden="true" />
                        <span>{t('editor.resultPivot.precisionWarning')}</span>
                    </span>
                )}
                <button
                    type="button"
                    onClick={handleReset}
                    disabled={!currentActiveState}
                    aria-label={t('editor.resultPivot.reset')}
                    title={t('editor.resultPivot.reset')}
                    className={clsx(
                        'ml-auto inline-flex items-center gap-1 px-2 py-0.5 rounded border border-default bg-base text-secondary enabled:hover:text-primary enabled:hover:bg-surface-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
                        FOCUS_RING,
                    )}
                >
                    <RotateCcw size={11} aria-hidden="true" />
                    <span>{t('editor.resultPivot.reset')}</span>
                </button>
            </div>

            {/* Flagship VBI Visual Workbench: PivotTable + 36 Charts + Channel Shelves + Nested AND/OR Tree Filters */}
            <div className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
                {currentActiveState ? (
                    <ChartEditor
                        key={currentActiveState.session.connectorId}
                        builder={currentActiveState.builder}
                        border={false}
                        hideTheme
                        hideLocale
                        theme={themeMode}
                        chartTheme={vseedThemeKey}
                        themeToken={hostThemeToken}
                        locale={vbiLocale}
                        defaultMode="edit"
                        className="flex-1 min-h-0 min-w-0"
                    />
                ) : (
                    <div
                        className="flex-1 min-h-0 flex items-center justify-center text-muted"
                        aria-busy="true"
                    >
                        <Loader2
                            size={20}
                            aria-hidden="true"
                            className="motion-safe:animate-spin"
                        />
                    </div>
                )}
            </div>
        </div>
    );
}
