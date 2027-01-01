import clsx from 'clsx';
import {useTranslation} from 'react-i18next';
import type {Ref} from 'react';
import {CheckCircle2} from 'lucide-react';
import type {DataGridCommandTarget} from './DataGrid';
import {OrderedDataGrid} from './OrderedDataGrid';
import {ErrorDisplay} from './ErrorDisplay';
import {PaginationControls} from './PaginationControls';
import {LazyResultChart} from './LazyResultChart';
import {LazyResultMap} from './LazyResultMap';
import {useRevealRow} from '@/hooks/useRevealRow';
import {ResultViewToggle} from './ResultViewToggle';
import {HiddenColumnsIndicator} from './HiddenColumnsIndicator';
import {useResultChartState} from '@/hooks/useResultChartState';
import {useHiddenColumns} from '@/hooks/useHiddenColumns';
import {useColumnOrder} from '@/hooks/useColumnOrder';
import {useDateTimeColumns} from '@/hooks/useDateTimeColumns';
import {formatDuration, formatTimingTooltip} from '@/utils/formatTime';
import {useSettings} from '@/hooks/useSettings';
import {useTimingLabels} from '@/hooks/useTimingLabels';
import {getStackedGridHeight} from '@/utils/multiResult';
import type {QueryResultEntry} from '@/types/editor';
import type {CopyFormat} from '@/utils/clipboard';

interface ResultEntryContentProps {
    entry: QueryResultEntry;
    connectionId: string | null;
    copyFormat: CopyFormat;
    csvDelimiter: string;
    csvIncludeHeaders: boolean;
    onPageChange: (page: number) => void;
    onCopyAllRows?: () => void;
    compact?: boolean;
    commandTargetRef?: Ref<DataGridCommandTarget>;
    initialScrollTop?: number;
    onScrollTopChange?: (scrollTop: number) => void;
    /** Offer the Grid | Chart toggle in the status bar (non-compact only). */
    allowChart?: boolean;
    /** Height of a grid row for the row density setting; sizes the compact grid. */
    rowHeight?: number;
}

export function ResultEntryContent({
    entry,
    connectionId,
    copyFormat,
    csvDelimiter,
    csvIncludeHeaders,
    onPageChange,
    onCopyAllRows,
    compact,
    commandTargetRef,
    initialScrollTop,
    onScrollTopChange,
    allowChart = false,
    rowHeight,
}: ResultEntryContentProps) {
    const {t} = useTranslation();
    const {settings} = useSettings();
    const timingLabels = useTimingLabels();
    const chartEnabled = allowChart && !compact;
    const chartState = useResultChartState(chartEnabled ? entry.id : null);
    const {request: revealRow, reveal: revealGridRow, clear: clearRevealRow} = useRevealRow();
    // Shared by id with the stacked view's header, which shows the indicator there.
    const hiddenColumns = useHiddenColumns(entry.id, entry.result?.columns ?? []);
    const columnOrder = useColumnOrder(entry.id, entry.result?.columns ?? []);
    const dateTimeColumns = useDateTimeColumns(entry.id, entry.result?.columns ?? []);

    if (entry.isLoading) {
        if (compact) {
            return (
                <div className="flex items-center gap-2 px-3 py-4 text-muted text-xs">
                    <div className="w-3 h-3 border-2 border-surface-secondary border-t-accent-primary rounded-full animate-spin" />
                    <span>{t('editor.executingQuery')}</span>
                </div>
            );
        }
        return (
            <div className="flex flex-col items-center justify-center h-full text-muted">
                <div className="w-12 h-12 border-4 border-surface-secondary border-t-accent-primary rounded-full animate-spin mb-4" />
                <p className="text-sm">{t('editor.executingQuery')}</p>
            </div>
        );
    }

    if (entry.error) {
        return (
            <div className={compact ? 'max-h-[150px] overflow-auto' : undefined}>
                <ErrorDisplay error={entry.error} t={t} />
            </div>
        );
    }

    if (!entry.result) {
        if (compact) return null;
        return (
            <div className="flex items-center justify-center h-full text-surface-tertiary text-sm">
                {t('editor.executePrompt')}
            </div>
        );
    }

    const timingTooltip = entry.result
        ? (formatTimingTooltip(
              {
                  serverTimeMs: entry.result.server_time_ms,
                  fetchTimeMs: entry.result.fetch_time_ms,
                  totalTimeMs: entry.executionTime,
              },
              timingLabels,
          ) ?? undefined)
        : undefined;

    // A statement that returns no result set (INSERT/UPDATE/DELETE/DDL such as
    // CREATE/ALTER/DROP VIEW) still succeeded — surface that explicitly instead
    // of an empty grid with a misleading "0 rows retrieved" header.
    if (entry.result.columns.length === 0) {
        const affected = entry.result.affected_rows ?? 0;
        const time =
            entry.executionTime !== null ? (
                <span className="text-muted font-mono" title={timingTooltip}>
                    ({formatDuration(entry.executionTime)})
                </span>
            ) : null;

        if (compact) {
            return (
                <div className="flex items-center gap-2 px-3 py-3 text-xs">
                    <CheckCircle2 size={14} className="text-accent-success shrink-0" />
                    <span className="text-primary">{t('editor.queryExecuted')}</span>
                    {affected > 0 && (
                        <span className="text-secondary">
                            {t('editor.rowsAffected', {count: affected})}
                        </span>
                    )}
                    {time}
                </div>
            );
        }

        return (
            <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 text-center px-4">
                <CheckCircle2 size={32} className="text-accent-success" />
                <p className="text-sm font-medium text-primary">{t('editor.queryExecuted')}</p>
                <p className="text-xs text-secondary flex items-center gap-2">
                    {affected > 0 && <span>{t('editor.rowsAffected', {count: affected})}</span>}
                    {time}
                </p>
            </div>
        );
    }

    if (compact) {
        const gridHeight = getStackedGridHeight(entry.result.rows.length, undefined, rowHeight);
        return (
            <div style={{height: gridHeight}} className="min-w-0 max-w-full overflow-hidden">
                <OrderedDataGrid
                    ref={commandTargetRef}
                    key={`${entry.id}-${entry.result.rows.length}`}
                    columns={entry.result.columns}
                    data={entry.result.rows}
                    tableName={null}
                    pkColumns={null}
                    connectionId={connectionId}
                    selectedRows={new Set()}
                    onSelectionChange={() => {}}
                    copyFormat={copyFormat}
                    csvDelimiter={csvDelimiter}
                    csvIncludeHeaders={csvIncludeHeaders}
                    readonly={true}
                    totalRows={entry.result.pagination?.total_rows}
                    hasMore={entry.result.pagination?.has_more}
                    initialScrollTop={initialScrollTop}
                    onScrollTopChange={onScrollTopChange}
                    onCopyAllRows={onCopyAllRows}
                    hiddenColumns={hiddenColumns.hidden}
                    onHiddenColumnsChange={hiddenColumns.setHidden}
                    columnOrder={columnOrder.order}
                    onColumnOrderChange={columnOrder.setOrder}
                    dateTimeColumns={dateTimeColumns.dateTime}
                    onDateTimeColumnsChange={dateTimeColumns.setDateTime}
                />
            </div>
        );
    }

    return (
        <div className="flex-1 min-h-0 min-w-0 flex flex-col">
            {/* Status bar — a size container so it can shed detail in narrow panes */}
            <div
                className={clsx(
                    '@container p-2 bg-elevated text-xs text-secondary border-default flex flex-wrap justify-between items-center gap-2 shrink-0',
                    settings.resultToolbarPosition === 'bottom'
                        ? 'order-last border-t'
                        : 'border-b',
                )}
            >
                <div className="flex items-center gap-2 @[480px]:gap-4 min-w-0">
                    <span className="truncate whitespace-nowrap">
                        {t('editor.rowsRetrieved', {
                            count: entry.result.rows.length,
                        })}
                        {entry.result.columns.length > 0 && (
                            <span className="hidden @[400px]:inline text-muted">
                                {' · '}
                                {t('editor.columnsCount', {
                                    count: entry.result.columns.length,
                                })}
                            </span>
                        )}{' '}
                        {entry.executionTime !== null && (
                            <span
                                className="hidden @[400px]:inline text-muted ml-2 font-mono"
                                title={timingTooltip}
                            >
                                ({formatDuration(entry.executionTime)})
                            </span>
                        )}
                    </span>
                    {!(chartEnabled && chartState.view !== 'grid') && (
                        <HiddenColumnsIndicator
                            columns={entry.result.columns}
                            hidden={hiddenColumns.hidden}
                            onChange={hiddenColumns.setHidden}
                        />
                    )}
                    {entry.snapshot && entry.result.truncated && (
                        <span
                            className="px-2 py-0.5 bg-accent-warning/15 text-accent-warning rounded text-[10px] font-semibold uppercase tracking-wide border border-accent-warning/50 whitespace-nowrap shrink-0"
                            title={t('editor.batchSnapshotTruncatedHint')}
                        >
                            {t('editor.batchSnapshotTruncated', {
                                count: entry.snapshot.rows.length,
                            })}
                        </span>
                    )}
                    {entry.result.pagination?.has_more && (
                        <span className="px-2 py-0.5 bg-accent-warning/15 text-accent-warning rounded text-[10px] font-semibold uppercase tracking-wide border border-accent-warning/50 whitespace-nowrap shrink-0">
                            {t('editor.autoPaginated')}
                        </span>
                    )}
                </div>
                {chartEnabled && (
                    <ResultViewToggle
                        className="ml-auto"
                        view={chartState.view}
                        onChange={chartState.setView}
                    />
                )}
                {entry.result.pagination && (
                    <PaginationControls
                        pagination={entry.result.pagination}
                        isLoading={entry.isLoading}
                        onPageChange={onPageChange}
                    />
                )}
            </div>
            {chartEnabled && chartState.view === 'map' ? (
                <LazyResultMap
                    result={entry.result}
                    columns={chartState.mapColumns}
                    onColumnsChange={chartState.setMapColumns}
                    onShowRow={(rowIndex) => {
                        chartState.setView('grid');
                        revealGridRow(rowIndex);
                    }}
                    onShowGrid={() => chartState.setView('grid')}
                    connectionId={connectionId}
                />
            ) : chartEnabled && chartState.view === 'chart' ? (
                <LazyResultChart
                    result={entry.result}
                    config={chartState.config}
                    onConfigChange={chartState.setConfig}
                    onShowGrid={() => chartState.setView('grid')}
                    connectionId={connectionId}
                />
            ) : (
                <div className="flex-1 min-h-0 overflow-hidden">
                    <OrderedDataGrid
                        ref={commandTargetRef}
                        revealRowRequest={revealRow}
                        onRevealRowHandled={clearRevealRow}
                        key={`${entry.id}-${entry.result.rows.length}`}
                        columns={entry.result.columns}
                        data={entry.result.rows}
                        tableName={null}
                        pkColumns={null}
                        connectionId={connectionId}
                        selectedRows={new Set()}
                        onSelectionChange={() => {}}
                        copyFormat={copyFormat}
                        csvDelimiter={csvDelimiter}
                        csvIncludeHeaders={csvIncludeHeaders}
                        readonly={true}
                        totalRows={entry.result.pagination?.total_rows}
                        hasMore={entry.result.pagination?.has_more}
                        initialScrollTop={initialScrollTop}
                        onScrollTopChange={onScrollTopChange}
                        onCopyAllRows={onCopyAllRows}
                        hiddenColumns={hiddenColumns.hidden}
                        onHiddenColumnsChange={hiddenColumns.setHidden}
                        columnOrder={columnOrder.order}
                        onColumnOrderChange={columnOrder.setOrder}
                        dateTimeColumns={dateTimeColumns.dateTime}
                        onDateTimeColumnsChange={dateTimeColumns.setDateTime}
                    />
                </div>
            )}
        </div>
    );
}
