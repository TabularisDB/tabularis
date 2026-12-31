import {useState, useRef, useEffect, useCallback, type Ref} from 'react';
import {useTranslation} from 'react-i18next';
import {
    Loader2,
    XCircle,
    Database,
    Code2,
    ChevronDown,
    ChevronRight,
    Pencil,
    Play,
    Sparkles,
    X,
} from 'lucide-react';
import clsx from 'clsx';
import {ResultEntryContent} from './ResultEntryContent';
import {HiddenColumnsIndicator} from './HiddenColumnsIndicator';
import type {DataGridCommandTarget} from './DataGrid';
import {PaginationControls} from './PaginationControls';
import {ResizeHandle} from '@/components/notebook/ResizeHandle';
import {formatDuration, formatTimingTooltip} from '@/utils/formatTime';
import {useTimingLabels} from '@/hooks/useTimingLabels';
import {useHiddenColumns} from '@/hooks/useHiddenColumns';
import {onActivationKey} from '@/utils/keyboardEvents';
import {getEntryDisplayLabel, getStackedGridHeight} from '@/utils/multiResult';
import type {QueryResultEntry} from '@/types/editor';
import type {CopyFormat} from '@/utils/clipboard';

interface StackedResultItemProps {
    entry: QueryResultEntry;
    connectionId: string | null;
    copyFormat: CopyFormat;
    csvDelimiter: string;
    csvIncludeHeaders: boolean;
    collapsed: boolean;
    aiEnabled: boolean;
    aiRenaming: boolean;
    onToggleCollapse: () => void;
    onPageChange: (page: number) => void;
    onCopyAllRows: () => void;
    onRename: (label: string) => void;
    onRerun: () => void;
    onAiRename: () => void;
    onClose: () => void;
    commandTargetRef?: Ref<DataGridCommandTarget>;
    initialScrollTop?: number;
    onScrollTopChange?: (scrollTop: number) => void;
    /** Height of a grid row for the row density setting; sizes the stacked grid. */
    rowHeight?: number;
}

export function StackedResultItem({
    entry,
    connectionId,
    copyFormat,
    csvDelimiter,
    csvIncludeHeaders,
    collapsed,
    aiEnabled,
    aiRenaming,
    onToggleCollapse,
    onPageChange,
    onCopyAllRows,
    onRename,
    onRerun,
    onAiRename,
    onClose,
    commandTargetRef,
    initialScrollTop,
    onScrollTopChange,
    rowHeight,
}: StackedResultItemProps) {
    const {t} = useTranslation();
    const [queryExpanded, setQueryExpanded] = useState(false);
    const [isEditing, setIsEditing] = useState(false);
    const displayLabel = getEntryDisplayLabel(entry, t('editor.multiResult.queryPrefix'));
    const [editValue, setEditValue] = useState('');
    const inputRef = useRef<HTMLInputElement>(null);

    const rowCount = entry.result?.rows.length ?? 0;
    // The grid below hides them; the header shows how many (#1299).
    const hiddenColumns = useHiddenColumns(entry.id, entry.result?.columns ?? []);
    const autoHeight = entry.result ? getStackedGridHeight(rowCount, undefined, rowHeight) : 120;
    const [userHeight, setUserHeight] = useState<number | null>(null);
    const gridHeight = userHeight ?? autoHeight;

    const handleResize = useCallback((h: number) => {
        setUserHeight(h);
    }, []);

    useEffect(() => {
        if (isEditing) {
            inputRef.current?.focus();
            inputRef.current?.select();
        }
    }, [isEditing]);

    const startEditing = () => {
        setEditValue(entry.label || displayLabel);
        setIsEditing(true);
    };

    const commitEdit = () => {
        const trimmed = editValue.trim();
        if (trimmed && trimmed !== displayLabel) {
            onRename(trimmed);
        }
        setIsEditing(false);
    };

    const timingLabels = useTimingLabels();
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

    const hasResult = !entry.isLoading && !entry.error && entry.result;

    return (
        <div className="border-b border-default">
            {/* Header — clickable collapse + label + actions */}
            <div
                role="button"
                tabIndex={0}
                aria-expanded={!collapsed}
                className={clsx(
                    '@container flex items-center gap-2 px-3 py-1.5 text-xs select-none group cursor-pointer',
                    'bg-elevated hover:bg-surface-secondary transition-colors',
                    'focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                    collapsed && 'border-b-0',
                )}
                onClick={(e) => {
                    if (isEditing) return;
                    if ((e.target as HTMLElement).closest('button, input')) return;
                    onToggleCollapse();
                }}
                onKeyDown={onActivationKey(() => {
                    if (!isEditing) onToggleCollapse();
                })}
                onAuxClick={(e) => {
                    if (e.button === 1) {
                        e.preventDefault();
                        onClose();
                    }
                }}
            >
                {/* Collapse chevron */}
                <span className="shrink-0 text-muted">
                    {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                </span>

                {/* Status icon */}
                {entry.isLoading ? (
                    <Loader2 size={12} className="animate-spin text-accent shrink-0" />
                ) : entry.error ? (
                    <XCircle size={12} className="text-accent-error shrink-0" />
                ) : (
                    <Database size={12} className="text-accent-success shrink-0" />
                )}

                {/* Editable label */}
                {isEditing ? (
                    <input
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        spellCheck={false}
                        ref={inputRef}
                        value={editValue}
                        onChange={(e) => setEditValue(e.target.value)}
                        onBlur={commitEdit}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') commitEdit();
                            if (e.key === 'Escape') setIsEditing(false);
                            e.stopPropagation();
                        }}
                        onClick={(e) => e.stopPropagation()}
                        className="bg-transparent border-b border-accent-primary text-primary text-xs font-medium outline-none px-0 min-w-[80px]"
                    />
                ) : (
                    <span
                        className="font-medium text-primary shrink-0"
                        onDoubleClick={(e) => {
                            e.stopPropagation();
                            startEditing();
                        }}
                    >
                        {displayLabel}
                    </span>
                )}

                {/* Rename button */}
                {!isEditing && (
                    <button
                        onClick={(e) => {
                            e.stopPropagation();
                            startEditing();
                        }}
                        className="p-0.5 rounded-sm hover:bg-surface-secondary text-muted hover:text-primary shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                        title={t('editor.multiResult.rename')}
                    >
                        <Pencil size={10} />
                    </button>
                )}

                {/* AI rename button */}
                {aiEnabled && !isEditing && !entry.isLoading && (
                    <button
                        onClick={(e) => {
                            e.stopPropagation();
                            onAiRename();
                        }}
                        disabled={aiRenaming}
                        className="p-0.5 rounded-sm hover:bg-surface-secondary shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity disabled:opacity-50"
                        title={
                            aiRenaming
                                ? t('editor.multiResult.generatingName')
                                : t('editor.multiResult.aiGenerateName')
                        }
                    >
                        {aiRenaming ? (
                            <Loader2 size={10} className="animate-spin text-muted" />
                        ) : (
                            <Sparkles size={10} className="text-accent-secondary" />
                        )}
                    </button>
                )}

                {/* Rerun button */}
                {!entry.isLoading && (
                    <button
                        onClick={(e) => {
                            e.stopPropagation();
                            onRerun();
                        }}
                        className="p-0.5 rounded-sm hover:bg-surface-secondary text-muted hover:text-primary shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                        title={t('editor.multiResult.rerun')}
                    >
                        <Play size={10} fill="currentColor" />
                    </button>
                )}

                {/* Close button */}
                <button
                    onClick={(e) => {
                        e.stopPropagation();
                        onClose();
                    }}
                    className="p-0.5 rounded-sm hover:bg-surface-secondary text-muted hover:text-primary shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                    title={t('editor.multiResult.close')}
                >
                    <X size={12} />
                </button>

                {/* Spacer */}
                <div className="flex-1" />

                {/* Inline summary when collapsed or always */}
                {hasResult && (
                    <div className="flex items-center gap-2 min-w-0">
                        {!collapsed && (
                            <HiddenColumnsIndicator
                                columns={entry.result!.columns}
                                hidden={hiddenColumns.hidden}
                                onChange={hiddenColumns.setHidden}
                            />
                        )}
                        {entry.result!.pagination?.has_more && (
                            <span className="px-1.5 py-0.5 bg-accent-warning/15 text-accent-warning rounded text-[10px] font-semibold uppercase tracking-wide border border-accent-warning/50 whitespace-nowrap shrink-0">
                                {t('editor.autoPaginated')}
                            </span>
                        )}
                        <span className="text-muted text-[11px] truncate whitespace-nowrap">
                            {t('editor.rowsRetrieved', {count: entry.result!.rows.length})}
                            {entry.result!.columns.length > 0 && (
                                <span className="hidden @[400px]:inline">
                                    {' · '}
                                    {t('editor.columnsCount', {
                                        count: entry.result!.columns.length,
                                    })}
                                </span>
                            )}
                            {entry.executionTime !== null && (
                                <bdi
                                    className="hidden @[400px]:inline font-mono ms-1"
                                    title={timingTooltip}
                                >
                                    ({formatDuration(entry.executionTime)})
                                </bdi>
                            )}
                        </span>
                        {entry.result!.pagination && (
                            <PaginationControls
                                pagination={entry.result!.pagination}
                                isLoading={entry.isLoading}
                                onPageChange={onPageChange}
                            />
                        )}
                    </div>
                )}

                {/* Error indicator in header when collapsed */}
                {collapsed && entry.error && (
                    <span
                        dir="auto"
                        className="text-accent-error text-[11px] truncate max-w-[300px]"
                    >
                        {entry.error.split('\n')[0]}
                    </span>
                )}
            </div>

            {/* Collapsible body */}
            {!collapsed && (
                <>
                    {/* Query preview — collapsible */}
                    {entry.query && (
                        <button
                            type="button"
                            aria-expanded={queryExpanded}
                            className="w-full text-start bg-surface-secondary border-b border-default px-3 py-1 flex items-start gap-2 cursor-pointer select-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                            onClick={() => setQueryExpanded((v) => !v)}
                        >
                            <Code2
                                size={12}
                                aria-hidden="true"
                                className="text-muted shrink-0 mt-0.5"
                            />
                            <span
                                dir="ltr"
                                className={clsx(
                                    'flex-1 text-[11px] font-mono text-secondary whitespace-pre-wrap break-all m-0',
                                    queryExpanded ? 'block' : 'line-clamp-1',
                                )}
                            >
                                {entry.query.trim()}
                            </span>
                            <span
                                aria-hidden="true"
                                className="text-muted hover:text-primary shrink-0 mt-0.5"
                            >
                                {queryExpanded ? (
                                    <ChevronDown size={12} className="rotate-180" />
                                ) : (
                                    <ChevronDown size={12} />
                                )}
                            </span>
                        </button>
                    )}

                    {/* Result content */}
                    {entry.isLoading ? (
                        <div className="flex items-center gap-2 px-3 py-4 text-muted text-xs">
                            <div className="w-3 h-3 border-2 border-surface-secondary border-t-accent-primary rounded-full animate-spin" />
                            <span>{t('editor.executingQuery')}</span>
                        </div>
                    ) : entry.error ? (
                        <div className="max-h-[150px] overflow-auto">
                            <ResultEntryContent
                                commandTargetRef={commandTargetRef}
                                entry={entry}
                                connectionId={connectionId}
                                copyFormat={copyFormat}
                                csvDelimiter={csvDelimiter}
                                csvIncludeHeaders={csvIncludeHeaders}
                                onPageChange={onPageChange}
                                compact
                            />
                        </div>
                    ) : entry.result ? (
                        <>
                            <div style={{height: gridHeight}} className="overflow-hidden">
                                <ResultEntryContent
                                    commandTargetRef={commandTargetRef}
                                    entry={entry}
                                    connectionId={connectionId}
                                    copyFormat={copyFormat}
                                    csvDelimiter={csvDelimiter}
                                    csvIncludeHeaders={csvIncludeHeaders}
                                    onPageChange={onPageChange}
                                    initialScrollTop={initialScrollTop}
                                    onScrollTopChange={onScrollTopChange}
                                    onCopyAllRows={onCopyAllRows}
                                    rowHeight={rowHeight}
                                    compact
                                />
                            </div>
                            <ResizeHandle onResize={handleResize} minHeight={70} maxHeight={800} />
                        </>
                    ) : null}
                </>
            )}
        </div>
    );
}
