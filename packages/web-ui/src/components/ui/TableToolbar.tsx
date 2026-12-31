import React, {useState, useRef, useCallback, useEffect, useId} from 'react';
import {useTranslation} from 'react-i18next';
import {
    Filter,
    ArrowUpDown,
    ListFilter,
    Plus,
    SlidersHorizontal,
    X,
    RefreshCw,
    RotateCcw,
} from 'lucide-react';
import type {AutoRefreshInterval, TableColumn} from '@/types/editor';
import {AUTO_REFRESH_INTERVALS, normalizeAutoRefreshInterval} from '@/utils/autoRefresh';
import {
    filterColumnSuggestions,
    getCurrentWordPrefix,
    replaceCurrentWord,
    buildStructuredFilterClause,
    buildSingleFilterClause,
    supportsMatchCaseToggle,
    isFilterComplete,
    createEmptyFilter,
    buildDistinctValuesQuery,
    buildValuePickerWhere,
    parseDistinctValues,
} from '@/utils/filterBar';
import type {StructuredFilter, FilterCombinator, DistinctValue} from '@/utils/filterBar';
import {formatSqlIdentifier} from '@/utils/identifiers';
import {flattenPastedFilter, formatSortClause, insertIntoInput} from '@/utils/tableToolbar';
import {FilterRow} from './FilterRow';
import {FilterHistoryPopover} from './FilterHistoryPopover';
import {StyledSelect} from './StyledSelect';
import {SlotAnchor} from './SlotAnchor';
import {useDatabase} from '@/hooks/useDatabase';
import {useFilterPresets} from '@/hooks/useFilterPresets';
import {useToast} from '@/hooks/useToast';
import {
    canSaveFilterPreset,
    filtersFromPreset,
    getFilterPresetErrorMessage,
    isFilterPresetLimitReached,
    type FilterPreset,
} from '@/utils/filterPresets';
import {reconcileStructuredFilters} from '@/utils/tableLayout';
import {toErrorMessage} from '@/utils/errors';
import {FilterPresetsMenu} from './FilterPresetsMenu';
import {FilterPresetNameModal} from '@/components/modals/FilterPresetNameModal';
import {ConfirmModal} from '@/components/modals/ConfirmModal';

export interface ToolbarStructuredFilters {
    filters: StructuredFilter[];
    combinator: FilterCombinator;
}

interface TableToolbarProps {
    initialFilter?: string;
    initialSort?: string;
    initialLimit?: number | null;
    /**
     * Changing this drops what was typed and shows the applied filter, sort and
     * limit again, for a change the caller turned down. The structured filter
     * panel goes back to `initialStructuredFilters` and `initialCombinator`.
     */
    resetToken?: number;
    placeholderColumn: string;
    placeholderSort: string;
    /**
     * How the filter and sort fields are written: SQL conditions (`WHERE`, `ORDER BY`) or
     * query documents (`{ field: 'value' }`, `{ field: -1 }`) for document databases.
     */
    queryStyle?: 'sql' | 'document';
    defaultLimit: number;
    columnMetadata?: TableColumn[];
    /** Active table for plugin slot context (`data-grid.toolbar.actions`). */
    tableName?: string | null;
    filterHistoryScope?: string;
    /**
     * Applies the clauses. `structured` is passed when the change also replaces the
     * saved structured filters; the caller saves them together with the clauses, so
     * a change it turns down leaves both as they were.
     */
    onUpdate: (
        filter: string,
        sort: string,
        limit: number | undefined,
        structured?: ToolbarStructuredFilters,
        /** Called if the caller turns the change down (e.g. edits stay unsaved). */
        onDeclined?: () => void,
        /** Called once the caller takes the change. */
        onAccepted?: () => void,
    ) => void;
    onRefresh?: () => void;
    refreshDisabled?: boolean;
    autoRefreshIntervalMs?: AutoRefreshInterval;
    onAutoRefreshChange?: (interval: AutoRefreshInterval) => void;
    autoRefreshPaused?: boolean;
    /** Why auto-refresh is paused; only read while `autoRefreshPaused` is true. */
    autoRefreshPausedReason?: 'editing' | 'selection';
    /** Schema of the table shown in the grid. */
    tableSchema?: string | null;
    /**
     * Runs a read-only query against the tab's connection. Enables the filter
     * value picker (issue #869) together with `tableName`.
     */
    onRunQuery?: (sql: string) => Promise<{rows: unknown[][]}>;
    initialStructuredFilters?: StructuredFilter[];
    initialCombinator?: FilterCombinator;
    onDraftEdit?: () => void;
    onResetLayout?: () => void;
    hasCustomLayout?: boolean;
    /** Database and schema the table's filter presets are saved under (#1708). */
    presetDatabase?: string | null;
    presetSchema?: string | null;
}

interface TableToolbarInternalProps extends TableToolbarProps {
    panelOpen: boolean;
    onPanelOpenChange: (open: boolean) => void;
    structuredFilters: StructuredFilter[];
    onStructuredFiltersChange: (filters: StructuredFilter[]) => void;
    combinator: FilterCombinator;
    onCombinatorChange: (combinator: FilterCombinator) => void;
    appliedFilters: Record<string, boolean>;
    onTriggerApplied: (filterId: string) => void;
    onResetApplied: (filterId: string) => void;
    onResetAllApplied: () => void;
    /** Gets the presets button, so focus can return to it across remounts. */
    presetsButtonRef: React.RefObject<HTMLButtonElement | null>;
    /** Focuses the presets button after the next render. */
    focusPresetsAfterRender: () => void;
}

// ─── Internal toolbar ─────────────────────────────────────────────────────────

const TableToolbarInternal = ({
    initialFilter,
    initialSort,
    initialLimit,
    placeholderColumn,
    placeholderSort,
    queryStyle = 'sql',
    defaultLimit,
    columnMetadata,
    tableName = null,
    filterHistoryScope,
    panelOpen,
    onPanelOpenChange,
    structuredFilters,
    onStructuredFiltersChange,
    combinator,
    onCombinatorChange,
    appliedFilters,
    onTriggerApplied,
    onResetApplied,
    onResetAllApplied,
    presetsButtonRef,
    focusPresetsAfterRender,
    onUpdate,
    onRefresh,
    refreshDisabled,
    autoRefreshIntervalMs = 0,
    onAutoRefreshChange,
    autoRefreshPaused,
    autoRefreshPausedReason = 'editing',
    tableSchema,
    onRunQuery,
    onDraftEdit,
    onResetLayout,
    hasCustomLayout = false,
    presetDatabase = null,
    presetSchema = null,
}: TableToolbarInternalProps) => {
    const {t} = useTranslation();
    const {showToast} = useToast();
    const {activeDriver, activeCapabilities, activeConnectionId, activeSchema} = useDatabase();
    const autoRefreshActive = autoRefreshIntervalMs > 0;
    // Capability-driven when available (issue #614): a postgres-compatible
    // driver registered under a different id (e.g. a standalone PostgreSQL
    // plugin) is quoted the same as the builtin "postgres" driver.
    const quotingDriver = activeCapabilities ?? activeDriver;
    const isDocumentQuery = queryStyle === 'document';
    // A sort document is sent as written; SQL sort text is normalised for the driver.
    const formatSort = useCallback(
        (sort: string) => (isDocumentQuery ? sort : formatSortClause(sort, quotingDriver)),
        [isDocumentQuery, quotingDriver],
    );
    const [filterInput, setFilterInput] = useState(initialFilter || '');
    const [sortInput, setSortInput] = useState(initialSort || '');
    const [limitInput, setLimitInput] = useState(
        initialLimit && initialLimit > 0 ? String(initialLimit) : '',
    );

    // Keep the last submitted SQL while the parent catches up. A blur may
    // submit before the Apply click, even when the button never takes focus.
    const lastSubmittedSql = useRef<Parameters<TableToolbarProps['onUpdate']> | null>(null);

    // Autocomplete state — WHERE
    const [autocompleteOpen, setAutocompleteOpen] = useState(false);
    const [autocompleteItems, setAutocompleteItems] = useState<TableColumn[]>([]);
    const [autocompleteIndex, setAutocompleteIndex] = useState(0);
    const filterInputRef = useRef<HTMLInputElement>(null);
    const autocompleteMouseDown = useRef(false);

    // Autocomplete state — ORDER BY
    const [sortAcOpen, setSortAcOpen] = useState(false);
    const [sortAcItems, setSortAcItems] = useState<TableColumn[]>([]);
    const [sortAcIndex, setSortAcIndex] = useState(0);
    const sortInputRef = useRef<HTMLInputElement>(null);
    const sortAcMouseDown = useRef(false);

    const whereListId = useId();
    const sortListId = useId();

    const columns = columnMetadata ?? [];
    const hasColumns = columns.length > 0;
    const activeFilterCount = structuredFilters.filter((f) => f.enabled !== false).length;

    // ── helpers ──────────────────────────────────────────────────────────────────

    const getLimitVal = useCallback(
        (limit: string) => (limit ? parseInt(limit, 10) : undefined),
        [],
    );

    // The change last handed to `onUpdate`. The caller can take a while to apply it
    // (a confirmation, a parameters dialog, a query still running), and until it does
    // the boxes differ from what is applied: blur and the compact Apply button
    // must not hand the same SQL over twice. Enter and the structured filter
    // actions can still submit deliberately.
    const handOver = useCallback(
        (
            filter: string,
            sort: string,
            limit: number | undefined,
            structured?: ToolbarStructuredFilters,
            settled?: {onDeclined: () => void; onAccepted: () => void},
        ) => {
            lastSubmittedSql.current = [filter, sort, limit];
            if (settled)
                onUpdate(filter, sort, limit, structured, settled.onDeclined, settled.onAccepted);
            else if (structured) onUpdate(filter, sort, limit, structured);
            else onUpdate(filter, sort, limit);
        },
        [onUpdate],
    );

    const sortForUpdate = useCallback(
        (sort: string) => (sort === (initialSort ?? '') ? (initialSort ?? '') : formatSort(sort)),
        [initialSort, formatSort],
    );

    const commitSql = useCallback(
        (filter: string, sort: string, limit: string, deduplicate = false) => {
            const limitVal = getLimitVal(limit);
            const sortClause = sortForUpdate(sort);
            const last = deduplicate ? lastSubmittedSql.current : null;
            const filterChanged = filter !== (last?.[0] ?? initialFilter ?? '');
            const sortChanged = last ? sortClause !== last[1] : sort !== (initialSort || '');
            const limitChanged = !Object.is(limitVal, last ? last[2] : initialLimit);
            if (filterChanged || sortChanged || limitChanged) {
                // A typed WHERE clause replaces the structured filters.
                handOver(
                    filter,
                    sortClause,
                    limitVal,
                    filterChanged ? {filters: [], combinator} : undefined,
                );
            }
        },
        [
            getLimitVal,
            initialFilter,
            initialSort,
            initialLimit,
            handOver,
            combinator,
            sortForUpdate,
        ],
    );

    // ── panel helpers ─────────────────────────────────────────────────────────────

    const openPanel = () => {
        onDraftEdit?.();
        if (structuredFilters.length === 0 && hasColumns) {
            onStructuredFiltersChange([createEmptyFilter(columns)]);
        }
        onPanelOpenChange(true);
    };

    const closePanel = useCallback(() => {
        const clause = buildStructuredFilterClause(
            structuredFilters,
            quotingDriver,
            combinator,
            'auto',
            columnMetadata,
        );
        setFilterInput(clause);
        onPanelOpenChange(false);
        handOver(clause, sortForUpdate(sortInput), getLimitVal(limitInput), {
            filters: structuredFilters,
            combinator,
        });
    }, [
        structuredFilters,
        combinator,
        sortInput,
        limitInput,
        getLimitVal,
        handOver,
        onPanelOpenChange,
        quotingDriver,
        sortForUpdate,
        columnMetadata,
    ]);

    const handleCombinatorChange = (next: FilterCombinator) => {
        if (next === combinator) return;
        onCombinatorChange(next);
        onResetAllApplied();
    };

    const togglePanel = () => {
        if (panelOpen) {
            closePanel();
        } else {
            openPanel();
        }
    };

    // ── structured filter actions ─────────────────────────────────────────────────

    // Applies all enabled filters — does NOT close panel
    const handleApplyAll = useCallback(() => {
        const clause = buildStructuredFilterClause(
            structuredFilters,
            quotingDriver,
            combinator,
            'auto',
            columnMetadata,
        );
        handOver(clause, sortForUpdate(sortInput), getLimitVal(limitInput), {
            filters: structuredFilters,
            combinator,
        });
        structuredFilters.forEach((f) => {
            if (f.enabled !== false && isFilterComplete(f)) {
                onTriggerApplied(f.id);
            } else {
                onResetApplied(f.id);
            }
        });
    }, [
        structuredFilters,
        combinator,
        sortInput,
        limitInput,
        getLimitVal,
        handOver,
        onTriggerApplied,
        onResetApplied,
        quotingDriver,
        sortForUpdate,
        columnMetadata,
    ]);

    // ── filter presets (#1708) ────────────────────────────────────────────────────

    const filterPresets = useFilterPresets(
        activeConnectionId,
        presetDatabase,
        presetSchema,
        tableName,
    );
    const [presetToRename, setPresetToRename] = useState<FilterPreset | null>(null);
    const [presetToDelete, setPresetToDelete] = useState<FilterPreset | null>(null);
    const [savingPreset, setSavingPreset] = useState(false);
    const [deletingPreset, setDeletingPreset] = useState(false);

    // With the panel closed, a typed WHERE clause that differs from the structured
    // filters is what runs, so those filters are not "current" and cannot be saved.
    const structuredFiltersInUse =
        panelOpen ||
        filterInput ===
            buildStructuredFilterClause(
                structuredFilters,
                quotingDriver,
                combinator,
                'auto',
                columnMetadata,
            );
    const presetSourceFilters = structuredFiltersInUse ? structuredFilters : [];

    // Replaces the filters with the preset's and reruns the query. Conditions on
    // columns the table no longer has are disabled (only once columns are known).
    const handleApplyPreset = (preset: FilterPreset) => {
        onDraftEdit?.();
        const fromPreset = filtersFromPreset(preset);
        const {filters, changed} = hasColumns
            ? reconcileStructuredFilters(
                  fromPreset,
                  columns.map((column) => column.name),
              )
            : {filters: fromPreset, changed: false};
        const clause = buildStructuredFilterClause(
            filters,
            quotingDriver,
            preset.combinator,
            'auto',
            columnMetadata,
        );
        onStructuredFiltersChange(filters);
        onCombinatorChange(preset.combinator);
        onResetAllApplied();
        filters.forEach((filter) => {
            if (filter.enabled !== false && isFilterComplete(filter)) onTriggerApplied(filter.id);
        });
        setFilterInput(clause);
        // Taking or declining the change usually remounts this toolbar (see the
        // wrapper's key), which drops the focus the menu returned to its button.
        // Either way, once the caller has decided, the focus goes back to it.
        handOver(
            clause,
            formatSortClause(sortInput, quotingDriver),
            getLimitVal(limitInput),
            {filters, combinator: preset.combinator},
            {onAccepted: focusPresetsAfterRender, onDeclined: focusPresetsAfterRender},
        );
        if (changed) showToast(t('toolbar.filterPresets.columnsDisabled'), {kind: 'warning'});
    };

    const handleConfirmDeletePreset = async () => {
        if (!presetToDelete) return;
        setDeletingPreset(true);
        try {
            const error = await filterPresets.deletePreset(presetToDelete.id);
            if (error) showToast(getFilterPresetErrorMessage(error, t), {kind: 'error'});
            setPresetToDelete(null);
        } catch (err) {
            showToast(t('toolbar.filterPresets.errorSave', {error: toErrorMessage(err)}), {
                kind: 'error',
            });
        } finally {
            setDeletingPreset(false);
        }
    };

    const queryForValues = useCallback(
        (filter: StructuredFilter) =>
            buildDistinctValuesQuery({
                table: tableName ?? '',
                schema: tableSchema,
                column: filter.column,
                driver: quotingDriver,
                where: buildValuePickerWhere(
                    structuredFilters,
                    filter.id,
                    quotingDriver,
                    combinator,
                    columnMetadata,
                ),
            }),
        [tableName, tableSchema, quotingDriver, structuredFilters, combinator, columnMetadata],
    );

    // Count values using the other complete filters, excluding the edited row.
    const loadValuesFor = useCallback(
        async (filter: StructuredFilter): Promise<DistinctValue[]> => {
            if (!onRunQuery || !tableName) return [];
            const result = await onRunQuery(queryForValues(filter));
            return parseDistinctValues(result.rows);
        },
        [onRunQuery, tableName, queryForValues],
    );
    const canPickValues = !!onRunQuery && !!tableName;

    // Applies only that single row's filter — resets Applied on all others
    const handleApplySingle = useCallback(
        (filter: StructuredFilter) => {
            const complete = isFilterComplete(filter);
            handOver(
                complete
                    ? buildSingleFilterClause(
                          filter,
                          quotingDriver,
                          'auto',
                          columnMetadata?.find((c) => c.name === filter.column)?.data_type,
                      )
                    : '',
                sortForUpdate(sortInput),
                getLimitVal(limitInput),
                {
                    filters: structuredFilters.map((f) => ({
                        ...f,
                        enabled: f.id === filter.id ? complete : false,
                    })),
                    combinator,
                },
            );
            onResetAllApplied();
            if (complete) onTriggerApplied(filter.id);
        },
        [
            structuredFilters,
            combinator,
            sortInput,
            limitInput,
            getLimitVal,
            handOver,
            onResetAllApplied,
            onTriggerApplied,
            quotingDriver,
            sortForUpdate,
            columnMetadata,
        ],
    );

    const handleUnset = () => {
        onStructuredFiltersChange([]);
        handOver('', sortForUpdate(sortInput), getLimitVal(limitInput), {
            filters: [],
            combinator,
        });
    };

    const handleAddFilter = () => {
        if (!hasColumns) return;
        onStructuredFiltersChange([...structuredFilters, createEmptyFilter(columns)]);
    };

    const handleDuplicateFilter = (filter: StructuredFilter) => {
        const copy: StructuredFilter = {
            ...filter,
            id: `filter-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        };
        const idx = structuredFilters.findIndex((f) => f.id === filter.id);
        const next = [...structuredFilters];
        next.splice(idx === -1 ? structuredFilters.length : idx + 1, 0, copy);
        onStructuredFiltersChange(next);
    };

    const handleFilterChange = (index: number, updated: StructuredFilter) => {
        const next = [...structuredFilters];
        next[index] = updated;
        onStructuredFiltersChange(next);
        // Don't reset applied state when only the checkbox (enabled) changes
        const prev = structuredFilters[index];
        const onlyEnabledChanged =
            prev.column === updated.column &&
            prev.operator === updated.operator &&
            prev.value === updated.value &&
            prev.value2 === updated.value2 &&
            // undefined and true both mean "match case"
            (prev.matchCase !== false) === (updated.matchCase !== false);
        if (!onlyEnabledChanged) {
            onResetApplied(updated.id);
        }
    };

    const handleFilterRemove = (index: number) => {
        const removedId = structuredFilters[index].id;
        const next = structuredFilters.filter((_, i) => i !== index);
        onStructuredFiltersChange(next);
        onResetApplied(removedId);
    };

    const handlePanelKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Escape') {
            closePanel();
        }
    };

    // ── SQL autocomplete ─────────────────────────────────────────────────────────

    const handleWhereChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const value = e.target.value;
        onDraftEdit?.();
        setFilterInput(value);

        if (!hasColumns || isDocumentQuery) return;
        const cursorPos = e.target.selectionStart ?? value.length;
        const prefix = getCurrentWordPrefix(value, cursorPos);

        if (prefix.length > 0) {
            const suggestions = filterColumnSuggestions(columns, prefix);
            setAutocompleteItems(suggestions);
            setAutocompleteIndex(0);
            setAutocompleteOpen(suggestions.length > 0);
        } else {
            setAutocompleteOpen(false);
        }
    };

    // The input turns pasted line breaks into spaces, so a line comment in a
    // multi-line paste would hide the code after it.
    const handleWherePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
        // The clean-up below reads SQL comments, which a query document does not have.
        if (isDocumentQuery) return;
        const input = e.currentTarget;
        const before = input.value.slice(0, input.selectionStart ?? input.value.length);
        const text = e.clipboardData.getData('text/plain');
        const pasted = flattenPastedFilter(text, quotingDriver, before);
        if (pasted === null) return;
        e.preventDefault();
        insertIntoInput(input, pasted);
    };

    const acceptSuggestion = (col: TableColumn) => {
        const input = filterInputRef.current;
        const cursorPos = input?.selectionStart ?? filterInput.length;
        const replacement = formatSqlIdentifier(col.name, quotingDriver);
        const newValue = replaceCurrentWord(filterInput, cursorPos, replacement);
        setFilterInput(newValue);
        setAutocompleteOpen(false);

        setTimeout(() => {
            if (input) {
                input.focus();
                const before = filterInput.slice(0, cursorPos);
                const wordMatch = before.match(/[a-zA-Z0-9_]+$/);
                const wordStart = wordMatch ? cursorPos - wordMatch[0].length : cursorPos;
                input.setSelectionRange(
                    wordStart + replacement.length,
                    wordStart + replacement.length,
                );
            }
        }, 0);
    };

    const handleWhereKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (autocompleteOpen) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                setAutocompleteIndex((i) => Math.min(i + 1, autocompleteItems.length - 1));
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                setAutocompleteIndex((i) => Math.max(i - 1, 0));
                return;
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                acceptSuggestion(autocompleteItems[autocompleteIndex]);
                return;
            }
            if (e.key === 'Escape') {
                setAutocompleteOpen(false);
                return;
            }
        }
        if (e.key === 'Enter') {
            // Applying can open a confirmation that takes focus mid-keystroke; without
            // this the same Enter then presses its default button and declines it.
            e.preventDefault();
            commitSql(filterInput, sortInput, limitInput);
        }
    };

    const handleWhereBlur = (event: React.FocusEvent<HTMLInputElement>) => {
        if (autocompleteMouseDown.current) return;
        setAutocompleteOpen(false);
        if (!event.relatedTarget?.closest('[data-table-toolbar-apply]'))
            commitSql(filterInput, sortInput, limitInput, true);
    };

    // ── ORDER BY autocomplete ────────────────────────────────────────────────────

    const handleSortChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const value = e.target.value;
        onDraftEdit?.();
        setSortInput(value);
        if (!hasColumns || isDocumentQuery) return;
        const cursorPos = e.target.selectionStart ?? value.length;
        const prefix = getCurrentWordPrefix(value, cursorPos);
        if (prefix.length > 0) {
            const suggestions = filterColumnSuggestions(columns, prefix);
            setSortAcItems(suggestions);
            setSortAcIndex(0);
            setSortAcOpen(suggestions.length > 0);
        } else {
            setSortAcOpen(false);
        }
    };

    const acceptSortSuggestion = (col: TableColumn) => {
        const input = sortInputRef.current;
        const cursorPos = input?.selectionStart ?? sortInput.length;
        const replacement = formatSqlIdentifier(col.name, quotingDriver);
        const newValue = replaceCurrentWord(sortInput, cursorPos, replacement);
        setSortInput(newValue);
        setSortAcOpen(false);
        setTimeout(() => {
            if (input) {
                input.focus();
                const before = sortInput.slice(0, cursorPos);
                const wordMatch = before.match(/[a-zA-Z0-9_]+$/);
                const wordStart = wordMatch ? cursorPos - wordMatch[0].length : cursorPos;
                input.setSelectionRange(
                    wordStart + replacement.length,
                    wordStart + replacement.length,
                );
            }
        }, 0);
    };

    const handleSortKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (sortAcOpen) {
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSortAcIndex((i) => Math.min(i + 1, sortAcItems.length - 1));
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSortAcIndex((i) => Math.max(i - 1, 0));
                return;
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                acceptSortSuggestion(sortAcItems[sortAcIndex]);
                return;
            }
            if (e.key === 'Escape') {
                setSortAcOpen(false);
                return;
            }
        }
        if (e.key === 'Enter') {
            // Applying can open a confirmation that takes focus mid-keystroke; without
            // this the same Enter then presses its default button and declines it.
            e.preventDefault();
            if (!panelOpen) {
                commitSql(filterInput, sortInput, limitInput);
            } else {
                handleApplyAll();
            }
        }
    };

    // ── shared ORDER BY / LIMIT ─────────────────────────────────────────────────

    // Leaving ORDER BY or LIMIT with the panel open applies them with the panel's rows,
    // unless that is what is already applied or already on its way.
    const applyFromPanelOnBlur = () => {
        const filter = buildStructuredFilterClause(
            structuredFilters,
            quotingDriver,
            combinator,
            'auto',
            columnMetadata,
        );
        const sortClause = sortForUpdate(sortInput);
        const limitVal = getLimitVal(limitInput);
        const unchanged =
            filter === (initialFilter || '') &&
            sortInput === (initialSort || '') &&
            limitVal === initialLimit;
        const last = lastSubmittedSql.current;
        if (
            unchanged ||
            (last && filter === last[0] && sortClause === last[1] && Object.is(limitVal, last[2]))
        )
            return;
        handOver(filter, sortClause, limitVal);
    };

    const handleSortBlur = (event: React.FocusEvent<HTMLInputElement>) => {
        if (event.relatedTarget?.closest('[data-table-toolbar-apply]')) return;
        if (sortAcMouseDown.current) return;
        setSortAcOpen(false);
        if (!panelOpen) {
            commitSql(filterInput, sortInput, limitInput, true);
        } else {
            applyFromPanelOnBlur();
        }
    };

    const handleLimitBlur = (event: React.FocusEvent<HTMLInputElement>) => {
        if (event.relatedTarget?.closest('[data-table-toolbar-apply]')) return;
        if (!panelOpen) {
            commitSql(filterInput, sortInput, limitInput, true);
        } else {
            applyFromPanelOnBlur();
        }
    };

    const handleSortLimitKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === 'Enter') {
            // Applying can open a confirmation that takes focus mid-keystroke; without
            // this the same Enter then presses its default button and declines it.
            e.preventDefault();
            if (!panelOpen) {
                commitSql(filterInput, sortInput, limitInput);
            } else {
                handleApplyAll();
            }
        }
    };

    // ── render ───────────────────────────────────────────────────────────────────

    return (
        // Size container so controls collapse in narrow split panes. The explicit
        // z-index keeps the autocomplete dropdowns above the grid below (a
        // container creates a stacking context that would otherwise paint under
        // later siblings).
        <div className="@container relative z-30 min-w-0 shrink-0">
            {/* Always-visible toolbar */}
            <div className="min-h-10 bg-elevated border-y border-default flex flex-wrap items-center px-2 gap-2 py-1 @[640px]:py-0">
                {/* Filters button (builds SQL conditions, so not for query documents) */}
                {hasColumns && !isDocumentQuery && (
                    <button
                        type="button"
                        onClick={togglePanel}
                        aria-label={t('toolbar.toggleFilterPanel')}
                        aria-expanded={panelOpen}
                        title={t('toolbar.toggleFilterPanel')}
                        className={`flex items-center gap-1.5 px-2 py-1 rounded text-xs border transition-all shrink-0 @max-[640px]:min-h-9 pointer-coarse:min-h-9 ${
                            panelOpen
                                ? 'bg-accent-primary/20 border-accent-primary/50 text-accent'
                                : 'text-muted border-default hover:text-accent hover:border-accent-primary/40'
                        }`}
                    >
                        <SlidersHorizontal size={12} />
                        <span className="hidden @[520px]:inline">{t('toolbar.filters')}</span>
                        {activeFilterCount > 0 && (
                            <span className="px-1 min-w-[16px] h-4 flex items-center justify-center rounded-full text-[10px] font-semibold bg-accent-primary/30 text-accent leading-none">
                                {activeFilterCount}
                            </span>
                        )}
                    </button>
                )}

                {/* Saved filter presets (structured filters, so SQL conditions too) */}
                {hasColumns && !isDocumentQuery && filterPresets.available && (
                    <FilterPresetsMenu
                        presets={filterPresets.presets}
                        canSave={canSaveFilterPreset(presetSourceFilters)}
                        limitReached={isFilterPresetLimitReached(filterPresets.presets)}
                        blockedReason={
                            filterPresets.loadStatus === 'loaded'
                                ? undefined
                                : {
                                      message: getFilterPresetErrorMessage(
                                          filterPresets.loadStatus === 'failed'
                                              ? 'loadFailed'
                                              : 'loading',
                                          t,
                                      ),
                                      failed: filterPresets.loadStatus === 'failed',
                                  }
                        }
                        onApply={handleApplyPreset}
                        onSave={() => setSavingPreset(true)}
                        onRename={setPresetToRename}
                        onDelete={setPresetToDelete}
                        triggerRef={presetsButtonRef}
                    />
                )}

                {/* WHERE input — hidden while panel is open */}
                {!panelOpen && (
                    <div className="flex items-center gap-2 flex-[1_1_10rem] min-w-0 bg-base border border-default rounded px-2 py-1 focus-within:border-focus/50 transition-colors relative">
                        {filterHistoryScope ? (
                            <FilterHistoryPopover
                                key={filterHistoryScope}
                                scope={filterHistoryScope}
                                kind="where"
                                onSelect={(clause) => {
                                    onDraftEdit?.();
                                    setFilterInput(clause);
                                    setAutocompleteOpen(false);
                                    filterInputRef.current?.focus();
                                }}
                            />
                        ) : (
                            <Filter size={14} className="text-muted shrink-0" />
                        )}
                        <span className="hidden @[440px]:inline text-xs text-accent font-mono shrink-0">
                            {isDocumentQuery ? 'FILTER' : 'WHERE'}
                        </span>
                        <input
                            autoComplete="off"
                            ref={filterInputRef}
                            type="text"
                            spellCheck={false}
                            autoCorrect="off"
                            autoCapitalize="off"
                            value={filterInput}
                            onChange={handleWhereChange}
                            onBlur={handleWhereBlur}
                            onKeyDown={handleWhereKeyDown}
                            onPaste={handleWherePaste}
                            aria-label={t('toolbar.filters')}
                            role="combobox"
                            aria-autocomplete="list"
                            aria-expanded={autocompleteOpen && autocompleteItems.length > 0}
                            aria-controls={
                                autocompleteOpen && autocompleteItems.length > 0
                                    ? whereListId
                                    : undefined
                            }
                            aria-activedescendant={
                                autocompleteOpen && autocompleteItems.length > 0
                                    ? `${whereListId}-${autocompleteIndex}`
                                    : undefined
                            }
                            className="bg-transparent border-none outline-none text-xs text-secondary w-full placeholder:text-surface-tertiary font-mono"
                            placeholder={
                                isDocumentQuery
                                    ? "{ field: 'value' }"
                                    : `${placeholderColumn} > 5 AND status = 'active'`
                            }
                        />

                        {autocompleteOpen && autocompleteItems.length > 0 && (
                            <ul
                                id={whereListId}
                                role="listbox"
                                tabIndex={-1}
                                className="absolute left-0 top-full mt-1 z-50 bg-elevated border border-default rounded-lg shadow-xl min-w-52 max-h-52 overflow-y-auto"
                                onMouseDown={() => {
                                    autocompleteMouseDown.current = true;
                                }}
                                onMouseUp={() => {
                                    autocompleteMouseDown.current = false;
                                }}
                            >
                                {autocompleteItems.map((col, idx) => (
                                    <li
                                        key={col.name}
                                        id={`${whereListId}-${idx}`}
                                        role="option"
                                        aria-selected={idx === autocompleteIndex}
                                        className={`flex items-center justify-between px-3 py-1.5 text-xs cursor-pointer transition-colors first:rounded-t-lg last:rounded-b-lg ${
                                            idx === autocompleteIndex
                                                ? 'bg-accent-primary/25 text-accent'
                                                : 'text-secondary hover:bg-surface-secondary'
                                        }`}
                                        onMouseDown={(e) => {
                                            e.preventDefault();
                                            acceptSuggestion(col);
                                        }}
                                    >
                                        <span className="font-mono">{col.name}</span>
                                        <span className="text-muted ml-4 text-[10px] uppercase tracking-wide">
                                            {col.data_type}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                )}

                {/* WHERE preview pill when panel is open */}
                {panelOpen && (
                    <div className="flex items-center gap-1.5 flex-1 px-2 py-1 min-w-0">
                        <Filter size={12} className="text-muted shrink-0" />
                        <span className="text-xs text-muted font-mono truncate">
                            {buildStructuredFilterClause(
                                structuredFilters,
                                quotingDriver,
                                combinator,
                                'auto',
                                columnMetadata,
                            ) || (
                                <em className="not-italic opacity-50">
                                    {t('toolbar.noActiveFilters')}
                                </em>
                            )}
                        </span>
                    </div>
                )}

                {/* ORDER BY */}
                <div className="relative flex items-center gap-1.5 flex-[1_1_8rem] min-w-0 bg-base border border-default rounded px-2 py-1 focus-within:border-focus/50 transition-colors">
                    {filterHistoryScope ? (
                        <FilterHistoryPopover
                            key={filterHistoryScope}
                            scope={filterHistoryScope}
                            kind="sort"
                            onSelect={(clause) => {
                                onDraftEdit?.();
                                setSortInput(clause);
                                setSortAcOpen(false);
                                sortInputRef.current?.focus();
                            }}
                        />
                    ) : (
                        <ArrowUpDown size={14} className="text-muted shrink-0" />
                    )}
                    <span className="hidden @[440px]:inline text-xs text-accent font-mono shrink-0">
                        {isDocumentQuery ? 'SORT' : 'ORDER BY'}
                    </span>
                    <input
                        autoComplete="off"
                        ref={sortInputRef}
                        type="text"
                        spellCheck={false}
                        autoCorrect="off"
                        autoCapitalize="off"
                        value={sortInput}
                        onChange={handleSortChange}
                        onBlur={handleSortBlur}
                        onKeyDown={handleSortKeyDown}
                        aria-label={isDocumentQuery ? 'SORT' : 'ORDER BY'}
                        role="combobox"
                        aria-autocomplete="list"
                        aria-expanded={sortAcOpen && sortAcItems.length > 0}
                        aria-controls={
                            sortAcOpen && sortAcItems.length > 0 ? sortListId : undefined
                        }
                        aria-activedescendant={
                            sortAcOpen && sortAcItems.length > 0
                                ? `${sortListId}-${sortAcIndex}`
                                : undefined
                        }
                        className="bg-transparent border-none outline-none text-xs text-secondary w-full placeholder:text-surface-tertiary font-mono"
                        placeholder={
                            isDocumentQuery
                                ? `{ ${placeholderSort}: -1 }`
                                : `${placeholderSort} DESC`
                        }
                    />

                    {sortAcOpen && sortAcItems.length > 0 && (
                        <ul
                            id={sortListId}
                            role="listbox"
                            tabIndex={-1}
                            className="absolute left-0 top-full mt-1 z-50 bg-elevated border border-default rounded-lg shadow-xl min-w-52 max-h-52 overflow-y-auto"
                            onMouseDown={() => {
                                sortAcMouseDown.current = true;
                            }}
                            onMouseUp={() => {
                                sortAcMouseDown.current = false;
                            }}
                        >
                            {sortAcItems.map((col, idx) => (
                                <li
                                    key={col.name}
                                    id={`${sortListId}-${idx}`}
                                    role="option"
                                    aria-selected={idx === sortAcIndex}
                                    className={`flex items-center justify-between px-3 py-1.5 text-xs cursor-pointer transition-colors first:rounded-t-lg last:rounded-b-lg ${
                                        idx === sortAcIndex
                                            ? 'bg-accent-primary/25 text-accent'
                                            : 'text-secondary hover:bg-surface-secondary'
                                    }`}
                                    onMouseDown={(e) => {
                                        e.preventDefault();
                                        acceptSortSuggestion(col);
                                    }}
                                >
                                    <span className="font-mono">{col.name}</span>
                                    <span className="text-muted ml-4 text-[10px] uppercase tracking-wide">
                                        {col.data_type}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>

                {/* LIMIT */}
                <div className="flex items-center gap-1.5 w-20 @[560px]:w-32 bg-base border border-default rounded px-2 py-1 focus-within:border-focus/50 transition-colors shrink-0">
                    <ListFilter size={14} className="text-muted shrink-0" />
                    <span className="hidden @[440px]:inline text-xs text-accent font-mono shrink-0">
                        LIMIT
                    </span>
                    <input
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        spellCheck={false}
                        type="number"
                        value={limitInput}
                        onChange={(e) => {
                            onDraftEdit?.();
                            setLimitInput(e.target.value);
                        }}
                        onBlur={handleLimitBlur}
                        onKeyDown={handleSortLimitKeyDown}
                        aria-label="LIMIT"
                        className="bg-transparent border-none outline-none text-xs text-secondary w-full placeholder:text-surface-tertiary font-mono"
                        placeholder={String(defaultLimit)}
                    />
                </div>

                {!panelOpen && (
                    <button
                        type="button"
                        data-table-toolbar-apply
                        onClick={() => {
                            setAutocompleteOpen(false);
                            setSortAcOpen(false);
                            commitSql(filterInput, sortInput, limitInput, true);
                        }}
                        className="hidden @max-[640px]:inline-flex pointer-coarse:inline-flex min-h-9 items-center rounded border border-default px-2 text-xs text-secondary hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        {t('toolbar.apply')}
                    </button>
                )}

                {/* Manual refresh + auto-refresh interval */}
                {onAutoRefreshChange && (
                    <div className="flex items-center gap-1.5 shrink-0 text-xs text-secondary">
                        <button
                            type="button"
                            onClick={onRefresh}
                            disabled={refreshDisabled}
                            aria-label={t('toolbar.autoRefresh.refresh')}
                            title={t('toolbar.autoRefresh.refresh')}
                            className={`p-1 rounded hover:text-primary disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                                autoRefreshActive ? 'text-accent' : 'text-muted'
                            }`}
                        >
                            <RefreshCw size={14} />
                        </button>
                        <div className="flex items-center gap-1.5">
                            <span
                                className={`hidden @[800px]:inline ${autoRefreshActive ? 'text-accent' : ''}`}
                            >
                                {t('toolbar.autoRefresh.label')}
                            </span>
                            <StyledSelect
                                ariaLabel={t('toolbar.autoRefresh.label')}
                                value={String(autoRefreshIntervalMs)}
                                onChange={(value) =>
                                    onAutoRefreshChange(normalizeAutoRefreshInterval(Number(value)))
                                }
                                options={AUTO_REFRESH_INTERVALS.map(String)}
                                getOptionLabel={(value) =>
                                    Number(value)
                                        ? t('toolbar.autoRefresh.seconds', {
                                              seconds: Number(value) / 1000,
                                          })
                                        : t('toolbar.autoRefresh.off')
                                }
                                active={autoRefreshActive}
                            />
                        </div>
                        {/* Always mounted so screen readers announce text changes reliably. */}
                        <span role="status" className="text-muted">
                            {autoRefreshPaused
                                ? t(
                                      autoRefreshPausedReason === 'selection'
                                          ? 'toolbar.autoRefresh.pausedSelection'
                                          : 'toolbar.autoRefresh.paused',
                                  )
                                : ''}
                        </span>
                    </div>
                )}
                {onResetLayout && hasCustomLayout && (
                    <button
                        type="button"
                        onClick={onResetLayout}
                        aria-label={t('dataGrid.resetLayout')}
                        title={t('dataGrid.resetLayout')}
                        className="flex items-center gap-1 px-2 py-1 rounded text-xs text-muted hover:text-primary hover:bg-surface-secondary border border-default/70 transition-colors shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <RotateCcw size={12} />
                        <span className="hidden @[960px]:inline">{t('dataGrid.resetLayout')}</span>
                    </button>
                )}

                {/* Plugin extension slot */}
                <SlotAnchor
                    name="data-grid.toolbar.actions"
                    context={{
                        connectionId: activeConnectionId,
                        tableName: tableName ?? null,
                        schema: tableSchema === undefined ? activeSchema : tableSchema,
                        driver: activeDriver,
                    }}
                    className="flex items-center gap-1"
                />
            </div>

            {/* Inline filter panel — pushes the grid down so results stay visible */}
            {panelOpen && (
                // Layout wrapper: onKeyDown only catches Escape bubbling from the
                // filter controls inside, which carry the semantics.
                <div
                    role="presentation"
                    onKeyDown={handlePanelKeyDown}
                    className="w-full bg-elevated border-b border-default/80"
                >
                    {/* Header */}
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-default/60 bg-base/40">
                        <div className="flex items-center gap-2">
                            <SlidersHorizontal size={13} className="text-muted" />
                            <span className="text-xs font-medium text-secondary">
                                {t('toolbar.filterConditions')}
                            </span>
                            {structuredFilters.length > 0 && (
                                <span className="text-[10px] text-muted">
                                    {t('toolbar.activeOf', {
                                        active: activeFilterCount,
                                        total: structuredFilters.length,
                                    })}
                                </span>
                            )}
                        </div>
                        <div className="flex items-center gap-2">
                            <div
                                role="group"
                                aria-label={t('toolbar.matchMode')}
                                className="flex items-center rounded border border-default/60 overflow-hidden"
                            >
                                {(['AND', 'OR'] as const).map((mode) => (
                                    <button
                                        key={mode}
                                        type="button"
                                        aria-pressed={combinator === mode}
                                        onClick={() => handleCombinatorChange(mode)}
                                        className={`px-2 py-0.5 text-[10px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                                            combinator === mode
                                                ? 'bg-accent-primary/20 text-accent'
                                                : 'text-muted hover:text-secondary hover:bg-surface-secondary'
                                        }`}
                                    >
                                        {mode === 'AND'
                                            ? t('toolbar.matchAll')
                                            : t('toolbar.matchAny')}
                                    </button>
                                ))}
                            </div>
                            <button
                                onClick={closePanel}
                                title={t('toolbar.closePanelEsc')}
                                className="w-5 h-5 flex items-center justify-center rounded text-muted hover:text-secondary hover:bg-surface-secondary transition-colors"
                            >
                                <X size={12} />
                            </button>
                        </div>
                    </div>

                    {/* Filter rows — scroll horizontally when the pane is narrower than a row */}
                    <div className="divide-y divide-default/30 overflow-x-auto overflow-y-auto max-h-[40vh]">
                        {structuredFilters.length === 0 ? (
                            <div className="flex items-center gap-2 px-3 py-3">
                                <span className="text-xs text-muted">{t('toolbar.noFilters')}</span>
                                <button
                                    onClick={handleAddFilter}
                                    className="text-xs text-accent transition-colors"
                                >
                                    {t('toolbar.addFirstFilter')}
                                </button>
                            </div>
                        ) : (
                            structuredFilters.map((filter, idx) => (
                                <FilterRow
                                    key={filter.id}
                                    filter={filter}
                                    columns={columns}
                                    onChange={(updated) => handleFilterChange(idx, updated)}
                                    onRemove={() => handleFilterRemove(idx)}
                                    onApplySingle={handleApplySingle}
                                    onDuplicate={handleDuplicateFilter}
                                    onEscape={closePanel}
                                    isApplied={appliedFilters[filter.id] === true}
                                    onTriggerApplied={() => onTriggerApplied(filter.id)}
                                    supportsMatchCase={supportsMatchCaseToggle(quotingDriver)}
                                    onLoadValues={canPickValues ? loadValuesFor : undefined}
                                    valuePickerContextKey={
                                        canPickValues
                                            ? JSON.stringify([
                                                  activeConnectionId,
                                                  queryForValues(filter),
                                              ])
                                            : undefined
                                    }
                                />
                            ))
                        )}
                    </div>

                    {/* Footer */}
                    <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-t border-default/60 bg-base/40">
                        <button
                            onClick={handleUnset}
                            className="px-2.5 py-1 rounded text-xs text-muted border border-default/70 hover:text-secondary hover:border-default transition-colors"
                        >
                            {t('toolbar.unset')}
                        </button>

                        <button
                            onClick={closePanel}
                            title={t('toolbar.switchToSql')}
                            className="px-2.5 py-1 rounded text-xs text-muted border border-default/70 hover:text-accent hover:border-accent-primary/50 transition-colors"
                        >
                            {t('toolbar.sql')}
                        </button>

                        <button
                            onClick={handleAddFilter}
                            className="flex items-center gap-1 px-2.5 py-1 rounded text-xs text-muted border border-dashed border-default/70 hover:text-accent hover:border-accent-primary/50 transition-colors"
                        >
                            <Plus size={11} />
                            {t('toolbar.addFilter')}
                        </button>

                        <div className="flex-1" />

                        {/* Apply All — does NOT close panel */}
                        <button
                            onClick={handleApplyAll}
                            className="px-3 py-1 rounded text-xs font-medium border transition-colors bg-accent-primary/20 border-accent-primary/50 text-accent hover:bg-accent-primary/30 hover:border-accent-primary/70"
                        >
                            {t('toolbar.applyAll')}
                        </button>
                    </div>
                </div>
            )}

            <FilterPresetNameModal
                isOpen={savingPreset || presetToRename !== null}
                onClose={() => {
                    setSavingPreset(false);
                    setPresetToRename(null);
                }}
                presets={filterPresets.presets}
                preset={presetToRename}
                onSubmit={(name) =>
                    presetToRename
                        ? filterPresets.renamePreset(presetToRename.id, name)
                        : filterPresets.savePreset(name, presetSourceFilters, combinator)
                }
            />
            <ConfirmModal
                isOpen={presetToDelete !== null}
                onClose={() => setPresetToDelete(null)}
                title={t('toolbar.filterPresets.deleteTitle')}
                message={t('toolbar.filterPresets.deleteMessage', {
                    name: presetToDelete?.name ?? '',
                })}
                confirmLabel={t('toolbar.filterPresets.delete')}
                variant="danger"
                initialFocus="cancel"
                busy={deletingPreset}
                onConfirm={() => void handleConfirmDeletePreset()}
            />
        </div>
    );
};

// ─── Public wrapper — panel state and filters lifted here to survive key-driven remounts ─────

export const TableToolbar = (props: TableToolbarProps) => {
    const [panelOpen, setPanelOpen] = useState(false);
    const [structuredFilters, setStructuredFilters] = useState<StructuredFilter[]>(
        () => props.initialStructuredFilters ?? [],
    );
    const [combinator, setCombinator] = useState<FilterCombinator>(
        () => props.initialCombinator ?? 'AND',
    );
    const [appliedFilters, setAppliedFilters] = useState<Record<string, boolean>>({});

    // A declined change turns the toolbar back to what the caller still has: the
    // panel rows, their match mode and their "Applied" marks are rebuilt from the
    // saved filters, like the text boxes are, which the key below remounts.
    const resetToken = props.resetToken ?? 0;
    const [seenResetToken, setSeenResetToken] = useState(resetToken);
    if (resetToken !== seenResetToken) {
        setSeenResetToken(resetToken);
        setStructuredFilters(props.initialStructuredFilters ?? []);
        setCombinator(props.initialCombinator ?? 'AND');
        setAppliedFilters({});
    }

    const handleTriggerApplied = useCallback((filterId: string) => {
        setAppliedFilters((prev) => ({...prev, [filterId]: true}));
    }, []);

    const handleResetApplied = useCallback((filterId: string) => {
        setAppliedFilters((prev) => {
            const next = {...prev};
            delete next[filterId];
            return next;
        });
    }, []);

    const handleResetAllApplied = useCallback(() => {
        setAppliedFilters({});
    }, []);

    // Applying a preset remounts the internal toolbar once the caller takes the
    // change (new clauses, new key) or declines it (new resetToken). The caller
    // reports either outcome in the same update as the props that remount it, so
    // the effect below runs after that render and focuses whichever presets
    // button is then shown. A change the caller never settles focuses nothing.
    const presetsButtonRef = useRef<HTMLButtonElement | null>(null);
    const [presetsFocusRequest, setPresetsFocusRequest] = useState(0);
    const focusPresetsAfterRender = useCallback(() => {
        setPresetsFocusRequest((request) => request + 1);
    }, []);
    useEffect(() => {
        if (presetsFocusRequest > 0) presetsButtonRef.current?.focus();
    }, [presetsFocusRequest]);

    const stateKey = `${props.initialFilter}-${props.initialSort}-${props.initialLimit}-${props.resetToken ?? 0}`;
    return (
        <TableToolbarInternal
            key={stateKey}
            {...props}
            panelOpen={panelOpen}
            onPanelOpenChange={setPanelOpen}
            structuredFilters={structuredFilters}
            onStructuredFiltersChange={setStructuredFilters}
            combinator={combinator}
            onCombinatorChange={setCombinator}
            appliedFilters={appliedFilters}
            onTriggerApplied={handleTriggerApplied}
            onResetApplied={handleResetApplied}
            onResetAllApplied={handleResetAllApplied}
            presetsButtonRef={presetsButtonRef}
            focusPresetsAfterRender={focusPresetsAfterRender}
        />
    );
};
