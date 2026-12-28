import {useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent} from 'react';
import {useTranslation} from 'react-i18next';
import {ChevronDown, ChevronUp, Info, KeyRound, X} from 'lucide-react';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import type {DuplicateKeys} from '@/hooks/useDuplicateKeys';

interface DuplicateKeysBarProps {
    duplicateKeys: DuplicateKeys;
    columns: readonly string[];
    /** A key value as the grid shows it. */
    formatValue: (rowIndex: number, colIndex: number) => string;
    loadedRowCount: number;
    /** Rows in the whole result, when known. */
    totalRowCount?: number | null;
    onClose: () => void;
    /** The find shortcut, pressed in the bar: Find replaces the check. */
    onFind: () => void;
}

const FOCUS_CLASS =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';
const ICON_BUTTON_CLASS = `shrink-0 p-1 rounded text-secondary hover:text-primary hover:bg-surface-hover transition-colors disabled:opacity-40 ${FOCUS_CLASS}`;

/**
 * The bar of the duplicate key check (#1864): names the key columns, counts
 * the repeated keys among the loaded rows and moves between their rows.
 * Opens with focus on its first button; Escape closes it.
 */
export function DuplicateKeysBar({
    duplicateKeys,
    columns,
    formatValue,
    loadedRowCount,
    totalRowCount,
    onClose,
    onFind,
}: DuplicateKeysBarProps) {
    const {t} = useTranslation();
    const keybindings = useContext(KeybindingsContext);
    const previousRef = useRef<HTMLButtonElement>(null);
    const nextRef = useRef<HTMLButtonElement>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    const {keyColumns, maskedKeyColumns, report, occurrences, currentIndex, currentMatch} =
        duplicateKeys;
    const hasOccurrences = occurrences.length > 0;

    // The grid mounts a new bar for each check, so this is read once, when it starts.
    const [focusNext] = useState(hasOccurrences);
    // Focus lands on Next, or on Close when there is nothing to move to.
    useEffect(() => {
        (focusNext ? nextRef : closeRef).current?.focus();
    }, [focusNext]);
    // Deleting the last repeated key disables Previous and Next. Focus on one of them would
    // fall to the page, out of reach of Escape, so it moves to Close before that happens.
    useLayoutEffect(() => {
        const active = document.activeElement;
        if (!hasOccurrences && (active === previousRef.current || active === nextRef.current)) {
            closeRef.current?.focus();
        }
    }, [hasOccurrences]);

    // Columns are told apart by position when the result repeats a name.
    const columnLabel = (colIndex: number) =>
        columns.filter((name) => name === columns[colIndex]).length > 1
            ? t('dataGrid.duplicateKeys.columnAt', {
                  name: columns[colIndex],
                  position: colIndex + 1,
              })
            : columns[colIndex];
    const keyLabel = keyColumns.map(columnLabel).join(', ');

    let summary: string;
    if (maskedKeyColumns.length > 0) {
        summary = t('dataGrid.duplicateKeys.masked', {
            columns: maskedKeyColumns.map(columnLabel).join(', '),
        });
    } else if (!report || report.groups.length === 0) {
        summary = t('dataGrid.duplicateKeys.none');
    } else {
        summary = t('dataGrid.duplicateKeys.summary', {
            groups: report.groups.length.toLocaleString(),
            rows: report.rowCount.toLocaleString(),
        });
    }

    const groupIndex =
        report && currentMatch
            ? report.groups.findIndex((group) => group.rows.includes(currentMatch.rowIndex))
            : -1;
    const group = groupIndex >= 0 ? report!.groups[groupIndex] : null;
    const groupText = group
        ? t('dataGrid.duplicateKeys.group', {
              group: (groupIndex + 1).toLocaleString(),
              groups: report!.groups.length.toLocaleString(),
              values: keyColumns.map((colIndex) => formatValue(group.rows[0], colIndex)).join(', '),
              rows: group.rows.map((rowIndex) => (rowIndex + 1).toLocaleString()).join(', '),
          })
        : '';
    const announcement =
        group && currentMatch
            ? t('dataGrid.duplicateKeys.announcement', {
                  row: (currentMatch.rowIndex + 1).toLocaleString(),
                  group: (groupIndex + 1).toLocaleString(),
                  groups: report!.groups.length.toLocaleString(),
              })
            : summary;
    const scope =
        totalRowCount != null
            ? t('dataGrid.find.loadedRowsOfTotal', {
                  loaded: loadedRowCount.toLocaleString(),
                  total: totalRowCount.toLocaleString(),
              })
            : t('dataGrid.find.loadedRowsOnly', {loaded: loadedRowCount.toLocaleString()});

    // The bar sits beside the grid, so the grid's own shortcut handler never sees these keys.
    const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
        } else if (keybindings?.matchesShortcut(event.nativeEvent, 'find_in_grid')) {
            event.preventDefault();
            event.stopPropagation();
            onFind();
        }
    };

    return (
        <div
            role="search"
            aria-label={t('dataGrid.duplicateKeys.label')}
            className="shrink-0 mb-1 rounded border border-default bg-elevated px-1"
        >
            <div className="flex flex-wrap items-center gap-1 min-h-9 py-1 text-xs">
                <KeyRound size={13} className="ml-1 text-muted shrink-0" aria-hidden="true" />
                <span className="shrink-0 text-secondary">{t('dataGrid.duplicateKeys.key')}</span>
                <span
                    className="min-w-0 max-w-xs truncate text-primary font-medium"
                    title={keyLabel}
                >
                    {keyLabel}
                </span>
                <span
                    className={`shrink-0 px-1.5 tabular-nums whitespace-nowrap ${
                        maskedKeyColumns.length > 0 ? 'text-accent-error' : 'text-secondary'
                    }`}
                >
                    {summary}
                </span>
                <span role="status" className="sr-only">
                    {announcement}
                </span>
                <button
                    ref={previousRef}
                    type="button"
                    aria-label={t('dataGrid.duplicateKeys.previous')}
                    title={t('dataGrid.duplicateKeys.previous')}
                    disabled={!hasOccurrences}
                    onClick={duplicateKeys.goToPrevious}
                    onKeyDown={handleKeyDown}
                    className={ICON_BUTTON_CLASS}
                >
                    <ChevronUp size={14} aria-hidden="true" />
                </button>
                <button
                    ref={nextRef}
                    type="button"
                    aria-label={t('dataGrid.duplicateKeys.next')}
                    title={t('dataGrid.duplicateKeys.next')}
                    disabled={!hasOccurrences}
                    onClick={duplicateKeys.goToNext}
                    onKeyDown={handleKeyDown}
                    className={ICON_BUTTON_CLASS}
                >
                    <ChevronDown size={14} aria-hidden="true" />
                </button>
                {hasOccurrences && (
                    <span className="shrink-0 px-1 text-secondary tabular-nums whitespace-nowrap">
                        {currentIndex >= 0
                            ? t('dataGrid.find.position', {
                                  current: (currentIndex + 1).toLocaleString(),
                                  total: occurrences.length.toLocaleString(),
                              })
                            : null}
                    </span>
                )}
                <div className="ml-auto flex items-center gap-1 min-w-0 pl-2">
                    <span className="flex items-center gap-1 min-w-0 text-[11px] text-muted">
                        <Info size={12} className="shrink-0" aria-hidden="true" />
                        <span className="truncate">{scope}</span>
                    </span>
                    <button
                        ref={closeRef}
                        type="button"
                        aria-label={t('dataGrid.duplicateKeys.close')}
                        title={t('dataGrid.duplicateKeys.close')}
                        onClick={onClose}
                        onKeyDown={handleKeyDown}
                        className={ICON_BUTTON_CLASS}
                    >
                        <X size={14} aria-hidden="true" />
                    </button>
                </div>
            </div>
            {groupText && (
                <p className="pb-1 px-1 text-xs text-secondary truncate" title={groupText}>
                    {groupText}
                </p>
            )}
        </div>
    );
}
