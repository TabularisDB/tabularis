import {NON_REFERENCE_WORDS, OPERAND_END_WORDS, type RelationRequest} from '@/utils/sqlDiagnostics';
import type {SqlFormatContext} from '@/utils/sqlFormatStyles';
import type {Dialect, DialectInput, QuoteRule} from '@/utils/sqlSplitter';
import type {SqlSyntax} from '@/utils/sqlSyntax';
import type {FromSource} from './fromClause';
import {
    aliasName,
    dialectName,
    findSelectScopes,
    findTokenOwners,
    labelScopeRegions,
    scanSqlStatements,
    scopesAt,
    type ScopeRegion,
    type SelectScope,
    type SqlScan,
} from './selectScopes';
import {findSourceColumns, findSourceTables} from './tableColumns';
import {applyTextEdits, type SqlTextEdit, type TextRange} from './textEdits';
import {findClosingParen, isSymbol, isWord, tokenName, type SqlToken} from './tokens';

interface QualifyOptions {
    /** Only qualify names inside this range of `sql`. */
    range?: TextRange;
}

/** How the dialect matches an unquoted column name against the stored one. */
type CaseRule = 'insensitive' | 'lower' | 'upper' | 'exact';

/** What qualifying one statement needs besides its tokens. */
interface QualifyEnv {
    scan: SqlScan;
    tableColumns: Record<string, string[]>;
    caseRule: CaseRule;
    range?: TextRange;
}

/** One statement's tokens and query blocks. */
interface ParsedStatement {
    tokens: readonly SqlToken[];
    scopes: SelectScope[];
    owners: Array<SelectScope | undefined>;
    /** Tokens that are never qualified, whatever their clause. */
    blocked: Set<SqlToken>;
}

/** A source with its loaded columns. */
interface KnownSource {
    source: FromSource;
    columns: string[];
    /** The alias or table name as written, used as the qualifier. */
    qualifier: string;
}

// Words that may stand where a column could, as a type (`CONVERT(x, DATE)`), a
// unit (`TIMESTAMPDIFF(DAY, ...)`) or a mode (`IN BOOLEAN MODE`). A column with
// such a name is only qualified when it is quoted.
const KEYWORD_LIKE = new Set(
    `
    bit bool boolean tinyint smallint mediumint int integer bigint int2 int4 int8 serial bigserial
    decimal dec numeric fixed number float float4 float8 double real precision signed unsigned
    char character varchar varchar2 nchar nvarchar nvarchar2 national varying text tinytext
    mediumtext longtext ntext clob nclob blob tinyblob mediumblob longblob binary varbinary bytea
    date time datetime datetime2 smalldatetime datetimeoffset timestamp timestamptz timetz year
    json jsonb xml uuid uniqueidentifier geometry geography point linestring polygon multipoint
    multilinestring multipolygon geometrycollection month day hour minute second microsecond
    millisecond nanosecond week quarter epoch century decade millennium dow doy isodow isoyear
    timezone timezone_hour timezone_minute year_month day_hour day_minute day_second
    day_microsecond hour_minute hour_second hour_microsecond minute_second minute_microsecond
    second_microsecond mode query expansion separator`
        .trim()
        .split(/\s+/),
);

// Calls whose arguments may hold a type, a unit or a mode keyword, and window
// clauses that may name a window: nothing inside them is qualified.
const OPAQUE_CALLS = new Set([
    'CONVERT',
    'TRY_CONVERT',
    'GET_FORMAT',
    'EXTRACT',
    'DATEADD',
    'DATEDIFF',
    'DATEDIFF_BIG',
    'DATEPART',
    'DATENAME',
    'DATETRUNC',
    'DATE_BUCKET',
    'DATE_PART',
    'DATE_TRUNC',
    'TIMESTAMPADD',
    'TIMESTAMPDIFF',
    'LAST_DAY',
    'AGAINST',
    'JSON_TABLE',
    'JSON_VALUE',
    'XMLTABLE',
    'OVER',
    // `WITHIN GROUP (ORDER BY ...)`
    'GROUP',
]);

// Inside a call, what follows these words is a type, a charset or an ordering.
const CALL_TAIL_WORDS = new Set(['AS', 'USING', 'RETURNING']);
const CALL_ORDER_WORDS = new Set(['ORDER', 'PARTITION', 'GROUP']);

// Clauses that are qualified besides the select list. `ORDER BY`, `GROUP BY`,
// `HAVING`, `WINDOW` and `QUALIFY` may name an output column: never touched.
const QUALIFIED_REGIONS = new Set<ScopeRegion>(['where', 'condition']);

// Words after which a name is not a column: an alias, a type, a collation, a charset or a window.
const NOT_BEFORE_COLUMN = new Set(['as', 'interval', 'collate', 'using', 'over', 'returning']);

function caseRuleOf(dialect: Dialect): CaseRule {
    if (dialect === 'mysql' || dialect === 'sqlite' || dialect === 'mssql') return 'insensitive';
    if (dialect === 'postgres') return 'lower';
    if (dialect === 'oracle') return 'upper';
    return 'exact';
}

/** A token after which a column reference can start (an operator, `(`, `,`, `WHERE`, `AND`...). */
function startsOperand(prev: SqlToken | undefined): boolean {
    if (!prev) return false;
    if (prev.kind === 'symbol') return !['.', ':', '@', '$', ')', '?', ']'].includes(prev.text);
    if (prev.kind !== 'word') return false;
    const word = prev.text.toLowerCase();
    return (
        NON_REFERENCE_WORDS.has(word) &&
        !OPERAND_END_WORDS.has(word) &&
        !NOT_BEFORE_COLUMN.has(word)
    );
}

/**
 * A name that reads as a bare column reference: not qualified, not a
 * function, a named argument, a typed literal (`DATE '...'`) or a keyword.
 */
function isColumnPosition(tokens: readonly SqlToken[], k: number, scope: SelectScope): boolean {
    const token = tokens[k];
    if (token.kind !== 'ident' && token.kind !== 'word') return false;
    const word = token.text.toLowerCase();
    if (token.kind === 'word' && (NON_REFERENCE_WORDS.has(word) || KEYWORD_LIKE.has(word))) {
        return false;
    }
    if (!startsOperand(tokens[k - 1])) return false;
    const next = tokens[k + 1];
    if (isSymbol(next, '.') || isSymbol(next, '(')) return false;
    if (next?.kind === 'literal' && !/^[\d.]/.test(next.text)) return false;
    // `f(name => 1)`, `f(name := 1)`: a named argument.
    const assigns = isSymbol(next, '=') || isSymbol(next, ':');
    if (assigns && isSymbol(tokens[k + 2], isSymbol(next, '=') ? '>' : '=')) return false;
    // `SUBSTRING(s FROM 2)`: a name before `FROM` inside parentheses.
    return !(token.depth > scope.depth && isWord(next, 'FROM'));
}

/** Whether `token` names one of `columns`, as the dialect compares names. */
function namesColumn(columns: readonly string[], token: SqlToken, name: string, rule: CaseRule) {
    if (token.kind === 'ident' || rule === 'exact') return columns.includes(name);
    if (rule === 'lower') return columns.includes(name.toLowerCase());
    if (rule === 'upper') return columns.includes(name.toUpperCase());
    return mayNameColumn(columns, name);
}

/** Whether any of `columns` has the name in any case: a match under some dialect's rule. */
function mayNameColumn(columns: readonly string[], name: string): boolean {
    const lower = name.toLowerCase();
    return columns.some((column) => column.toLowerCase() === lower);
}

/**
 * The scope's sources with their columns, or null when any source is unknown
 * (derived table, CTE, no metadata), the `FROM` clause was not fully
 * understood, or two sources share a name.
 */
function knownSources(scope: SelectScope, env: QualifyEnv): KnownSource[] | null {
    if (scope.partial || scope.sources.length === 0) return null;
    const names = new Set(scope.sources.map((source) => source.name?.toLowerCase()));
    if (names.size !== scope.sources.length) return null;
    const known: KnownSource[] = [];
    for (const source of scope.sources) {
        const columns = findSourceColumns(source, env.tableColumns, env.scan.isLocalTable);
        if (!columns || !source.qualifier) return null;
        known.push({source, columns, qualifier: source.qualifier.text});
    }
    return known;
}

/**
 * Tokens that are never qualified: select items whose result name is their
 * text (`YEAR(d)` without `AS`, with the subqueries in them), the arguments of
 * calls that take keywords, a window name, and what follows `AS`, `USING` or
 * `ORDER BY` inside a call.
 */
function findBlockedTokens(tokens: readonly SqlToken[], scopes: readonly SelectScope[]) {
    const blocked = new Set<SqlToken>();
    const block = (from: number, to: number) => {
        for (let j = from; j < to; j += 1) blocked.add(tokens[j]);
    };
    for (const scope of scopes) {
        for (const item of scope.items) {
            if (!item.explicit && item.body.length > 1) item.body.forEach((t) => blocked.add(t));
        }
    }
    tokens.forEach((token, k) => {
        const prev = tokens[k - 1];
        if (isWord(prev, 'OVER') && token.kind !== 'symbol') blocked.add(token);
        if (!isSymbol(token, '(') || prev?.kind !== 'word') return;
        if (isWord(tokens[k + 1], 'SELECT', 'WITH', 'VALUES')) return;
        const close = findClosingParen(tokens, k);
        if (OPAQUE_CALLS.has(prev.upper)) {
            block(k + 1, close);
            return;
        }
        for (let j = k + 1; j < close; j += 1) {
            const inner = tokens[j];
            if (inner.depth !== token.depth + 1 || !isWord(inner)) continue;
            const ordering = CALL_ORDER_WORDS.has(inner.upper) && isWord(tokens[j + 1], 'BY');
            if (CALL_TAIL_WORDS.has(inner.upper) || ordering) {
                block(j, close);
                break;
            }
        }
    });
    return blocked;
}

/** Select-list tokens that may be qualified: a lone column, or inside an expression with `AS`. */
function listCandidates(scope: SelectScope): Set<SqlToken> {
    const candidates = new Set<SqlToken>();
    for (const item of scope.items) {
        if (item.body.length === 1 || item.explicit) item.body.forEach((t) => candidates.add(t));
    }
    return candidates;
}

/** Index of the last `,` of the `FROM` clause before token `k`, or of the `FROM` itself. */
function lastFromComma(tokens: readonly SqlToken[], scope: SelectScope, k: number): number {
    let last = scope.from;
    for (let j = scope.from + 1; j < k; j += 1) {
        if (tokens[j].depth === scope.depth && isSymbol(tokens[j], ',')) last = j;
    }
    return last;
}

/** Edits that put `qualifier.` before each bare column of one query block. */
function qualifyScope(statement: ParsedStatement, scope: SelectScope, env: QualifyEnv) {
    const sources = knownSources(scope, env);
    if (!sources) return [];
    const {tokens, scopes, owners, blocked} = statement;
    const rules: readonly QuoteRule[] = env.scan.rules;
    const inList = listCandidates(scope);
    const sourceNames = new Set(sources.map(({source}) => source.name?.toLowerCase()));
    const edits: SqlTextEdit[] = [];
    for (const [k, region] of labelScopeRegions(tokens, scope, owners)) {
        const token = tokens[k];
        if (region === 'list' ? !inList.has(token) : !QUALIFIED_REGIONS.has(region)) continue;
        if (blocked.has(token)) continue;
        if (env.range && (token.start < env.range.start || token.end > env.range.end)) continue;
        if (!isColumnPosition(tokens, k, scope)) continue;
        const name = tokenName(token, rules);
        const lower = name.toLowerCase();
        // A name that may mean an output alias or a whole row is left alone.
        const aliases = scopesAt(scopes, k).flatMap((outer) => outer.outputAliases);
        if (aliases.some((alias) => aliasName(alias, rules).toLowerCase() === lower)) continue;
        if (sourceNames.has(lower)) continue;
        const matches = sources.filter((known) => mayNameColumn(known.columns, name));
        if (matches.length !== 1) continue;
        const [match] = matches;
        if (!namesColumn(match.columns, token, name, env.caseRule)) continue;
        // A join condition only sees the tables joined so far, after the last comma.
        const visible =
            region !== 'condition' ||
            (match.source.index < k && match.source.index > lastFromComma(tokens, scope, k));
        if (!visible) continue;
        edits.push({start: token.start, end: token.start, text: `${match.qualifier}.`});
    }
    return edits;
}

function parseStatements(scan: SqlScan): ParsedStatement[] {
    return scan.statements.map(({tokens}) => {
        const scopes = findSelectScopes(tokens, scan.names);
        return {
            tokens,
            scopes,
            owners: findTokenOwners(scopes, tokens.length),
            blocked: findBlockedTokens(tokens, scopes),
        };
    });
}

function overlapsRange(tokens: readonly SqlToken[], scope: SelectScope, range?: TextRange) {
    if (!range) return true;
    const start = tokens[scope.select].start;
    const end = tokens[scope.end - 1]?.end ?? start;
    return start < range.end && end > range.start;
}

/**
 * Edits that qualify bare column names with their table's alias (or name).
 * Only places where a qualifier cannot change the query or its column names
 * are touched: a lone column or an expression with `AS` in the select list,
 * `WHERE`, and `JOIN ... ON`. `ORDER BY`, `GROUP BY`, `HAVING`, `WINDOW`,
 * names that may be output aliases, types, units and keywords are left
 * alone, and so is every block whose tables are not all known.
 */
export function findQualifyEdits(
    sql: string,
    context: SqlFormatContext | undefined,
    dialect?: DialectInput | SqlSyntax,
    options: QualifyOptions = {},
): SqlTextEdit[] {
    if (!context?.tableColumns || !sql.trim()) return [];
    const env: QualifyEnv = {
        scan: scanSqlStatements(sql, dialect, context),
        tableColumns: context.tableColumns,
        caseRule: caseRuleOf(dialectName(dialect, context.capabilities)),
        range: options.range,
    };
    return parseStatements(env.scan).flatMap((statement) =>
        statement.scopes.flatMap((scope) => qualifyScope(statement, scope, env)),
    );
}

/** `findQualifyEdits` applied to `sql`. */
export function qualifyColumns(
    sql: string,
    context?: SqlFormatContext,
    dialect?: DialectInput | SqlSyntax,
    options?: QualifyOptions,
): string {
    return applyTextEdits(sql, findQualifyEdits(sql, context, dialect, options));
}

/**
 * Tables whose columns `findQualifyEdits` needs for the blocks that overlap
 * `range` (the whole text when omitted). CTE names are left out.
 */
export function findQualifyTables(
    sql: string,
    dialect?: DialectInput | SqlSyntax,
    capabilities?: SqlFormatContext['capabilities'],
    range?: TextRange,
): RelationRequest[] {
    if (!sql.trim()) return [];
    const scan = scanSqlStatements(sql, dialect, {capabilities});
    const sources = scan.statements.flatMap(({tokens}) =>
        findSelectScopes(tokens, scan.names)
            .filter((scope) => overlapsRange(tokens, scope, range))
            .flatMap((scope) => scope.sources),
    );
    return findSourceTables(sources, scan.isLocalTable);
}
