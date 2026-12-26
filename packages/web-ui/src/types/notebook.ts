import type {QueryResult} from './editor';

export type NotebookCellType = 'sql' | 'markdown';

export type NotebookViewMode = 'edit' | 'report';

export type ChartType = 'bar' | 'line' | 'pie';

export interface CellChartConfig {
    type: ChartType;
    labelColumn: string;
    valueColumns: string[];
}

/** Presentation of one value of a single-row result as a large KPI number. */
export interface CellKpiConfig {
    column: string;
    label?: string;
    decimals?: number | null; // null/undefined: keep the value's own fraction digits
    prefix?: string;
    suffix?: string;
}

/**
 * An SQL cell's expectation about how many rows it returns (#1873). It only
 * judges the result: setting or changing it never runs the query.
 */
export type RowCountCheck =
    {kind: 'zero'} | {kind: 'atLeastOne'} | {kind: 'exactly'; count: number};

/** The verdict of a row count check on a current, successful result. */
export type RowCountCheckVerdict =
    /** `partial`: more rows exist than were loaded, so `observed` is a lower bound. */
    | {status: 'passed' | 'failed'; observed: number; partial?: true}
    /** `observed` is a lower bound: more rows exist than were loaded. */
    | {status: 'inconclusive'; reason: 'partial'; observed: number}
    /** A statement without a result set: no rows to count, which is not zero rows. */
    | {status: 'inconclusive'; reason: 'noResultSet'}
    /** Built from a referenced cell that loaded only part of its rows. */
    | {status: 'inconclusive'; reason: 'partialInput'};

export type NotebookRunMode = 'all' | 'cell' | 'affected' | 'above' | 'below';

export interface NotebookCellLocation {
    cellId: string;
    cellIndex: number;
}

export interface RunAllResult {
    mode: NotebookRunMode;
    total: number;
    /** Number of queries actually sent, including database errors. */
    executed: number;
    succeeded: number;
    failed: number;
    skipped: number;
    blocked: number;
    preflightErrors: string[];
    errors: Array<NotebookCellLocation & {error: string}>;
    blockedCells: Array<NotebookCellLocation & {prerequisite: NotebookCellLocation}>;
    changedCells: NotebookCellLocation[];
    /** Row count checks of the cells that ran successfully in this run, in cell order. */
    checks: Array<NotebookCellLocation & {check: RowCountCheck; verdict: RowCountCheckVerdict}>;
}

/** How a typed parameter's value is validated and written into SQL. */
export type NotebookParamType = 'text' | 'number' | 'boolean' | 'date' | 'select';

/**
 * A type name this build does not know, as the notebook file holds it: a later
 * build may have written it. Only the file loader produces one.
 */
export type UnknownParamType = string & {readonly __unknownParamType: true};

export interface NotebookParam {
    name: string;
    /**
     * Raw parameter: the text pasted into the SQL as typed. Typed parameter:
     * the value as canonical text (`true` / `false`, `YYYY-MM-DD`, a number as
     * its digits), never a JavaScript number.
     */
    value: string;
    /**
     * Absent: raw mode, as every parameter was before types existed. A type
     * this build does not know is kept, so the file does not lose it, but
     * such a parameter cannot be sent.
     */
    type?: NotebookParamType | UnknownParamType;
    /** Typed only: send NULL instead of the value. */
    isNull?: boolean;
    /** Typed only: NULL and an empty text are rejected. */
    required?: boolean;
    /** `select` only: the values the parameter can take. */
    options?: string[];
}

export interface CellExecutionEntry {
    query: string;
    result: QueryResult | null;
    error?: string;
    executionTime: number | null;
    timestamp: number;
    /** The connection that ran this entry. Absent in entries from older versions. */
    connectionId?: string;
}

export interface NotebookCell {
    id: string;
    type: NotebookCellType;
    content: string;
    name?: string; // Optional display name shown in header and outline
    alias?: string; // SQL only: unique result alias other cells reference as {{alias}}
    schema?: string; // SQL only: per-cell database override
    connectionId?: string; // SQL only: per-cell connection override (absent = notebook connection)
    result?: QueryResult | null;
    error?: string;
    executionTime?: number | null;
    isLoading?: boolean;
    isPreview?: boolean; // Markdown only: true = rendered, false = editing
    chartConfig?: CellChartConfig | null; // SQL only: inline chart configuration
    resultHeight?: number; // SQL only: custom result panel height in pixels
    isParallel?: boolean; // SQL only: permits parallel reads on independent database lanes
    isDisabled?: boolean; // SQL only: excluded from every execution path until re-enabled (absent = enabled)
    isCollapsed?: boolean; // Whole cell body hidden when collapsed
    isQueryCollapsed?: boolean; // SQL only: query editor section hidden when collapsed
    isResultCollapsed?: boolean; // SQL only: result grid section hidden when collapsed
    isChartVisible?: boolean; // SQL only: chart section visible (defaults to whether chartConfig is set)
    kpiConfig?: CellKpiConfig | null; // SQL only: KPI card configuration
    isKpiVisible?: boolean; // SQL only: KPI section visible (defaults to whether kpiConfig is set)
    isQueryPlanVisible?: boolean; // SQL only: query plan (EXPLAIN) section visible, off by default
    includeInReport?: boolean; // Whether cell participates in Report view (defaults to true)
    rowCountCheck?: RowCountCheck | null; // SQL only: expected number of returned rows
    history?: CellExecutionEntry[]; // Last N executions
}

export interface NotebookState {
    cells: NotebookCell[];
    stopOnError?: boolean;
    params?: NotebookParam[];
}

// File format for .tabularis-notebook export/import
export interface NotebookFile {
    version: number;
    title: string;
    createdAt: string;
    connectionId?: string;
    cells: Array<{
        /** Stored for saved notebooks; portable exports omit it. */
        id?: string;
        type: NotebookCellType;
        content: string;
        name?: string;
        alias?: string;
        schema?: string;
        /** SQL only: the connection the cell runs on, when it is not the notebook's. */
        connectionId?: string;
        chartConfig?: CellChartConfig | null;
        isParallel?: boolean;
        isDisabled?: boolean;
        isCollapsed?: boolean;
        isQueryCollapsed?: boolean;
        isResultCollapsed?: boolean;
        isChartVisible?: boolean;
        kpiConfig?: CellKpiConfig | null;
        isKpiVisible?: boolean;
        isQueryPlanVisible?: boolean;
        includeInReport?: boolean;
        rowCountCheck?: RowCountCheck;
    }>;
    params?: NotebookParam[];
    stopOnError?: boolean;
}

// Lightweight metadata for the "saved notebooks" list, returned by the
// `list_notebooks` Tauri command (sourced from disk, not the cell contents).
export interface NotebookMetadata {
    id: string;
    title: string;
    createdAt?: string;
    updatedAt?: string;
}
