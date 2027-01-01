import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import type {ForeignKey, Index, TableColumn} from '@/types/schema';
import {quoteIdentifier, quoteTableRef} from '@/utils/identifiers';
import {isJsonColumn} from '@/utils/json';
import {quoteSqlString, sqlBooleanLiteral} from '@/utils/sqlLiteral';
import {isDialect, normalizeDialect, type Dialect} from '@/utils/sqlSplitter';

export type DriverRef = string | PluginManifest | DriverCapabilities | null | undefined;

export type GeneratorKind =
    | 'skip'
    | 'integer'
    | 'float'
    | 'text'
    | 'email'
    | 'name'
    | 'uuid'
    | 'date'
    | 'datetime'
    | 'time'
    | 'year'
    | 'boolean'
    | 'enum'
    | 'foreignKey';

export interface ColumnForeignKeySpec {
    refTable: string;
    refColumn: string;
    refSchema?: string | null;
    values: unknown[];
    /** Shared key identifying a composite FK group when sampling complete tuples. */
    groupKey?: string;
    /** Co-sampled parent row tuples keyed by child `column_name`. */
    tupleValues?: ReadonlyArray<Record<string, unknown>>;
}

export interface ForeignKeyGroup {
    groupKey: string;
    refTable: string;
    refSchema?: string | null;
    columns: ForeignKey[];
}

export interface ColumnGeneratorConfig {
    columnName: string;
    dataType: string;
    nullable: boolean;
    isAutoIncrement: boolean;
    isGenerated: boolean;
    /** The default is a literal (`'x'`, `0`), which a skipped column takes in every row. */
    hasLiteralDefault?: boolean;
    kind: GeneratorKind;
    /** Percentage 0..100 for NULL values when nullable is true. */
    nullRatio: number;
    intMin: number;
    intMax: number;
    floatMin: number;
    floatMax: number;
    floatDecimals: number;
    dateMin: string;
    dateMax: string;
    enumValues: string[];
    maxLength?: number;
    foreignKey?: ColumnForeignKeySpec;
}

/** One column of a primary key or unique index; `prefixLength` is MySQL's `UNIQUE (email(10))`. */
export interface UniqueKeyPart {
    column: string;
    prefixLength?: number;
}

export type UniqueKey = UniqueKeyPart[];

export interface GeneratedRowsOptions {
    columns: ColumnGeneratorConfig[];
    rowCount: number;
    seed?: string | number;
    /** Keys whose values must not repeat across the generated rows. */
    uniqueKeys?: readonly UniqueKey[];
}

/** A unique key still repeated after `MAX_UNIQUE_ATTEMPTS` draws of the same row. */
export class RepeatedUniqueKeyError extends Error {
    readonly columns: string[];

    constructor(columns: string[]) {
        super(`Could not generate distinct values for ${columns.join(', ')}.`);
        this.name = 'RepeatedUniqueKeyError';
        this.columns = columns;
    }
}

export interface BuildInsertStatementsOptions {
    tableName: string;
    schema?: string | null;
    columns: ColumnGeneratorConfig[];
    rows: Record<string, unknown>[];
    driver: DriverRef;
    batchSize?: number;
}

export interface TransactionStatements {
    begin: string | null;
    commit: string;
    rollback: string;
}

const DEFAULT_BATCH_SIZE = 100;
const FIRST_NAMES = [
    'Alice',
    'Liam',
    'Elena',
    'Noah',
    'Maya',
    'Lucas',
    'Sofia',
    'Ethan',
    'Clara',
    'Mateo',
];
const LAST_NAMES = [
    'Novak',
    'Mercer',
    'Ivanova',
    'Bennett',
    'Kowalski',
    'Sato',
    'Morales',
    'Fischer',
    'Petrov',
    'Lindqvist',
];
const SAMPLE_WORDS = [
    'alpha',
    'beacon',
    'cedar',
    'delta',
    'ember',
    'falcon',
    'granite',
    'harbor',
    'indigo',
    'jasper',
    'kestrel',
    'lumen',
    'meadow',
    'nexus',
    'orchid',
    'prism',
];
const DEFAULT_DATE_MIN = '2020-01-01';
const DEFAULT_DATE_MAX = '2026-12-31';
const DEFAULT_INT_MAX = 10000;
const DEFAULT_FLOAT_MAX = 1000;

/** Resolves the declared SQL dialect for a built-in driver string or plugin capabilities. */
export function resolveDeclaredDialect(driver: DriverRef): Dialect {
    if (typeof driver === 'object' && driver !== null) {
        const caps = 'capabilities' in driver ? driver.capabilities : driver;
        const ext = caps?.sql_syntax?.extends;
        if (isDialect(ext)) return ext;
        if (isDialect(caps?.sql_dialect)) return caps.sql_dialect;
        if ('id' in driver && typeof driver.id === 'string') {
            return normalizeDialect(driver.id);
        }
        return 'postgres';
    }
    return normalizeDialect(driver ?? 'postgres');
}

/** Deterministic FNV-1a 32-bit hash for string seeds, combined with Mulberry32 PRNG. */
export function createPrng(seed?: string | number): () => number {
    let state: number;
    if (seed !== undefined && seed !== '') {
        const text = String(seed);
        let hash = 2166136261;
        for (let i = 0; i < text.length; i += 1) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        state = hash >>> 0 || 1;
    } else {
        state = Math.floor(Math.random() * 0xffffffff) >>> 0 || 1;
    }

    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Extracts allowed string literals from enum('a','b') / set('a','b') column declarations. */
export function parseEnumValues(typeString: string): string[] {
    const match = /^\s*(?:enum|set)\s*\((.+)\)\s*$/i.exec(typeString);
    if (!match?.[1]) return [];
    const values: string[] = [];
    const literalPattern = /'((?:[^'\\]|''|\\.)*)'/g;
    let found = literalPattern.exec(match[1]);
    while (found !== null) {
        values.push(found[1].replace(/''/g, "'").replace(/\\'/g, "'"));
        found = literalPattern.exec(match[1]);
    }
    return values;
}

/** TIME / TIMETZ, plus INTERVAL: most take 'HH:MM:SS', and INTERVAL must not match "int". */
function isTimeOfDayType(baseType: string): boolean {
    return (
        baseType === 'time' ||
        baseType === 'timetz' ||
        baseType.startsWith('time ') ||
        baseType.startsWith('interval')
    );
}

/**
 * The values typed in the Enum input, split on commas. A value that starts a
 * valid JSON object or array, such as `{"a":1,"b":2}`, keeps its commas.
 */
export function splitEnumDraft(draft: string): string[] {
    const values: string[] = [];
    let jsonFrom = 0;
    for (let start = 0; start <= draft.length;) {
        const close = start >= jsonFrom ? jsonContainerClose(draft, start) : NOT_JSON;
        const isJson = close >= 0 && isJsonText(draft.slice(start, close + 1));
        // A non-JSON bracket span is scanned once; values starting inside it are plain text.
        if (close !== NOT_JSON && !isJson) {
            jsonFrom = close === UNCLOSED ? draft.length + 1 : close + 1;
        }
        const end = enumValueEnd(draft, isJson ? close + 1 : start);
        values.push(draft.slice(start, end));
        start = end + 1;
    }
    return values.map((v) => v.trim()).filter(Boolean);
}

/** Index of the first comma at or after `from`, or the end of the draft. */
function enumValueEnd(draft: string, from: number): number {
    const comma = draft.indexOf(',', from);
    return comma < 0 ? draft.length : comma;
}

const NOT_JSON = -1;
const UNCLOSED = -2;

/** Index of the bracket that closes a JSON object or array opened at `start`, else NOT_JSON or UNCLOSED. */
function jsonContainerClose(draft: string, start: number): number {
    let open = start;
    while (open < draft.length && /\s/.test(draft[open])) open += 1;
    if (draft[open] !== '[' && draft[open] !== '{') return NOT_JSON;
    let depth = 0;
    let inString = false;
    for (let i = open; i < draft.length; i += 1) {
        const ch = draft[i];
        if (inString) {
            if (ch === '\\') i += 1;
            else if (ch === '"') inString = false;
        } else if (ch === '"') inString = true;
        else if (ch === '[' || ch === '{') depth += 1;
        else if ((ch === ']' || ch === '}') && --depth === 0) return i;
    }
    return UNCLOSED;
}

function inferKindFromTypeAndName(
    col: TableColumn,
    enumValues: string[],
): Exclude<GeneratorKind, 'skip' | 'foreignKey'> {
    if (enumValues.length > 0) return 'enum';
    const rawType = (col.full_type ?? col.data_type).toLowerCase();
    const baseType = col.data_type.toLowerCase();
    const name = col.name.toLowerCase();

    if (
        baseType === 'bool' ||
        baseType === 'boolean' ||
        rawType.includes('tinyint(1)') ||
        baseType === 'bit'
    ) {
        return 'boolean';
    }
    if (baseType.includes('uuid') || /(^|_)(uuid|guid)(_|$)/.test(name)) {
        return 'uuid';
    }
    if (
        rawType.includes('datetime') ||
        rawType.includes('timestamp') ||
        rawType.includes('timestamptz')
    ) {
        return 'datetime';
    }
    if (baseType === 'date') {
        return 'date';
    }
    if (isTimeOfDayType(baseType)) {
        return 'time';
    }
    if (baseType === 'year') {
        return 'year';
    }
    if (
        /(^|_)(int|integer|bigint|smallint|tinyint|mediumint|int2|int4|int8|serial|bigserial|smallserial)/.test(
            baseType,
        ) ||
        baseType.includes('int')
    ) {
        return 'integer';
    }
    if (
        rawType.includes('decimal') ||
        rawType.includes('numeric') ||
        rawType.includes('float') ||
        rawType.includes('double') ||
        rawType.includes('real') ||
        rawType.includes('money')
    ) {
        return 'float';
    }
    if (name.includes('email') || name.includes('e_mail')) {
        return 'email';
    }
    if (
        name === 'name' ||
        name === 'username' ||
        name === 'full_name' ||
        name === 'fullname' ||
        name === 'first_name' ||
        name === 'last_name' ||
        name === 'author'
    ) {
        return 'name';
    }
    return 'text';
}

/** The default integer maximum, lowered to what a TINYINT holds (127, or 255 unsigned). */
function suggestedIntMax(col: TableColumn): number {
    if (col.data_type.toLowerCase() !== 'tinyint') return DEFAULT_INT_MAX;
    return /\bunsigned\b/i.test(col.full_type ?? '') ? 255 : 127;
}

/** The default decimal maximum, lowered to the largest value a DECIMAL(p,s) holds (9.99 for 3,2). */
function suggestedFloatMax(col: TableColumn): number {
    const {numeric_precision: precision, numeric_scale: scale} = col;
    if (typeof precision !== 'number' || typeof scale !== 'number') return DEFAULT_FLOAT_MAX;
    return Math.min(DEFAULT_FLOAT_MAX, 10 ** (precision - scale) - 10 ** -scale);
}

/** Groups single or composite foreign keys sharing the same constraint name/table. */
export function groupForeignKeys(foreignKeys: readonly ForeignKey[]): ForeignKeyGroup[] {
    const groups = new Map<string, ForeignKeyGroup>();
    foreignKeys.forEach((fk, index) => {
        const key =
            fk.name && fk.name.trim() !== ''
                ? `fk:${fk.name}:${fk.ref_schema ?? ''}:${fk.ref_table}`
                : `single:${index}:${fk.column_name}`;
        let group = groups.get(key);
        if (!group) {
            group = {
                groupKey: key,
                refTable: fk.ref_table,
                refSchema: fk.ref_schema,
                columns: [],
            };
            groups.set(key, group);
        }
        group.columns.push(fk);
    });
    for (const group of groups.values()) {
        group.columns.sort((a, b) => (a.seq_in_fk ?? 0) - (b.seq_in_fk ?? 0));
    }
    return Array.from(groups.values());
}

/** Suggests a column generator configuration from column schema and foreign keys. */
export function suggestColumnGenerator(
    col: TableColumn,
    foreignKeys: readonly ForeignKey[] = [],
    fkValuesByColumn: Readonly<Record<string, unknown[]>> = {},
    fkTuplesByGroup: Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>> = {},
): ColumnGeneratorConfig {
    const enumValues = parseEnumValues(col.full_type ?? col.data_type);
    const fkGroups = groupForeignKeys(foreignKeys);
    const matchedGroup = fkGroups.find((g) =>
        g.columns.some(
            (candidate) => candidate.column_name.toLowerCase() === col.name.toLowerCase(),
        ),
    );
    const fk = matchedGroup?.columns.find(
        (candidate) => candidate.column_name.toLowerCase() === col.name.toLowerCase(),
    );
    const isGenerated = col.is_generated === true;
    const isSkippedBySchema = col.is_auto_increment || isGenerated;

    let kind: GeneratorKind;
    if (isSkippedBySchema) {
        kind = 'skip';
    } else if (fk) {
        kind = 'foreignKey';
    } else {
        kind = inferKindFromTypeAndName(col, enumValues);
    }

    const tupleValues =
        matchedGroup && matchedGroup.columns.length > 1
            ? fkTuplesByGroup[matchedGroup.groupKey]
            : undefined;
    const values = tupleValues
        ? tupleValues
              .map((row) => row[col.name] ?? (fk ? row[fk.column_name] : undefined))
              .filter((v) => v !== null && v !== undefined)
        : (fkValuesByColumn[col.name] ?? []);

    return {
        columnName: col.name,
        dataType: col.full_type ?? col.data_type,
        nullable: col.is_nullable,
        isAutoIncrement: col.is_auto_increment,
        isGenerated,
        hasLiteralDefault: hasLiteralDefault(col),
        kind,
        nullRatio: col.is_nullable && !isSkippedBySchema ? 10 : 0,
        intMin: 1,
        intMax: suggestedIntMax(col),
        floatMin: 0,
        floatMax: suggestedFloatMax(col),
        floatDecimals: col.numeric_scale ?? 2,
        dateMin: DEFAULT_DATE_MIN,
        dateMax: DEFAULT_DATE_MAX,
        enumValues,
        maxLength: col.character_maximum_length,
        ...(fk
            ? {
                  foreignKey: {
                      refTable: fk.ref_table,
                      refColumn: fk.ref_column,
                      refSchema: fk.ref_schema,
                      values,
                      ...(matchedGroup && matchedGroup.columns.length > 1
                          ? {groupKey: matchedGroup.groupKey, tupleValues}
                          : {}),
                  },
              }
            : {}),
    };
}

/** A quoted string (only `''` escapes a quote) or a number, maybe in SQLite's parentheses. */
function hasLiteralDefault(col: TableColumn): boolean {
    let sql = col.default_sql?.trim() ?? '';
    while (sql.startsWith('(') && sql.endsWith(')')) sql = sql.slice(1, -1).trim();
    return /^'(?:[^']|'')*'$/.test(sql) || /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(sql);
}

/**
 * The primary key and unique indexes as keys over their columns. Expression
 * and partial indexes are left out: their values and WHERE clauses cannot be
 * computed here.
 */
export function findUniqueKeys(
    columns: readonly TableColumn[],
    indexes: readonly Index[],
): UniqueKey[] {
    const partsByIndex = new Map<string, Index[]>();
    for (const index of indexes) {
        if (!index.is_unique && !index.is_primary) continue;
        partsByIndex.set(index.name, [...(partsByIndex.get(index.name) ?? []), index]);
    }
    const keys = [...partsByIndex.values()]
        .filter((parts) => !parts.some((part) => part.is_expression || part.is_partial))
        .map((parts) =>
            parts.map((part) => ({
                column: part.column_name,
                ...(part.prefix_length ? {prefixLength: part.prefix_length} : {}),
            })),
        );
    // Without index metadata, the primary key still comes from the columns.
    const pkColumns = columns.filter((col) => col.is_pk);
    if (pkColumns.length > 0 && !indexes.some((index) => index.is_primary)) {
        keys.push(pkColumns.map((col) => ({column: col.name})));
    }
    return keys;
}

/**
 * A lone `INTEGER PRIMARY KEY` is SQLite's rowid. A DESC key or a WITHOUT ROWID
 * table is no rowid alias, and then SQLite lists an index for the primary key.
 */
function isRowidColumn(
    col: TableColumn | undefined,
    indexes: readonly Index[],
): col is TableColumn {
    return (
        col?.data_type.trim().toUpperCase() === 'INTEGER' &&
        !indexes.some((index) => index.is_primary)
    );
}

/**
 * Marks SQLite's rowid column as auto-increment: SQLite numbers it when the
 * INSERT leaves it out. Without index metadata the column keeps its values.
 */
export function markSqliteRowidColumn(
    columns: readonly TableColumn[],
    indexes: readonly Index[] | null,
    foreignKeys: readonly ForeignKey[],
    driver: DriverRef,
): readonly TableColumn[] {
    const pkColumns = columns.filter((col) => col.is_pk);
    const rowidColumn = pkColumns.length === 1 ? pkColumns[0] : undefined;
    if (
        resolveDeclaredDialect(driver) !== 'sqlite' ||
        indexes === null ||
        !isRowidColumn(rowidColumn, indexes) ||
        referencesParent(rowidColumn, foreignKeys)
    ) {
        return columns;
    }
    return columns.map((col) => (col === rowidColumn ? {...col, is_auto_increment: true} : col));
}

/** The SQLite rowid left to SQLite, and whether its schema allows NULL. */
export interface RowidColumn {
    name: string;
    nullable: boolean;
}

/**
 * Leaves the rowid to SQLite while another column is inserted. Once every other
 * column is skipped the INSERT still needs one column, so the rowid gets only
 * NULLs, which SQLite numbers after the existing rows (also when NOT NULL).
 */
export function keepRowidInserted(
    configs: ColumnGeneratorConfig[],
    rowid: RowidColumn | null,
): ColumnGeneratorConfig[] {
    if (rowid === null) return configs;
    const othersSkipped = configs.every(
        (cfg) => cfg.columnName === rowid.name || cfg.kind === 'skip' || cfg.isGenerated,
    );
    // Back on Skip, the rowid shows its schema's nullability again.
    const patch: Partial<ColumnGeneratorConfig> = othersSkipped
        ? {kind: 'integer', nullable: true, nullRatio: 100}
        : {kind: 'skip', nullable: rowid.nullable, nullRatio: 0};
    return configs.map((cfg) => (cfg.columnName === rowid.name ? {...cfg, ...patch} : cfg));
}

/** A key that is also a foreign key takes its values from the parent table. */
function referencesParent(col: TableColumn, foreignKeys: readonly ForeignKey[]): boolean {
    return foreignKeys.some((fk) => fk.column_name.toLowerCase() === col.name.toLowerCase());
}

const MAX_UNIQUE_ATTEMPTS = 100;

/** MySQL index prefixes count characters (code points), not UTF-16 units. */
function leadingCharacters(value: string, count: number): string {
    return Array.from(value).slice(0, count).join('');
}

/** The row's value for a key, or null when a key column is NULL (NULLs may repeat). */
function uniqueKeyValue(row: Record<string, unknown>, key: UniqueKey): string | null {
    const values = key.map(({column, prefixLength}) => {
        const value = row[column];
        return typeof value === 'string' && prefixLength
            ? leadingCharacters(value, prefixLength)
            : value;
    });
    return values.some((value) => value === null || value === undefined)
        ? null
        : JSON.stringify(values);
}

function randomInt(rng: () => number, min: number, max: number): number {
    const lo = Math.ceil(Math.min(min, max));
    const hi = Math.floor(Math.max(min, max));
    return Math.floor(rng() * (hi - lo + 1)) + lo;
}

function formatUuidV4(rng: () => number): string {
    const bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) {
        bytes[i] = Math.floor(rng() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
    return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

function parseDateMs(isoDate: string, fallback: string): number {
    const parsed = Date.parse(isoDate);
    if (Number.isFinite(parsed)) return parsed;
    return Date.parse(fallback);
}

/** A random instant between the column's date range bounds. */
function randomDateMs(col: ColumnGeneratorConfig, rng: () => number): number {
    const lo = parseDateMs(col.dateMin, DEFAULT_DATE_MIN);
    const hi = parseDateMs(col.dateMax, DEFAULT_DATE_MAX);
    return Math.min(lo, hi) + rng() * Math.abs(hi - lo);
}

const MYSQL_YEAR_MIN = 1901;
const MYSQL_YEAR_MAX = 2155;

/** A year in the date range, kept inside MySQL YEAR's 1901-2155 (others fail with 1264 or become 20xx). */
function randomMysqlYear(col: ColumnGeneratorConfig, rng: () => number): number {
    const clampYear = (ms: number) =>
        Math.min(Math.max(new Date(ms).getUTCFullYear(), MYSQL_YEAR_MIN), MYSQL_YEAR_MAX);
    const lo = clampYear(parseDateMs(col.dateMin, DEFAULT_DATE_MIN));
    const hi = clampYear(parseDateMs(col.dateMax, DEFAULT_DATE_MAX));
    return randomInt(rng, lo, hi);
}

const SECONDS_PER_DAY = 24 * 60 * 60;

/** Formats seconds since midnight as 'HH:MM:SS'. */
function formatTimeOfDay(totalSeconds: number): string {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}

/** PostgreSQL INTERVAL YEAR / MONTH / YEAR TO MONTH drops any time of day, so it needs years and months. */
function isYearMonthInterval(dataType: string): boolean {
    return /^interval\s+(year|month)\b/i.test(dataType);
}

/** 'N years M months', never zero even when only the year field is kept. */
function randomYearMonthInterval(rng: () => number): string {
    return `${randomInt(rng, 1, 9)} years ${randomInt(rng, 1, 11)} months`;
}

function generateValueForColumn(
    col: ColumnGeneratorConfig,
    rowIndex: number,
    rng: () => number,
    pickedGroupTuples: Map<string, Record<string, unknown> | undefined>,
): unknown {
    if (col.kind === 'skip' || col.isGenerated) return undefined;

    if (col.kind === 'foreignKey') {
        const tupleValues = col.foreignKey?.tupleValues;
        const groupKey = col.foreignKey?.groupKey;
        if (tupleValues && groupKey) {
            if (tupleValues.length === 0) {
                return col.nullable ? null : undefined;
            }
            if (!pickedGroupTuples.has(groupKey)) {
                pickedGroupTuples.set(
                    groupKey,
                    tupleValues[Math.floor(rng() * tupleValues.length)],
                );
            }
            if (col.nullable && col.nullRatio > 0 && rng() * 100 < col.nullRatio) {
                return null;
            }
            const tuple = pickedGroupTuples.get(groupKey);
            return tuple?.[col.columnName];
        }

        const parentValues = col.foreignKey?.values ?? [];
        if (parentValues.length === 0) {
            return col.nullable ? null : undefined;
        }
        const picked = parentValues[Math.floor(rng() * parentValues.length)];
        if (col.nullable && col.nullRatio > 0 && rng() * 100 < col.nullRatio) {
            return null;
        }
        return picked;
    }

    if (col.nullable && col.nullRatio > 0 && rng() * 100 < col.nullRatio) {
        return null;
    }

    switch (col.kind) {
        case 'integer':
            return randomInt(rng, col.intMin, col.intMax);
        case 'float': {
            const lo = Math.min(col.floatMin, col.floatMax);
            const hi = Math.max(col.floatMin, col.floatMax);
            const decimals = Math.max(0, Math.min(8, Math.trunc(col.floatDecimals)));
            const value = lo + rng() * (hi - lo);
            return Number(value.toFixed(decimals));
        }
        case 'boolean':
            return rng() >= 0.5;
        case 'uuid':
            return formatUuidV4(rng);
        case 'date':
            return new Date(randomDateMs(col, rng)).toISOString().slice(0, 10);
        case 'datetime':
            return new Date(randomDateMs(col, rng)).toISOString().slice(0, 19).replace('T', ' ');
        case 'time':
            if (isYearMonthInterval(col.dataType)) return randomYearMonthInterval(rng);
            return formatTimeOfDay(randomInt(rng, 0, SECONDS_PER_DAY - 1));
        case 'year':
            return randomMysqlYear(col, rng);
        case 'email': {
            const first = FIRST_NAMES[Math.floor(rng() * FIRST_NAMES.length)].toLowerCase();
            const last = LAST_NAMES[Math.floor(rng() * LAST_NAMES.length)].toLowerCase();
            const suffix = randomInt(rng, 10, 999);
            const email = `${first}.${last}${suffix}@example.com`;
            return col.maxLength && col.maxLength > 0 ? email.slice(0, col.maxLength) : email;
        }
        case 'name': {
            const first = FIRST_NAMES[Math.floor(rng() * FIRST_NAMES.length)];
            const last = LAST_NAMES[Math.floor(rng() * LAST_NAMES.length)];
            const fullName = `${first} ${last}`;
            return col.maxLength && col.maxLength > 0 ? fullName.slice(0, col.maxLength) : fullName;
        }
        case 'enum': {
            if (col.enumValues.length === 0) return 'value';
            return col.enumValues[Math.floor(rng() * col.enumValues.length)];
        }
        case 'text':
        default: {
            const w1 = SAMPLE_WORDS[Math.floor(rng() * SAMPLE_WORDS.length)];
            const w2 = SAMPLE_WORDS[Math.floor(rng() * SAMPLE_WORDS.length)];
            const text = `${w1}_${w2}_${rowIndex + 1}`;
            return col.maxLength && col.maxLength > 0 ? text.slice(0, col.maxLength) : text;
        }
    }
}

function isJsonText(text: string): boolean {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}

/** Keeps values the user typed in a custom list when they are already JSON. */
function isTypedJsonValue(col: ColumnGeneratorConfig, value: unknown): boolean {
    return col.kind === 'enum' && typeof value === 'string' && isJsonText(value);
}

/** A JSON column only takes JSON text, so the generated value is encoded once. */
function encodeForJsonColumn(col: ColumnGeneratorConfig, value: unknown): unknown {
    if (value === null || !isJsonColumn(col.dataType)) return value;
    // Parent key values come from the database as they are stored.
    if (col.kind === 'foreignKey' || isTypedJsonValue(col, value)) return value;
    return JSON.stringify(value);
}

function generateRow(
    columns: readonly ColumnGeneratorConfig[],
    rowIndex: number,
    rng: () => number,
): Record<string, unknown> {
    const row: Record<string, unknown> = {};
    const pickedGroupTuples = new Map<string, Record<string, unknown> | undefined>();
    for (const col of columns) {
        const value = generateValueForColumn(col, rowIndex, rng, pickedGroupTuples);
        if (value !== undefined) {
            row[col.columnName] = encodeForJsonColumn(col, value);
        }
    }
    return row;
}

function isSkipped(col: ColumnGeneratorConfig | undefined): boolean {
    return !col || col.kind === 'skip' || col.isGenerated;
}

/** A key's columns, and the parts the generated rows must keep distinct. */
interface CheckedKey {
    columns: string[];
    parts: UniqueKey;
}

/**
 * A skipped column surely gets the same value in every row: its literal
 * default. Auto-increment and generated values are new in each row.
 */
function takesOneValue(col: ColumnGeneratorConfig | undefined): boolean {
    if (!col || col.isAutoIncrement || col.isGenerated) return false;
    return !!col.hasLiteralDefault;
}

/**
 * The key to check, or null when the database decides. Skipped columns with
 * one value in every row leave only the other parts to differ (none at all:
 * one row only). Any other skipped column may differ per row or be NULL.
 */
function keyToCheck(
    key: UniqueKey,
    configByName: ReadonlyMap<string, ColumnGeneratorConfig>,
): CheckedKey | null {
    const skipped = key.filter((part) => isSkipped(configByName.get(part.column)));
    if (!skipped.every((part) => takesOneValue(configByName.get(part.column)))) return null;
    return {
        columns: key.map((part) => part.column),
        parts: key.filter((part) => !skipped.includes(part)),
    };
}

/** Draws the row again while one of its keys repeats an earlier row's; throws when it keeps repeating. */
function generateDistinctRow(
    columns: readonly ColumnGeneratorConfig[],
    rowIndex: number,
    rng: () => number,
    keys: readonly CheckedKey[],
    usedValuesByKey: ReadonlyArray<Set<string>>,
): Record<string, unknown> {
    for (let attempt = 1; ; attempt += 1) {
        const row = generateRow(columns, rowIndex, rng);
        const values = keys.map((key) => uniqueKeyValue(row, key.parts));
        const repeated = values.findIndex(
            (value, k) => value !== null && usedValuesByKey[k].has(value),
        );
        if (repeated === -1) {
            values.forEach((value, k) => value !== null && usedValuesByKey[k].add(value));
            return row;
        }
        if (attempt >= MAX_UNIQUE_ATTEMPTS) {
            throw new RepeatedUniqueKeyError(keys[repeated].columns);
        }
    }
}

/** Generates `rowCount` test rows using the column configs and optional deterministic seed. */
export function generateTestRows({
    columns,
    rowCount,
    seed,
    uniqueKeys = [],
}: GeneratedRowsOptions): Record<string, unknown>[] {
    const count = Math.max(0, Math.trunc(rowCount));
    const rng = createPrng(seed);
    const activeColumns = columns.filter((col) => !isSkipped(col));
    const configByName = new Map(columns.map((col) => [col.columnName, col]));
    const keys = uniqueKeys
        .map((key) => keyToCheck(key, configByName))
        .filter((key): key is CheckedKey => key !== null);
    const usedValuesByKey = keys.map(() => new Set<string>());
    const rows: Record<string, unknown>[] = [];

    for (let i = 0; i < count; i += 1) {
        rows.push(generateDistinctRow(activeColumns, i, rng, keys, usedValuesByKey));
    }
    return rows;
}

/** Formats a single JS value as a SQL literal matching the driver's declared dialect & syntax. */
export function formatGeneratedSqlLiteral(value: unknown, driver: DriverRef): string {
    if (value === null || value === undefined) return 'NULL';
    if (typeof value === 'number') {
        return Number.isFinite(value) ? String(value) : 'NULL';
    }
    if (typeof value === 'boolean') {
        return sqlBooleanLiteral(value, driver);
    }
    if (typeof value === 'object') {
        return quoteSqlString(JSON.stringify(value), driver);
    }
    return quoteSqlString(String(value), driver);
}

/** Returns transaction control SQL appropriate for the driver's declared SQL dialect. */
export function transactionStatementsForDriver(driver: DriverRef): TransactionStatements {
    const dialect = resolveDeclaredDialect(driver);
    switch (dialect) {
        case 'mssql':
            return {
                begin: 'BEGIN TRANSACTION',
                commit: 'COMMIT TRANSACTION',
                rollback: 'ROLLBACK TRANSACTION',
            };
        case 'mysql':
            return {
                begin: 'START TRANSACTION',
                commit: 'COMMIT',
                rollback: 'ROLLBACK',
            };
        case 'oracle':
            return {
                begin: null,
                commit: 'COMMIT',
                rollback: 'ROLLBACK',
            };
        case 'postgres':
        case 'sqlite':
        case 'generic':
        default:
            return {
                begin: 'BEGIN',
                commit: 'COMMIT',
                rollback: 'ROLLBACK',
            };
    }
}

/**
 * Builds batched multi-row INSERT statements following the driver's declared
 * `identifier_quote`, `sql_dialect` and `sql_syntax`.
 */
export function buildBatchInsertStatements({
    tableName,
    schema,
    columns,
    rows,
    driver,
    batchSize = DEFAULT_BATCH_SIZE,
}: BuildInsertStatementsOptions): string[] {
    if (rows.length === 0) return [];
    const targetColumns = columns.filter(
        (col) => col.kind !== 'skip' && !col.isGenerated && col.columnName in rows[0],
    );
    if (targetColumns.length === 0) return [];

    const size = Math.max(1, Math.trunc(batchSize));
    const tableSql = quoteTableRef(tableName, driver, schema ?? undefined);
    const columnListSql = targetColumns
        .map((col) => quoteIdentifier(col.columnName, driver))
        .join(', ');
    const dialect = resolveDeclaredDialect(driver);

    const rowTuples = rows.map(
        (row) =>
            `(${targetColumns
                .map((col) => formatGeneratedSqlLiteral(row[col.columnName], driver))
                .join(', ')})`,
    );

    const statements: string[] = [];
    for (let i = 0; i < rowTuples.length; i += size) {
        const chunk = rowTuples.slice(i, i + size);
        if (dialect === 'oracle') {
            const intoClauses = chunk
                .map((tuple) => `INTO ${tableSql} (${columnListSql}) VALUES ${tuple}`)
                .join(' ');
            statements.push(`INSERT ALL ${intoClauses} SELECT 1 FROM DUAL`);
        } else {
            statements.push(
                `INSERT INTO ${tableSql} (${columnListSql}) VALUES ${chunk.join(', ')}`,
            );
        }
    }
    return statements;
}

/**
 * Builds a SELECT query to sample up to `limit` distinct existing parent rows
 * for a single or composite foreign key constraint.
 */
export function buildForeignKeyGroupSampleQuery(
    fkGroup: readonly ForeignKey[],
    driver: DriverRef,
    sourceSchema?: string | null,
    resolvedRefSchema?: string | null,
    limit = 100,
): string {
    if (fkGroup.length === 0) return '';
    const first = fkGroup[0];
    const schema =
        resolvedRefSchema !== undefined
            ? resolvedRefSchema
            : (first.ref_schema ?? sourceSchema ?? undefined);
    const tableSql = quoteTableRef(first.ref_table, driver, schema);
    const quotedCols = fkGroup.map((fk) => quoteIdentifier(fk.ref_column, driver));
    const selectListSql = quotedCols.join(', ');
    const whereClauseSql = quotedCols.map((colSql) => `${colSql} IS NOT NULL`).join(' AND ');
    const dialect = resolveDeclaredDialect(driver);
    const n = Math.max(1, Math.trunc(limit));

    if (dialect === 'mssql') {
        return `SELECT DISTINCT TOP ${n} ${selectListSql} FROM ${tableSql} WHERE ${whereClauseSql}`;
    }
    if (dialect === 'oracle') {
        return `SELECT DISTINCT ${selectListSql} FROM ${tableSql} WHERE ${whereClauseSql} FETCH FIRST ${n} ROWS ONLY`;
    }
    return `SELECT DISTINCT ${selectListSql} FROM ${tableSql} WHERE ${whereClauseSql} LIMIT ${n}`;
}

/** Builds a SELECT query to sample up to `limit` distinct existing values of a parent FK column. */
export function buildForeignKeySampleQuery(
    fk: ForeignKey,
    driver: DriverRef,
    sourceSchema?: string | null,
    resolvedRefSchema?: string | null,
    limit = 100,
): string {
    return buildForeignKeyGroupSampleQuery([fk], driver, sourceSchema, resolvedRefSchema, limit);
}
