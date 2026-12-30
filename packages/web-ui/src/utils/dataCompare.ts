/**
 * "Compare data": what a compare tab holds, the requests built from it, and
 * which differences go into the script. The comparison itself runs in the
 * backend (`src-tauri/src/data_compare`).
 */
import type {
    CompareCounts,
    ComparedColumn,
    CompareIssue,
    CompareOptions,
    CompareRow,
    CompareSelection,
    DataComparePlan,
    DataCompareRef,
    DataCompareRequest,
    DiffKind,
    KindSelection,
} from '@/api/contract';
import type {SavedConnection} from '@/contexts/DatabaseContext';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {MASKED_PLACEHOLDER} from './columnMasking';
import {getDatabaseList, hasOptedIntoDatabaseSelection, isMultiDatabaseCapable} from './database';
import {findDriverManifest, supportsTableExport} from './driverCapabilities';

export type CompareSide = 'source' | 'target';

/** One table. `database` is empty where the connection has only one. */
export interface CompareSideConfig {
    connectionId: string;
    database: string;
    schema: string;
    table: string;
    /** Condition of a WHERE clause. */
    filter: string;
}

export interface CompareConfig {
    source: CompareSideConfig;
    target: CompareSideConfig;
    /** Source names of the key columns. Empty: the suggested key. */
    keyColumns: string[];
    ignoredColumns: string[];
    options: CompareOptions;
}

/** Differences in the order the script handles them, as the grid lists them. */
export const DIFF_KINDS: readonly DiffKind[] = ['insert', 'update', 'delete'];

const ISSUE_CODES = [
    'sourceTableNotFound',
    'targetTableNotFound',
    'sameTable',
    'noCommonColumns',
    'noKey',
    'unsuitableKey',
    'keyColumnMissing',
    'requiredColumnMissing',
    'partialValues',
    'inexactValues',
    'deletesLeftOut',
    'deletesReach',
] as const;

export function emptySide(connectionId = ''): CompareSideConfig {
    return {connectionId, database: '', schema: '', table: '', filter: ''};
}

export function createCompareConfig(source?: Partial<CompareSideConfig>): CompareConfig {
    return {
        source: {...emptySide(), ...source},
        target: emptySide(),
        keyColumns: [],
        ignoredColumns: [],
        options: {ignoreCase: false, trimWhitespace: false, emptyEqualsNull: false},
    };
}

function record(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function names(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((name): name is string => typeof name === 'string')
        : [];
}

/** A config read from storage, with every missing or broken field emptied. */
export function normalizeCompareConfig(value: unknown): CompareConfig {
    const input = record(value);
    const side = (raw: unknown): CompareSideConfig => {
        const fields = record(raw);
        const text = (key: keyof CompareSideConfig) =>
            typeof fields[key] === 'string' ? fields[key] : '';
        return {
            connectionId: text('connectionId'),
            database: text('database'),
            schema: text('schema'),
            table: text('table'),
            filter: text('filter'),
        };
    };
    const options = record(input.options);
    return {
        source: side(input.source),
        target: side(input.target),
        keyColumns: names(input.keyColumns),
        ignoredColumns: names(input.ignoredColumns),
        options: {
            ignoreCase: options.ignoreCase === true,
            trimWhitespace: options.trimWhitespace === true,
            emptyEqualsNull: options.emptyEqualsNull === true,
        },
    };
}

/** Another table has other columns, so what was chosen for the old one goes. */
export function withSide(
    config: CompareConfig,
    side: CompareSide,
    change: Partial<CompareSideConfig>,
): CompareConfig {
    const next = {...config[side], ...change};
    const sameTable =
        next.connectionId === config[side].connectionId &&
        next.database === config[side].database &&
        next.schema === config[side].schema &&
        next.table === config[side].table;
    return {
        ...config,
        [side]: next,
        ...(sameTable ? {} : {keyColumns: [], ignoredColumns: []}),
    };
}

/** The table with this name, whatever its case. */
export function matchingTable(tables: readonly string[], name: string): string | undefined {
    return (
        tables.find((table) => table === name) ??
        tables.find((table) => table.toLowerCase() === name.toLowerCase())
    );
}

/**
 * Picks the source table. The target follows while it has none, or the one of
 * the same name.
 */
export function withSourceTable(
    config: CompareConfig,
    table: string,
    targetTables: readonly string[],
): CompareConfig {
    const next = withSide(config, 'source', {table, filter: ''});
    const {source, target} = config;
    const follows = !target.table || target.table.toLowerCase() === source.table.toLowerCase();
    const match = follows ? matchingTable(targetTables, table) : undefined;
    return match ? withSide(next, 'target', {table: match, filter: ''}) : next;
}

/** The other way round. Columns are named after the source, so `columns` renames them. */
export function swapSides(
    config: CompareConfig,
    columns: DataComparePlan['columns'] = [],
): CompareConfig {
    const rename = (name: string) =>
        columns.find((column) => column.sourceName === name)?.targetName ?? name;
    return {
        ...config,
        source: config.target,
        target: config.source,
        keyColumns: config.keyColumns.map(rename),
        ignoredColumns: config.ignoredColumns.map(rename),
    };
}

/** `databases` says which sides have to name one of several databases. */
export function isCompareReady(
    config: CompareConfig,
    databases: Record<CompareSide, {required: boolean}>,
): boolean {
    return (['source', 'target'] as const).every((side) => {
        const {connectionId, database, table} = config[side];
        return connectionId && table && (database || !databases[side].required);
    });
}

export function buildCompareRequest(config: CompareConfig): DataCompareRequest {
    const {source, target} = config;
    return {
        sourceConnectionId: source.connectionId,
        ...(source.database ? {sourceDatabase: source.database} : {}),
        ...(source.schema ? {sourceSchema: source.schema} : {}),
        sourceTable: source.table,
        ...(source.filter.trim() ? {sourceFilter: source.filter} : {}),
        targetConnectionId: target.connectionId,
        ...(target.database ? {targetDatabase: target.database} : {}),
        ...(target.schema ? {targetSchema: target.schema} : {}),
        targetTable: target.table,
        ...(target.filter.trim() ? {targetFilter: target.filter} : {}),
        ...(config.keyColumns.length > 0 ? {keyColumns: config.keyColumns} : {}),
        ...(config.ignoredColumns.length > 0 ? {ignoredColumns: config.ignoredColumns} : {}),
        options: config.options,
    };
}

export function compareRef(config: CompareConfig, compareId: string): DataCompareRef {
    const {source, target} = config;
    return {
        compareId,
        sourceConnectionId: source.connectionId,
        ...(source.database ? {sourceDatabase: source.database} : {}),
        ...(source.schema ? {sourceSchema: source.schema} : {}),
        targetConnectionId: target.connectionId,
        ...(target.database ? {targetDatabase: target.database} : {}),
        ...(target.schema ? {targetSchema: target.schema} : {}),
    };
}

/** Whether both configs read the same rows and compare them the same way. */
export function sameComparison(a: CompareConfig, b: CompareConfig): boolean {
    return JSON.stringify(buildCompareRequest(a)) === JSON.stringify(buildCompareRequest(b));
}

export function compareIssueKey(issue: CompareIssue): string {
    return (ISSUE_CODES as readonly string[]).includes(issue.code)
        ? `dataCompare.issue.${issue.code}`
        : 'dataCompare.issue.unknown';
}

/** A missing plan counts as blocked: its key isn't known yet. */
export function isCompareBlocked(plan: DataComparePlan | null): boolean {
    return !plan || plan.issues.length > 0;
}

/**
 * The columns of a plan with what the config says about them. The plan is asked
 * for again after each choice, and only follows a moment later.
 */
export function chosenColumns(plan: DataComparePlan, config: CompareConfig): ComparedColumn[] {
    const {keyColumns, ignoredColumns} = config;
    return plan.columns.map((column) => {
        const isKey = keyColumns.length > 0 ? keyColumns.includes(column.sourceName) : column.isKey;
        return {...column, isKey, ignored: !isKey && ignoredColumns.includes(column.sourceName)};
    });
}

/**
 * The key column list after a click on one of them. An empty list means the
 * suggested key, so the first change starts from the columns it shows.
 */
export function toggleKeyColumn(
    plan: DataComparePlan,
    config: CompareConfig,
    name: string,
): string[] {
    return chosenColumns(plan, config)
        .filter((column) => column.isKey !== (column.sourceName === name))
        .map((column) => column.sourceName);
}

export function toggleIgnoredColumn(config: CompareConfig, name: string): string[] {
    return config.ignoredColumns.includes(name)
        ? config.ignoredColumns.filter((column) => column !== name)
        : [...config.ignoredColumns, name];
}

/** New and changed rows are selected; rows only the target has aren't. */
export function defaultSelection(): CompareSelection {
    return {
        insert: {all: true, except: []},
        update: {all: true, except: []},
        delete: {all: false, except: []},
    };
}

export function isRowSelected(selection: CompareSelection, kind: DiffKind, id: number): boolean {
    return selection[kind].all !== selection[kind].except.includes(id);
}

export function toggleRow(
    selection: CompareSelection,
    kind: DiffKind,
    id: number,
): CompareSelection {
    const {all, except} = selection[kind];
    return {
        ...selection,
        [kind]: {
            all,
            except: except.includes(id) ? except.filter((row) => row !== id) : [...except, id],
        },
    };
}

export function selectKinds(
    selection: CompareSelection,
    kinds: readonly DiffKind[],
    all: boolean,
): CompareSelection {
    const next = {...selection};
    for (const kind of kinds) next[kind] = {all, except: []};
    return next;
}

export type SelectionState = 'all' | 'some' | 'none';

function kindState({all, except}: KindSelection, count: number): SelectionState {
    if (except.length === 0) return all ? 'all' : 'none';
    if (except.length >= count) return all ? 'none' : 'all';
    return 'some';
}

/** The state of one checkbox for all the rows of these kinds. */
export function selectionState(
    selection: CompareSelection,
    kinds: readonly DiffKind[],
    counts: CompareCounts,
): SelectionState {
    const states = new Set(
        kinds
            .filter((kind) => counts[kind] > 0)
            .map((kind) => kindState(selection[kind], counts[kind])),
    );
    if (states.size === 0) return 'none';
    return states.size === 1 ? [...states][0] : 'some';
}

export function differenceCount(counts: CompareCounts, kinds = DIFF_KINDS): number {
    return kinds.reduce((total, kind) => total + counts[kind], 0);
}

/** The row `step` away from `index`, or the first (last) one from nowhere. */
export function stepRow(index: number | null, step: 1 | -1, total: number): number | null {
    if (total === 0) return null;
    if (index === null) return step === 1 ? 0 : total - 1;
    return Math.min(total - 1, Math.max(0, index + step));
}

const MIN_COLUMN_PX = 80;
const MAX_COLUMN_PX = 320;
const CHARACTER_PX = 7.5;

/** A width per column that fits its name and the values of the first rows, unless hidden. */
export function columnWidths(
    columns: DataComparePlan['columns'],
    rows: readonly CompareRow[],
    hidden: ReadonlySet<number>,
): number[] {
    return columns.map((column, index) => {
        const longest = (hidden.has(index) ? [] : rows)
            .slice(0, 100)
            .flatMap((row) => [row.source?.[index], row.target?.[index]])
            .reduce(
                (length, value) => Math.max(length, value?.text.length ?? 4),
                Math.max(column.sourceName.length, column.targetName.length) + 2,
            );
        return Math.round(
            Math.min(MAX_COLUMN_PX, Math.max(MIN_COLUMN_PX, longest * CHARACTER_PX + 20)),
        );
    });
}

/**
 * How far to scroll sideways to see what differs in a row, or null when some
 * of it is in sight.
 */
export function hiddenChange(
    row: CompareRow,
    order: readonly number[],
    widths: readonly number[],
    scrolled: number,
    visible: number,
): number | null {
    let left = 0;
    let first: number | null = null;
    for (const index of order) {
        const right = left + widths[index];
        if (row.changed.includes(index)) {
            if (left >= scrolled && right <= scrolled + visible) return null;
            first ??= left;
        }
        left = right;
    }
    return first;
}

/**
 * Splits the shown columns of one half into the key, which stays in sight, and
 * the others, which scroll. A wide key would take the whole half: only its
 * leading columns that fit in `room` stay, the first one cut when it has to be.
 */
export function freezeKey(
    columns: DataComparePlan['columns'],
    order: readonly number[],
    widths: readonly number[],
    room: number,
): {frozen: number[]; scrolling: number[]; widths: number[]} {
    const frozen: number[] = [];
    const fitted = [...widths];
    let left = Math.max(room, MIN_COLUMN_PX);
    for (const index of order) {
        if (!columns[index].isKey) break;
        if (frozen.length === 0) fitted[index] = Math.min(widths[index], left);
        if (fitted[index] > left) break;
        frozen.push(index);
        left -= fitted[index];
    }
    return {frozen, scrolling: order.slice(frozen.length), widths: fitted};
}

/** What identifies a row, for its label. Values of `hidden` columns stay hidden. */
export function rowKey(
    columns: DataComparePlan['columns'],
    row: CompareRow,
    hidden: ReadonlySet<number>,
): string {
    const values = row.target ?? row.source ?? [];
    return columns
        .flatMap((column, index) => {
            if (!column.isKey) return [];
            return hidden.has(index) ? MASKED_PLACEHOLDER : (values[index]?.text ?? 'NULL');
        })
        .join(', ');
}

/** Key columns first, then the others in table order, as positions. */
export function columnOrder(columns: DataComparePlan['columns'], hide?: ReadonlySet<number>) {
    const positions = columns.map((_, index) => index).filter((index) => !hide?.has(index));
    return [
        ...positions.filter((index) => columns[index].isKey),
        ...positions.filter((index) => !columns[index].isKey),
    ];
}

export function compareTabTitle(config: CompareConfig, fallback: string): string {
    const {source, target} = config;
    if (!source.table) return fallback;
    if (!target.table || target.table === source.table) return `${source.table} ⇄`;
    return `${source.table} ⇄ ${target.table}`;
}

/**
 * The databases saved with a connection that browses databases, or null when
 * it has a single one. An empty list means every database on the server.
 */
export function browsedDatabases(
    connection: SavedConnection | undefined,
    capabilities: DriverCapabilities | null | undefined,
): string[] | null {
    if (!connection) return null;
    const {database} = connection.params;
    if (!hasOptedIntoDatabaseSelection(capabilities, database)) return null;
    const databases = getDatabaseList(database);
    return databases.length === 1 ? null : databases;
}

/** Connections whose tables can be read with a SELECT by an installed driver. */
export function comparableConnections(
    connections: readonly SavedConnection[],
    drivers: PluginManifest[],
): SavedConnection[] {
    return connections.filter((connection) => {
        const manifest = findDriverManifest(connection.params.driver, drivers);
        return manifest !== null && supportsTableExport(manifest.capabilities);
    });
}

/**
 * The side a table of the explorer fills in. Where one connection browses
 * several databases without schemas, the explorer names the database as the
 * schema.
 */
export function sideFromTable(
    table: {connectionId: string; table?: string; schema?: string; database?: string},
    capabilities: DriverCapabilities | null | undefined,
): Partial<CompareSideConfig> {
    const flat = isMultiDatabaseCapable(capabilities);
    return {
        connectionId: table.connectionId,
        table: table.table ?? '',
        database: table.database ?? (flat ? table.schema : undefined) ?? '',
        schema: flat ? '' : (table.schema ?? ''),
    };
}
