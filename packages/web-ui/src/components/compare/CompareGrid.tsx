import {
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
    type ReactNode,
} from 'react';
import {useTranslation} from 'react-i18next';
import {useVirtualizer} from '@tanstack/react-virtual';
import clsx from 'clsx';
import {Eye, EyeOff, KeyRound} from 'lucide-react';
import type {ComparedColumn, CompareRow, CompareValue} from '@/api/contract';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';
import {freezeKey, hiddenChange, stepRow, type CompareSide} from '@/utils/dataCompare';
import {isTextCompositionKeyEvent} from '@/utils/keyboardEvents';
import {CHECKBOX, KIND_STYLE} from './compareStyles';

const ROW_PX = 28;
const TITLE_PX = 24;
const SCROLL_STEP_PX = 120;
/** The column of the signs and checkboxes (`w-16`), and the line between the halves. */
const LEAD_PX = 64;
const DIVIDER_PX = 2;

interface CompareGridProps {
    columns: ComparedColumn[];
    /** Positions of the columns to show, in order. */
    order: number[];
    widths: number[];
    total: number;
    rowAt: (index: number) => CompareRow | undefined;
    ensureRows: (first: number, last: number) => void;
    titles: Record<CompareSide, string>;
    nullLabel: string;
    /** Columns with sensitive names, and those of them not revealed. */
    masked: ReadonlySet<number>;
    hidden: ReadonlySet<number>;
    onToggleHidden: (index: number) => void;
    current: number | null;
    onCurrent: (index: number) => void;
    onOpen: (index: number) => void;
    /** Checkboxes for the script. Absent when no script can be written. */
    script?: {
        all: ReactNode;
        isSelected: (row: CompareRow) => boolean;
        toggle: (row: CompareRow) => void;
        label: (row: CompareRow) => string;
    };
}

function Cell({
    value,
    width,
    changed,
    hidden,
    nullLabel,
}: {
    value: CompareValue | null | undefined;
    width: number;
    /** What to say of a changed value, which only its color shows. */
    changed: string | undefined;
    hidden: boolean;
    nullLabel: string;
}) {
    return (
        <span
            role="gridcell"
            style={{width}}
            title={hidden ? undefined : value?.text}
            className={clsx(
                'relative shrink-0 truncate border-r border-default px-2 leading-7',
                changed ? 'bg-semantic-modified/20 font-medium text-primary' : 'text-secondary',
            )}
        >
            {hidden ? (
                <span className="tracking-widest">{MASKED_PLACEHOLDER}</span>
            ) : value ? (
                <>
                    {value.text}
                    {value.cut && '…'}
                </>
            ) : (
                // In the color of the cell: muted is too faint on a tint.
                <span className="font-normal italic">{nullLabel}</span>
            )}
            {changed && <span className="sr-only"> ({changed})</span>}
        </span>
    );
}

function totalWidth(shown: number[], widths: number[]): number {
    return shown.reduce((sum, index) => sum + widths[index], 0);
}

/**
 * The differences, the source on the left and the target on the right. Both
 * halves show the same columns and scroll together: `--compare-x` moves them,
 * so a row stays one element and scrolling renders nothing.
 */
export function CompareGrid({
    columns,
    order,
    widths,
    total,
    rowAt,
    ensureRows,
    titles,
    nullLabel,
    masked,
    hidden,
    onToggleHidden,
    current,
    onCurrent,
    onOpen,
    script,
}: CompareGridProps) {
    const {t} = useTranslation();
    const id = useId();
    const rootRef = useRef<HTMLDivElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const barRef = useRef<HTMLDivElement>(null);
    // One half without its scroll bar, and the bar at the bottom.
    const [size, setSize] = useState<{half: number; bar: number} | null>(null);
    useEffect(() => {
        const scroller = scrollRef.current;
        const bar = barRef.current;
        if (!scroller || !bar) return;
        const observer = new ResizeObserver(() =>
            setSize({
                half: Math.floor((scroller.clientWidth - LEAD_PX) / 2) - DIVIDER_PX,
                bar: bar.clientWidth,
            }),
        );
        observer.observe(scroller);
        return () => observer.disconnect();
    }, []);
    // The key stays in sight when the other columns scroll.
    const {
        frozen,
        scrolling,
        widths: fitted,
    } = useMemo(
        () => freezeKey(columns, order, widths, size ? size.half / 2 : Infinity),
        [columns, order, size, widths],
    );
    const visible = Math.max(0, (size?.half ?? 0) - totalWidth(frozen, fitted));
    const hiddenWidth = Math.max(0, totalWidth(scrolling, fitted) - visible);

    // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual exposes non-memoizable methods; this local usage does not pass them to memoized children.
    const virtualizer = useVirtualizer({
        count: total,
        getScrollElement: () => scrollRef.current,
        estimateSize: () => ROW_PX,
        overscan: 12,
        // The header covers the top of the scroll area.
        scrollPaddingEnd: TITLE_PX + ROW_PX,
    });
    const items = virtualizer.getVirtualItems();
    const first = items[0]?.index ?? 0;
    const last = items[items.length - 1]?.index ?? 0;

    useEffect(() => {
        if (total > 0) ensureRows(first, last);
    }, [ensureRows, first, last, total]);

    useEffect(() => {
        const scroller = scrollRef.current;
        if (!scroller || current === null || current >= total) return;
        // Also when the row detail opens and takes room from the grid.
        const observer = new ResizeObserver(() => virtualizer.scrollToIndex(current));
        virtualizer.scrollToIndex(current);
        observer.observe(scroller);
        return () => observer.disconnect();
    }, [current, total, virtualizer]);

    // What differs in the current row may be in a column far to the right.
    const shownRow = useRef<number | null>(null);
    useEffect(() => {
        const bar = barRef.current;
        const row = current === null ? undefined : rowAt(current);
        if (!bar || !size || !row || shownRow.current === current) return;
        shownRow.current = current;
        const left = hiddenChange(row, scrolling, fitted, bar.scrollLeft, visible);
        if (left !== null) bar.scrollLeft = left;
    }, [current, fitted, rowAt, scrolling, size, visible]);

    const scrollSideways = (by: number) => {
        if (barRef.current) barRef.current.scrollLeft += by;
    };

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.target !== event.currentTarget || isTextCompositionKeyEvent(event.nativeEvent)) {
            return;
        }
        const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 0) / ROW_PX) - 1);
        const from = current ?? -1;
        const moves: Record<string, () => number | null> = {
            ArrowDown: () => stepRow(current, 1, total),
            ArrowUp: () => stepRow(current, -1, total),
            PageDown: () => Math.min(total - 1, from + page),
            PageUp: () => Math.max(0, from - page),
            Home: () => 0,
            End: () => total - 1,
        };
        const row = current === null ? undefined : rowAt(current);
        if (moves[event.key] && total > 0) {
            const next = moves[event.key]();
            if (next !== null) onCurrent(next);
        } else if (event.key === 'ArrowRight') scrollSideways(SCROLL_STEP_PX);
        else if (event.key === 'ArrowLeft') scrollSideways(-SCROLL_STEP_PX);
        else if (event.key === 'Enter' && current !== null) onOpen(current);
        else if (event.key === ' ' && row && script) script.toggle(row);
        else return;
        event.preventDefault();
    };

    const half = (cells: (columns: number[]) => ReactNode, className?: string) => (
        <div role="presentation" className={clsx('flex min-w-0 flex-1', className)}>
            <div role="presentation" className="flex shrink-0">
                {cells(frozen)}
            </div>
            <div role="presentation" className="min-w-0 flex-1 overflow-hidden">
                <div
                    role="presentation"
                    className="flex w-max"
                    style={{transform: 'translateX(var(--compare-x))'}}
                >
                    {cells(scrolling)}
                </div>
            </div>
        </div>
    );

    const revealLabel = (index: number) =>
        hidden.has(index) ? t('dataGrid.revealColumn') : t('dataGrid.maskColumn');

    const headers = (side: CompareSide) => (shown: number[]) =>
        shown.map((index) => {
            const column = columns[index];
            return (
                <span
                    key={index}
                    role="columnheader"
                    style={{width: fitted[index]}}
                    title={side === 'source' ? column.sourceType : column.targetType}
                    className={clsx(
                        'flex shrink-0 items-center gap-1 border-r border-default px-2 leading-7',
                        column.ignored && 'opacity-60',
                    )}
                >
                    {column.isKey && (
                        <KeyRound
                            size={11}
                            aria-hidden="true"
                            className="shrink-0 text-semantic-pk"
                        />
                    )}
                    <span className="truncate">
                        {side === 'source' ? column.sourceName : column.targetName}
                    </span>
                    {masked.has(index) && (
                        <button
                            type="button"
                            onClick={() => onToggleHidden(index)}
                            aria-label={revealLabel(index)}
                            title={revealLabel(index)}
                            className="shrink-0 rounded text-muted hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                        >
                            {hidden.has(index) ? <Eye size={13} /> : <EyeOff size={13} />}
                        </button>
                    )}
                </span>
            );
        });

    const cells = (row: CompareRow | undefined, side: CompareSide) => (shown: number[]) => {
        const values = row?.[side];
        if (!row || !values) return null;
        return shown.map((index) => (
            <Cell
                key={index}
                value={values[index]}
                width={fitted[index]}
                changed={row.changed.includes(index) ? t('dataCompare.kind.update') : undefined}
                hidden={hidden.has(index)}
                nullLabel={nullLabel}
            />
        ));
    };

    return (
        <div
            ref={rootRef}
            role="grid"
            tabIndex={0}
            aria-label={t('dataCompare.gridLabel')}
            aria-rowcount={total + 1}
            aria-activedescendant={current === null ? undefined : `${id}-${current}`}
            onKeyDown={onKeyDown}
            onWheel={(event) => {
                const sideways = event.shiftKey ? event.deltaX || event.deltaY : event.deltaX;
                if (sideways) scrollSideways(sideways);
            }}
            style={{'--compare-x': '0px'} as CSSProperties}
            className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-default bg-base text-xs focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
        >
            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
                <div role="rowgroup" className="sticky top-0 z-10 bg-elevated">
                    <div
                        role="presentation"
                        className="flex border-b border-default"
                        style={{height: TITLE_PX}}
                    >
                        <div className="w-16 shrink-0" />
                        {(['source', 'target'] as const).map((side) => (
                            <div
                                key={side}
                                className={clsx(
                                    'min-w-0 flex-1 truncate px-2 py-1 text-[11px] text-muted',
                                    side === 'target' && 'border-l-2 border-strong',
                                )}
                            >
                                <span className="font-semibold uppercase text-secondary">
                                    {t(`dataCompare.${side}`)}
                                </span>{' '}
                                {titles[side]}
                            </div>
                        ))}
                    </div>
                    <div
                        role="row"
                        aria-rowindex={1}
                        style={{height: ROW_PX}}
                        className="flex border-b border-strong font-mono font-semibold text-secondary"
                    >
                        <span
                            role="columnheader"
                            aria-label={t('dataCompare.kindColumn')}
                            className="flex w-16 shrink-0 items-center gap-2 border-r border-default pl-3"
                        >
                            {script?.all}
                        </span>
                        {half(headers('source'))}
                        {half(headers('target'), 'border-l-2 border-strong')}
                    </div>
                </div>
                <div
                    role="rowgroup"
                    className="relative font-mono"
                    style={{height: virtualizer.getTotalSize()}}
                >
                    {items.map((item) => {
                        const row = rowAt(item.index);
                        const style = row && KIND_STYLE[row.kind];
                        return (
                            // The grid itself has the focus and the keys.
                            // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus
                            <div
                                key={item.key}
                                id={`${id}-${item.index}`}
                                role="row"
                                aria-rowindex={item.index + 2}
                                aria-selected={item.index === current}
                                onClick={() => onCurrent(item.index)}
                                onDoubleClick={() => onOpen(item.index)}
                                className={clsx(
                                    'absolute left-0 flex w-full cursor-default border-b border-default/60',
                                    item.index !== current && 'hover:bg-surface-secondary/60',
                                )}
                                style={{height: ROW_PX, transform: `translateY(${item.start}px)`}}
                            >
                                {/* A frame, not a tint: text has to stay readable on top of the others. */}
                                {item.index === current && (
                                    <span
                                        aria-hidden="true"
                                        className="pointer-events-none absolute inset-0 z-10 border-2 border-focus"
                                    />
                                )}
                                <span
                                    role="gridcell"
                                    className="relative flex w-16 shrink-0 items-center gap-2 border-r border-default pl-3"
                                >
                                    {style && (
                                        <>
                                            <span
                                                aria-hidden="true"
                                                className={clsx(
                                                    'absolute inset-y-0 left-0 w-[3px]',
                                                    style.stripe,
                                                )}
                                            />
                                            {script && (
                                                <input
                                                    type="checkbox"
                                                    tabIndex={-1}
                                                    className={CHECKBOX}
                                                    aria-label={script.label(row)}
                                                    checked={script.isSelected(row)}
                                                    onDoubleClick={(event) =>
                                                        event.stopPropagation()
                                                    }
                                                    onChange={() => {
                                                        script.toggle(row);
                                                        // The arrow keys go on from this row.
                                                        rootRef.current?.focus({
                                                            preventScroll: true,
                                                        });
                                                    }}
                                                />
                                            )}
                                            <span className={clsx('font-bold', style.text)}>
                                                <span aria-hidden="true">{style.sign}</span>
                                                <span className="sr-only">
                                                    {t(`dataCompare.kind.${row.kind}`)}
                                                </span>
                                            </span>
                                        </>
                                    )}
                                </span>
                                {half(cells(row, 'source'), clsx(row?.source && style?.row))}
                                {half(
                                    cells(row, 'target'),
                                    clsx('border-l-2 border-strong', row?.target && style?.row),
                                )}
                            </div>
                        );
                    })}
                </div>
            </div>
            <div className="flex shrink-0 border-t border-default bg-elevated">
                <div className="w-16 shrink-0" />
                <div
                    ref={barRef}
                    aria-hidden="true"
                    onScroll={(event) =>
                        rootRef.current?.style.setProperty(
                            '--compare-x',
                            `${-event.currentTarget.scrollLeft}px`,
                        )
                    }
                    className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden"
                >
                    {/* As far past the bar as the columns are past one half. */}
                    <div className="h-px" style={{width: (size?.bar ?? 0) + hiddenWidth}} />
                </div>
            </div>
        </div>
    );
}
