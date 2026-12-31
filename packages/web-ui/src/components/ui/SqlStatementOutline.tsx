import {useEffect, useId, useMemo, useRef, useState, type KeyboardEvent} from 'react';
import {useTranslation} from 'react-i18next';
import {useVirtualizer} from '@tanstack/react-virtual';
import {List, Search, X} from 'lucide-react';
import {filterStatementOutline, type StatementOutlineEntry} from '@/utils/sqlStatementOutline';

const ROW_ESTIMATE = 28;
const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

interface SqlStatementOutlineProps {
    entries: readonly StatementOutlineEntry[];
    /** Index into `entries` of the statement the caret is in; -1 when there is none. */
    currentIndex: number;
    /** Moves the caret. Never runs SQL. */
    onSelect: (entry: StatementOutlineEntry) => void;
    onClose: () => void;
}

/**
 * Outline of the active editor's statements: a filter box over a list that shows
 * each statement's line and a one-line preview. Focus stays in the filter box,
 * which drives the list through `aria-activedescendant`, so typing a filter and
 * moving through the results never leaves the keyboard. The list is virtualised
 * because a dump can hold tens of thousands of statements.
 */
export function SqlStatementOutline({
    entries,
    currentIndex,
    onSelect,
    onClose,
}: SqlStatementOutlineProps) {
    const {t} = useTranslation();
    const listId = useId();
    const panelRef = useRef<HTMLElement>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const [query, setQuery] = useState('');
    const [activeIndex, setActiveIndex] = useState(Math.max(currentIndex, 0));
    const matches = useMemo(() => filterStatementOutline(entries, query), [entries, query]);
    const active = Math.min(activeIndex, matches.length - 1);
    const currentId = entries[currentIndex]?.id;

    // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual exposes non-memoizable methods; they are used only in this component and not passed to memoized children.
    const virtualizer = useVirtualizer({
        count: matches.length,
        getScrollElement: () => listRef.current,
        estimateSize: () => ROW_ESTIMATE,
        overscan: 8,
        initialOffset: Math.max(currentIndex, 0) * ROW_ESTIMATE,
    });

    // The caret moved in the editor: keep its statement in view, unless the user
    // is working in the outline right now.
    const currentRow = matches.findIndex(({id}) => id === currentId);
    useEffect(() => {
        if (currentRow >= 0 && !panelRef.current?.contains(document.activeElement)) {
            virtualizer.scrollToIndex(currentRow);
        }
    }, [currentRow, virtualizer]);

    // A new filter puts the first match on top: scroll there once the filtered
    // list has rendered, so the active option is always one that exists.
    const shownQueryRef = useRef(query);
    useEffect(() => {
        if (shownQueryRef.current === query) return;
        shownQueryRef.current = query;
        if (matches.length > 0) virtualizer.scrollToIndex(0);
    }, [query, matches.length, virtualizer]);

    const changeQuery = (next: string) => {
        setQuery(next);
        setActiveIndex(0);
    };

    const moveTo = (index: number) => {
        setActiveIndex(index);
        virtualizer.scrollToIndex(index);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (matches.length === 0) return;
            moveTo(
                Math.min(
                    Math.max(active + (event.key === 'ArrowDown' ? 1 : -1), 0),
                    matches.length - 1,
                ),
            );
        } else if (event.key === 'Enter') {
            event.preventDefault();
            if (matches[active]) onSelect(matches[active]);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (query) changeQuery('');
            else onClose();
        }
    };

    const title = t('editor.statementOutline.title');

    return (
        <section
            ref={panelRef}
            aria-label={title}
            className="absolute top-16 end-3 bottom-8 z-20 flex w-72 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-lg border border-default bg-elevated shadow-xl"
        >
            <div className="flex items-center gap-1.5 border-b border-default px-3 py-1.5">
                <List size={12} className="text-muted" aria-hidden="true" />
                <span className="flex-1 text-[10px] font-semibold uppercase text-muted">
                    {title}
                </span>
                <button
                    type="button"
                    onClick={onClose}
                    aria-label={t('common.close')}
                    title={t('common.close')}
                    className={`rounded p-0.5 text-muted transition-colors hover:text-primary pointer-coarse:min-h-touch pointer-coarse:min-w-touch ${FOCUS_RING}`}
                >
                    <X size={14} />
                </button>
            </div>
            <div className="relative flex items-center px-3 py-2">
                <Search size={11} className="pointer-events-none absolute start-5 text-muted" />
                <input
                    autoFocus
                    autoCorrect="off"
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    type="text"
                    role="combobox"
                    aria-expanded="true"
                    aria-controls={listId}
                    aria-activedescendant={matches.length > 0 ? `${listId}-${active}` : undefined}
                    aria-label={t('editor.statementOutline.filter')}
                    placeholder={t('editor.statementOutline.filter')}
                    value={query}
                    onChange={(event) => changeQuery(event.target.value)}
                    onKeyDown={handleKeyDown}
                    className={`w-full rounded border border-default bg-surface-secondary py-1 pe-6 ps-6 text-xs text-secondary placeholder:text-muted focus:border-focus/50 focus:outline-none pointer-coarse:min-h-touch ${FOCUS_RING}`}
                />
                {query && (
                    <button
                        type="button"
                        onClick={() => changeQuery('')}
                        aria-label={t('editor.statementOutline.clearFilter')}
                        className={`absolute end-4 rounded p-0.5 text-muted transition-colors hover:text-primary ${FOCUS_RING}`}
                    >
                        <X size={11} />
                    </button>
                )}
            </div>
            {matches.length === 0 ? (
                <div role="status" className="px-3 py-4 text-center text-xs text-muted">
                    {entries.length === 0
                        ? t('editor.statementOutline.empty')
                        : t('editor.statementOutline.noMatches')}
                </div>
            ) : (
                <div
                    ref={listRef}
                    id={listId}
                    role="listbox"
                    className="min-h-0 flex-1 overflow-y-auto"
                >
                    <div className="relative w-full" style={{height: virtualizer.getTotalSize()}}>
                        {virtualizer.getVirtualItems().map((row) => {
                            const entry = matches[row.index];
                            const isCurrent = entry.id === currentId;
                            const isActive = row.index === active;
                            return (
                                // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/interactive-supports-focus -- combobox option: focus stays in the filter box, which drives it with aria-activedescendant and the arrow and Enter keys
                                <div
                                    key={entry.id}
                                    id={`${listId}-${row.index}`}
                                    ref={virtualizer.measureElement}
                                    data-index={row.index}
                                    role="option"
                                    aria-selected={isActive}
                                    aria-current={isCurrent ? 'true' : undefined}
                                    aria-label={`${t('editor.statementOutline.line', {line: entry.line})}: ${entry.preview}`}
                                    title={
                                        isCurrent ? t('editor.statementOutline.current') : undefined
                                    }
                                    onMouseMove={() => setActiveIndex(row.index)}
                                    onClick={() => onSelect(entry)}
                                    style={{transform: `translateY(${row.start}px)`}}
                                    className={`absolute top-0 start-0 flex min-h-7 w-full cursor-pointer items-center gap-2 border-s-2 px-2 py-1 pointer-coarse:min-h-touch ${
                                        isCurrent ? 'border-accent-primary' : 'border-transparent'
                                    } ${isActive ? 'bg-surface-secondary text-primary' : 'text-secondary'}`}
                                >
                                    <span
                                        aria-hidden="true"
                                        className={`w-10 shrink-0 text-end font-mono text-[10px] tabular-nums ${
                                            isCurrent ? 'text-accent' : 'text-muted'
                                        }`}
                                    >
                                        {entry.line}
                                    </span>
                                    <span
                                        aria-hidden="true"
                                        dir="ltr"
                                        className="min-w-0 flex-1 truncate font-mono text-xs"
                                    >
                                        {entry.preview}
                                    </span>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
        </section>
    );
}
