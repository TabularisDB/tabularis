import {useDeferredValue, useEffect, useMemo, useState, type MouseEvent} from 'react';
import {useTranslation} from 'react-i18next';
import {ChevronDown, ChevronUp, Copy, WrapText, X} from 'lucide-react';
import {useMediaQuery} from '@/hooks/useMediaQuery';
import {useRightSidebarResize} from '@/hooks/useRightSidebarResize';
import {UI_STATE_KEYS} from '@/utils/uiStateStore';
import {
    CELL_VALUE_FORMATS,
    detectCellValueFormat,
    formatCellValueForView,
    isViewableCellValue,
    type CellValueFormat,
} from '@/utils/cellValueView';
import {CellCodeEditor} from './CellCodeEditor';
import {Select} from './Select';

export interface ViewedCell {
    colName: string;
    rowIndex: number;
    /** `undefined` when the cell has nothing to show, for example because it is masked. */
    value: unknown;
}

interface CellValuePanelProps {
    /** The focused cell of the grid; the panel follows it. */
    cell: ViewedCell | null;
    rowCount: number;
    onStep: (delta: 1 | -1) => void;
    /** Gives the keyboard focus back to the grid. Must be stable. */
    onFocusGrid: () => void;
    onCopy: (text: string) => void;
    onClose: () => void;
}

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';
const ICON_BUTTON = `p-1 rounded text-secondary hover:text-primary disabled:opacity-30 ${FOCUS_RING}`;

const ignoreChange = () => {};

/** Read-only view of the focused cell, formatted as JSON or XML. It never writes the value back. */
export function CellValuePanel({
    cell,
    rowCount,
    onStep,
    onFocusGrid,
    onCopy,
    onClose,
}: CellValuePanelProps) {
    const {t} = useTranslation();
    const {width, startResize} = useRightSidebarResize(UI_STATE_KEYS.valuePanelWidth);
    // Like the right sidebar: a phone has no room for both, a split pane still docks it.
    const compact = useMediaQuery('(max-width: 640px)');
    const [chosenFormat, setChosenFormat] = useState<CellValueFormat | 'auto'>('auto');
    const [wrapLines, setWrapLines] = useState(true);
    // Holding an arrow key moves through many cells: large values format after the grid moved.
    // The header waits with the value, so both always belong to the same row.
    const shownCell = useDeferredValue(cell);
    const value = shownCell?.value;
    const format = useMemo(
        () => (chosenFormat === 'auto' ? detectCellValueFormat(value) : chosenFormat),
        [value, chosenFormat],
    );
    const view = useMemo(
        () => (isViewableCellValue(value) ? formatCellValueForView(value, format) : null),
        [value, format],
    );

    // The arrow keys go on stepping through the rows after a format is chosen or a button clicked.
    useEffect(() => onFocusGrid(), [chosenFormat, onFocusGrid]);
    const keepGridFocus = (event: MouseEvent) => {
        event.preventDefault();
        onFocusGrid();
    };

    return (
        <aside
            aria-label={t('contextMenu.viewValue')}
            className={`flex flex-col bg-elevated text-xs ${
                compact
                    ? 'absolute inset-0 z-40'
                    : 'relative shrink-0 max-w-[60%] border-l border-strong'
            }`}
            style={compact ? undefined : {width}}
        >
            {!compact && (
                <button
                    type="button"
                    tabIndex={-1}
                    onMouseDown={startResize}
                    aria-label={t('cellValueView.resize')}
                    className="absolute inset-y-0 -left-1 w-2 cursor-col-resize hover:bg-accent-primary/60 z-10"
                />
            )}
            <div className="flex items-center gap-1 px-3 py-2 border-b border-default bg-base">
                <h2 className="min-w-0 flex-1 truncate font-mono text-sm text-primary">
                    {shownCell?.colName}{' '}
                    {shownCell && (
                        <span className="text-xs text-muted">
                            {t('rowEditor.subtitle', {row: shownCell.rowIndex + 1})}
                        </span>
                    )}
                </h2>
                <button
                    type="button"
                    onMouseDown={keepGridFocus}
                    onClick={() => onStep(-1)}
                    disabled={!cell || cell.rowIndex === 0}
                    aria-label={t('cellValueView.previousRow')}
                    title={t('cellValueView.previousRow')}
                    className={ICON_BUTTON}
                >
                    <ChevronUp size={16} />
                </button>
                <button
                    type="button"
                    onMouseDown={keepGridFocus}
                    onClick={() => onStep(1)}
                    disabled={!cell || cell.rowIndex >= rowCount - 1}
                    aria-label={t('cellValueView.nextRow')}
                    title={t('cellValueView.nextRow')}
                    className={ICON_BUTTON}
                >
                    <ChevronDown size={16} />
                </button>
                <button
                    type="button"
                    onClick={onClose}
                    aria-label={t('common.close')}
                    className={ICON_BUTTON}
                >
                    <X size={16} />
                </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-default">
                <Select
                    variant="compact"
                    value={chosenFormat}
                    onChange={(next) => setChosenFormat(next as CellValueFormat | 'auto')}
                    ariaLabel={t('cellValueView.format')}
                    searchable={false}
                    options={['auto', ...CELL_VALUE_FORMATS]}
                    labels={{
                        auto: t('cellValueView.auto'),
                        json: 'JSON',
                        xml: 'XML',
                        text: t('cellValueView.text'),
                    }}
                    className="w-28 shrink-0"
                />
                <button
                    type="button"
                    onMouseDown={keepGridFocus}
                    onClick={() => setWrapLines((wrap) => !wrap)}
                    aria-pressed={wrapLines}
                    className={`px-2 py-1 rounded border transition-colors flex items-center gap-1 ${
                        wrapLines
                            ? 'bg-accent-primary/30 text-accent border-accent-primary/50'
                            : 'bg-surface-secondary text-secondary border-default hover:bg-surface-tertiary'
                    } ${FOCUS_RING}`}
                >
                    <WrapText size={12} />
                    {t('textViewer.wrapLines')}
                </button>
                <button
                    type="button"
                    onMouseDown={keepGridFocus}
                    onClick={() => view && onCopy(view.text)}
                    disabled={!view}
                    className={`px-2 py-1 rounded border border-default bg-surface-secondary text-secondary hover:bg-surface-tertiary transition-colors flex items-center gap-1 disabled:opacity-30 ${FOCUS_RING}`}
                >
                    <Copy size={12} />
                    {t('common.copy')}
                </button>
                <span role="status" className="text-accent-warning">
                    {view &&
                        !view.isValid &&
                        t(
                            format === 'xml'
                                ? 'cellValueView.invalidXml'
                                : 'cellValueView.invalidJson',
                        )}
                </span>
            </div>
            <div className="flex-1 min-h-0">
                {view ? (
                    <CellCodeEditor
                        language={format === 'text' || !view.isValid ? 'plaintext' : format}
                        value={view.text}
                        onChange={ignoreChange}
                        readOnly
                        wrapLines={wrapLines}
                    />
                ) : (
                    <p className="p-4 text-muted">{t('cellValueView.empty')}</p>
                )}
            </div>
        </aside>
    );
}
