import {useCallback, useEffect, useMemo, useRef, useState, type RefObject} from 'react';
import {
    buildGridFindIndex,
    compileGridFindPattern,
    findMatchIndexFrom,
    getRevealScrollDelta,
    groupMatchesByRow,
    searchGridFindIndex,
    stepMatchIndex,
    type GridCellPosition,
    type GridFindOptions,
} from '@/utils/gridFind';

const NO_MATCHES: readonly GridCellPosition[] = [];
const NO_COLUMNS: ReadonlySet<number> = new Set();

export type GridFindMode = Required<GridFindOptions> & {selectedColumnsOnly: boolean};
const DEFAULT_MODE: GridFindMode = {
    caseSensitive: false,
    wholeCell: false,
    regex: false,
    selectedColumnsOnly: false,
};

interface UseGridFindOptions {
    /** Rows in the grid's row model (loaded rows plus pending insertions). */
    rowCount: number;
    /** Searchable text of each cell of a row (see getFindRowTexts); a new function re-runs the search. */
    getRowTexts: (rowIndex: number) => ReadonlyArray<string | null>;
    selectedColumns?: ReadonlySet<number>;
    /** The grid's scroll container. */
    scrollElementRef: RefObject<HTMLElement | null>;
    /** Scrolls a row to the middle of the viewport, which also mounts it in the virtualized body. */
    scrollToRow: (rowIndex: number) => void;
    /**
     * Scrolls a match into view in place of the row-based reveal, for layouts
     * where rows aren't table rows (the transposed grid, #561). Returns a
     * function that cancels any pending scroll.
     */
    revealMatch?: (match: GridCellPosition) => () => void;
}

export interface GridFind {
    isOpen: boolean;
    query: string;
    mode: GridFindMode;
    pattern: RegExp | null;
    invalidPattern: boolean;
    matches: readonly GridCellPosition[];
    matchCount: number;
    /** Zero-based position of the current match among all matches, -1 without matches. */
    currentIndex: number;
    currentMatch: GridCellPosition | null;
    /** Matched column indices by row index. */
    matchesByRow: ReadonlyMap<number, ReadonlySet<number>>;
    inputRef: RefObject<HTMLInputElement | null>;
    /** Opens the bar searching from `anchor`, or focuses its field when it is already open. */
    open: (anchor: GridCellPosition | null) => void;
    /** Closes the bar and clears the highlight; returns the match it was on. */
    close: () => GridCellPosition | null;
    setQuery: (query: string) => void;
    setModeOption: (option: keyof GridFindMode, value: boolean) => void;
    goToNext: () => void;
    goToPrevious: () => void;
}

/**
 * Scrolls a cell into view in a virtualized grid: the row through the
 * virtualizer when it is not fully visible below the sticky header, then the
 * column once the row is mounted, clear of the sticky row numbers and frozen
 * columns. Returns a function that cancels the pending column scroll.
 */
function revealCell(
    scrollElement: HTMLElement,
    {rowIndex, colIndex}: GridCellPosition,
    scrollToRow: (rowIndex: number) => void,
): () => void {
    const view = scrollElement.getBoundingClientRect();
    const header = scrollElement.querySelector('thead');
    const headerHeight =
        header && getComputedStyle(header).position === 'sticky'
            ? header.getBoundingClientRect().height
            : 0;
    const row = scrollElement
        .querySelector(`tr[data-row-index="${rowIndex}"]`)
        ?.getBoundingClientRect();
    if (
        !row ||
        getRevealScrollDelta(
            row.top,
            row.bottom,
            view.top + headerHeight,
            view.top + scrollElement.clientHeight,
        ) !== 0
    ) {
        scrollToRow(rowIndex);
    }

    const frame = requestAnimationFrame(() => {
        const cell = scrollElement.querySelector<HTMLTableCellElement>(
            `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
        );
        // The frozen prefix uses the same padding as keyboard navigation.
        if (!cell || cell.style.left !== '') return;
        const {left: viewLeft} = scrollElement.getBoundingClientRect();
        const padding = parseFloat(scrollElement.style.scrollPaddingLeft);
        const gutter = scrollElement.querySelector('thead th:first-child');
        const visibleLeft = Number.isFinite(padding)
            ? viewLeft + padding
            : gutter && getComputedStyle(gutter).position === 'sticky'
              ? gutter.getBoundingClientRect().right
              : viewLeft;
        const rect = cell.getBoundingClientRect();
        const delta = getRevealScrollDelta(
            rect.left,
            rect.right,
            visibleLeft,
            viewLeft + scrollElement.clientWidth,
        );
        if (delta !== 0) scrollElement.scrollLeft += delta;
    });
    return () => cancelAnimationFrame(frame);
}

/**
 * State of the data grid's find bar (#1298). Matches are derived from the loaded
 * rows, so they follow refreshes and pending edits; the grid only scrolls when
 * the user searches or moves between matches.
 */
export function useGridFind({
    rowCount,
    getRowTexts,
    selectedColumns = NO_COLUMNS,
    scrollElementRef,
    scrollToRow,
    revealMatch,
}: UseGridFindOptions): GridFind {
    const [isOpen, setIsOpen] = useState(false);
    const [query, setQueryValue] = useState('');
    const [mode, setMode] = useState(DEFAULT_MODE);
    // Where the search continues from: the focused cell when the bar opened,
    // then the match the user moved to. The current match is the first match
    // at or after it.
    const [cursor, setCursor] = useState<GridCellPosition | null>(null);
    // Bumped by every search and move. Scrolling on these requests instead of
    // on every change of the current match keeps a refresh or a pending edit
    // from pulling the grid back to the match.
    const [revealRequest, setRevealRequest] = useState(0);
    const handledRevealRef = useRef(0);
    const cancelRevealRef = useRef<(() => void) | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    const index = useMemo(
        () => (isOpen ? buildGridFindIndex(rowCount, getRowTexts) : null),
        [isOpen, rowCount, getRowTexts],
    );
    const {caseSensitive, wholeCell, regex, selectedColumnsOnly} = mode;
    const {pattern, invalid} = useMemo(
        () => compileGridFindPattern(query, {caseSensitive, wholeCell, regex}),
        [query, caseSensitive, wholeCell, regex],
    );
    const columnScope = selectedColumnsOnly ? selectedColumns : undefined;
    const matches = useMemo(
        () => (index && pattern ? searchGridFindIndex(index, pattern, columnScope) : NO_MATCHES),
        [index, pattern, columnScope],
    );
    const matchesByRow = useMemo(() => groupMatchesByRow(matches), [matches]);
    const currentIndex = findMatchIndexFrom(matches, cursor);
    const currentMatch = currentIndex >= 0 ? matches[currentIndex] : null;

    useEffect(() => {
        if (revealRequest === handledRevealRef.current) return;
        handledRevealRef.current = revealRequest;
        const scrollElement = scrollElementRef.current;
        if (!currentMatch || !scrollElement) return;
        cancelRevealRef.current?.();
        cancelRevealRef.current = revealMatch
            ? revealMatch(currentMatch)
            : revealCell(scrollElement, currentMatch, scrollToRow);
    }, [revealRequest, currentMatch, scrollElementRef, scrollToRow, revealMatch]);

    useEffect(() => () => cancelRevealRef.current?.(), []);

    const open = useCallback(
        (anchor: GridCellPosition | null) => {
            if (isOpen) {
                inputRef.current?.focus();
                inputRef.current?.select();
                return;
            }
            setIsOpen(true);
            setCursor(anchor);
            setRevealRequest((request) => request + 1);
        },
        [isOpen],
    );

    const close = useCallback(() => {
        setIsOpen(false);
        return currentMatch;
    }, [currentMatch]);

    const setQuery = useCallback((next: string) => {
        setQueryValue(next);
        setRevealRequest((request) => request + 1);
    }, []);

    const setModeOption = useCallback((option: keyof GridFindMode, value: boolean) => {
        setMode((previous) => ({...previous, [option]: value}));
        setRevealRequest((request) => request + 1);
    }, []);

    const goTo = useCallback(
        (direction: 1 | -1) => {
            const next = stepMatchIndex(currentIndex, matches.length, direction);
            if (next < 0) return;
            setCursor(matches[next]);
            setRevealRequest((request) => request + 1);
        },
        [currentIndex, matches],
    );
    const goToNext = useCallback(() => goTo(1), [goTo]);
    const goToPrevious = useCallback(() => goTo(-1), [goTo]);

    return {
        isOpen,
        query,
        mode,
        pattern,
        invalidPattern: invalid,
        matches,
        matchCount: matches.length,
        currentIndex,
        currentMatch,
        matchesByRow,
        inputRef,
        open,
        close,
        setQuery,
        setModeOption,
        goToNext,
        goToPrevious,
    };
}
