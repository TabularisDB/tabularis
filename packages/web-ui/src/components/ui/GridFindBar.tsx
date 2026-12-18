import {
    useContext,
    useEffect,
    useId,
    useRef,
    useState,
    type KeyboardEvent,
    type MouseEvent,
    type RefObject,
} from 'react';
import {Select} from '@/components/ui/Select';
import {useTranslation} from 'react-i18next';
import {
    CaseSensitive,
    ChevronDown,
    ChevronUp,
    Info,
    Regex,
    Search,
    WholeWord,
    X,
} from 'lucide-react';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import type {GridFindMode} from '@/hooks/useGridFind';
import {isTextCompositionKeyEvent} from '@/utils/keyboardEvents';

interface GridFindBarProps {
    inputRef: RefObject<HTMLInputElement | null>;
    query: string;
    mode: GridFindMode;
    invalidPattern: boolean;
    matchCount: number;
    /** Zero-based position of the current match, -1 without matches. */
    currentIndex: number;
    /** True when the result has more rows than the grid has loaded. */
    hasUnloadedRows: boolean;
    loadedRowCount: number;
    /** Rows in the whole result, when known. */
    totalRowCount?: number | null;
    onQueryChange: (query: string) => void;
    onModeOptionChange: (option: keyof GridFindMode, value: boolean) => void;
    onReplace: (replacement: string, all: boolean) => {replaced: number; skipped: number};
    onNext: () => void;
    onPrevious: () => void;
    onClose: () => void;
}

const FOCUS_CLASS =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';
const ICON_BUTTON_CLASS = `shrink-0 p-1 rounded text-secondary hover:text-primary hover:bg-surface-hover transition-colors disabled:opacity-40 ${FOCUS_CLASS}`;
const FIELD_CLASS = `min-w-0 rounded border border-default bg-base px-2 py-1 text-xs text-primary ${FOCUS_CLASS}`;
/** Keeps focus in the search field when a bar button is clicked, so typing and Enter keep working. */
const keepFieldFocus = (event: MouseEvent) => event.preventDefault();

/**
 * The data grid's find bar (#1298): searches the loaded rows, shows the
 * current position and moves between matches. Opens with focus in its field.
 */
export function GridFindBar({
    inputRef,
    query,
    mode,
    invalidPattern,
    matchCount,
    currentIndex,
    hasUnloadedRows,
    loadedRowCount,
    totalRowCount,
    onQueryChange,
    onModeOptionChange,
    onReplace,
    onNext,
    onPrevious,
    onClose,
}: GridFindBarProps) {
    const {t} = useTranslation();
    const keybindings = useContext(KeybindingsContext);
    const scopeId = useId();
    const replacementInputRef = useRef<HTMLInputElement>(null);
    const [showReplace, setShowReplace] = useState(false);
    const [replacement, setReplacement] = useState('');
    const [summary, setSummary] = useState<{replaced: number; skipped: number} | null>(null);
    const matchOptions = [
        {option: 'caseSensitive', label: 'dataGrid.find.matchCase', Icon: CaseSensitive},
        {option: 'wholeCell', label: 'dataGrid.find.wholeCell', Icon: WholeWord},
        {option: 'regex', label: 'dataGrid.find.regex', Icon: Regex},
    ] as const;

    useEffect(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
    }, [inputRef]);

    const hasQuery = query !== '';
    const hasMatches = matchCount > 0;
    const position = hasMatches
        ? t('dataGrid.find.position', {
              current: (currentIndex + 1).toLocaleString(),
              total: matchCount.toLocaleString(),
          })
        : '';
    const noMatchMessage = t(
        invalidPattern ? 'dataGrid.find.invalidRegex' : 'dataGrid.find.noResults',
    );
    const replacementSummary =
        showReplace && summary
            ? t('dataGrid.find.replaceSummary', {
                  replaced: summary.replaced.toLocaleString(),
                  skipped: summary.skipped.toLocaleString(),
              })
            : '';
    const announcement =
        replacementSummary ||
        (!hasQuery
            ? ''
            : hasMatches
              ? t('dataGrid.find.announcement', {
                    current: (currentIndex + 1).toLocaleString(),
                    total: matchCount.toLocaleString(),
                })
              : noMatchMessage);
    const scope =
        totalRowCount != null
            ? t('dataGrid.find.loadedRowsOfTotal', {
                  loaded: loadedRowCount.toLocaleString(),
                  total: totalRowCount.toLocaleString(),
              })
            : t('dataGrid.find.loadedRowsOnly', {loaded: loadedRowCount.toLocaleString()});
    const showScope = hasUnloadedRows || showReplace;
    const updateOption = (option: keyof GridFindMode, value: boolean) => {
        setSummary(null);
        onModeOptionChange(option, value);
    };
    const replace = (all: boolean) => {
        if (hasMatches) setSummary(onReplace(replacement, all));
    };

    const navigate = (previous: boolean) => {
        setSummary(null);
        if (previous) onPrevious();
        else onNext();
    };

    // Escape and the find shortcut work from every control of the bar; Enter
    // and Shift+Enter move between matches from the field.
    const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (isTextCompositionKeyEvent(event.nativeEvent)) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
        } else if (keybindings?.matchesShortcut(event.nativeEvent, 'find_in_grid')) {
            event.preventDefault();
            inputRef.current?.focus();
            inputRef.current?.select();
        } else if (event.key === 'Enter' && event.currentTarget === inputRef.current) {
            event.preventDefault();
            navigate(event.shiftKey);
        } else if (event.key === 'Enter' && event.currentTarget === replacementInputRef.current) {
            event.preventDefault();
            replace(false);
        }
    };

    return (
        <div
            role="search"
            aria-label={t('dataGrid.find.label')}
            className="shrink-0 mb-1 rounded border border-default bg-elevated px-1"
        >
            <div className="flex flex-wrap items-center gap-1 min-h-9 py-1">
                <div
                    className={`flex flex-1 items-center gap-1.5 min-w-36 max-w-xs h-7 pl-2 pr-0.5 bg-base border rounded transition-colors ${
                        hasQuery && !hasMatches
                            ? 'border-accent-error/60 focus-within:border-accent-error'
                            : 'border-default focus-within:border-focus'
                    }`}
                >
                    <Search size={13} className="text-muted shrink-0" aria-hidden="true" />
                    <input
                        ref={inputRef}
                        type="text"
                        role="searchbox"
                        aria-label={t('dataGrid.find.label')}
                        aria-describedby={showScope ? `${scopeId}-scope` : undefined}
                        aria-invalid={invalidPattern || undefined}
                        aria-errormessage={invalidPattern ? `${scopeId}-error` : undefined}
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        spellCheck={false}
                        value={query}
                        onChange={(event) => {
                            setSummary(null);
                            onQueryChange(event.target.value);
                        }}
                        onKeyDown={handleKeyDown}
                        placeholder={t('dataGrid.find.label')}
                        className="flex-1 min-w-0 bg-transparent border-none outline-none text-xs text-primary placeholder:text-muted"
                    />
                    {matchOptions.map(({option, label, Icon}) => (
                        <button
                            key={option}
                            type="button"
                            aria-pressed={mode[option]}
                            aria-label={t(label)}
                            title={t(label)}
                            onMouseDown={keepFieldFocus}
                            onClick={() => updateOption(option, !mode[option])}
                            onKeyDown={handleKeyDown}
                            className={`shrink-0 p-0.5 rounded border transition-colors ${FOCUS_CLASS} ${
                                mode[option]
                                    ? 'bg-accent-primary border-accent-primary text-inverse'
                                    : 'border-transparent text-muted hover:text-primary hover:bg-surface-hover'
                            }`}
                        >
                            <Icon size={14} aria-hidden="true" />
                        </button>
                    ))}
                </div>
                <span
                    id={invalidPattern ? `${scopeId}-error` : undefined}
                    aria-hidden={invalidPattern ? undefined : true}
                    className={`shrink-0 min-w-20 px-1.5 text-center text-xs tabular-nums whitespace-nowrap ${
                        hasQuery && !hasMatches ? 'text-accent-error' : 'text-secondary'
                    }`}
                >
                    {hasQuery && !hasMatches ? noMatchMessage : position}
                </span>
                <span role="status" className="sr-only">
                    {announcement}
                </span>
                <button
                    type="button"
                    aria-label={t('dataGrid.find.previous')}
                    title={`${t('dataGrid.find.previous')} (Shift+Enter)`}
                    disabled={!hasMatches}
                    onMouseDown={keepFieldFocus}
                    onClick={() => navigate(true)}
                    onKeyDown={handleKeyDown}
                    className={ICON_BUTTON_CLASS}
                >
                    <ChevronUp size={14} aria-hidden="true" />
                </button>
                <button
                    type="button"
                    aria-label={t('dataGrid.find.next')}
                    title={`${t('dataGrid.find.next')} (Enter)`}
                    disabled={!hasMatches}
                    onMouseDown={keepFieldFocus}
                    onClick={() => navigate(false)}
                    onKeyDown={handleKeyDown}
                    className={ICON_BUTTON_CLASS}
                >
                    <ChevronDown size={14} aria-hidden="true" />
                </button>
                <div className="flex items-center gap-1 text-xs text-secondary">
                    <label htmlFor={`${scopeId}-columns`}>{t('dataGrid.find.scope')}</label>
                    <Select
                        id={`${scopeId}-columns`}
                        ariaLabel={t('dataGrid.find.scope')}
                        variant="toolbar"
                        value={mode.selectedColumnsOnly ? 'selected' : 'all'}
                        onChange={(value) =>
                            updateOption('selectedColumnsOnly', value === 'selected')
                        }
                        onTriggerKeyDown={handleKeyDown}
                        options={['all', 'selected']}
                        labels={{
                            all: t('dataGrid.find.allColumns'),
                            selected: t('dataGrid.find.selectedColumns'),
                        }}
                        triggerClassName="text-primary"
                    />
                </div>
                <button
                    type="button"
                    aria-expanded={showReplace}
                    aria-controls={`${scopeId}-replace`}
                    onClick={() => {
                        setShowReplace(!showReplace);
                        setSummary(null);
                    }}
                    onKeyDown={handleKeyDown}
                    className={`${ICON_BUTTON_CLASS} text-xs`}
                >
                    {t('dataGrid.find.replaceOptions')}
                </button>
                <div className="ml-auto flex items-center gap-1 min-w-0 pl-2">
                    {showScope && (
                        <span
                            id={`${scopeId}-scope`}
                            title={t(
                                showReplace
                                    ? 'dataGrid.find.replaceLoadedRowsHint'
                                    : 'dataGrid.find.loadedRowsHint',
                            )}
                            className="flex items-center gap-1 min-w-0 text-[11px] text-muted"
                        >
                            <Info size={12} className="shrink-0" aria-hidden="true" />
                            <span className="truncate">{scope}</span>
                        </span>
                    )}
                    <button
                        type="button"
                        aria-label={t('dataGrid.find.close')}
                        title={`${t('dataGrid.find.close')} (Esc)`}
                        onClick={onClose}
                        onKeyDown={handleKeyDown}
                        className={ICON_BUTTON_CLASS}
                    >
                        <X size={14} aria-hidden="true" />
                    </button>
                </div>
            </div>
            <div id={`${scopeId}-replace`} hidden={!showReplace}>
                {showReplace && (
                    <div className="flex flex-wrap items-center gap-1 pb-1">
                        <label className="flex items-center gap-1 text-xs text-secondary">
                            {t('dataGrid.find.replacement')}
                            <input
                                ref={replacementInputRef}
                                type="text"
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                value={replacement}
                                aria-describedby={`${scopeId}-scope`}
                                onChange={(event) => {
                                    setSummary(null);
                                    setReplacement(event.target.value);
                                }}
                                onKeyDown={handleKeyDown}
                                className={FIELD_CLASS}
                            />
                        </label>
                        <button
                            type="button"
                            disabled={!hasMatches}
                            onMouseDown={keepFieldFocus}
                            onClick={() => replace(false)}
                            onKeyDown={handleKeyDown}
                            className={`${ICON_BUTTON_CLASS} text-xs`}
                        >
                            {t('dataGrid.find.replaceCurrent')}
                        </button>
                        <button
                            type="button"
                            disabled={!hasMatches}
                            onMouseDown={keepFieldFocus}
                            onClick={() => replace(true)}
                            onKeyDown={handleKeyDown}
                            className={`${ICON_BUTTON_CLASS} text-xs`}
                        >
                            {t('dataGrid.find.replaceAll')}
                        </button>
                        <span aria-hidden="true" className="px-1 text-xs text-secondary">
                            {replacementSummary}
                        </span>
                    </div>
                )}
            </div>
        </div>
    );
}
