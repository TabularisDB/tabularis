import {
    effectiveIdentifierQuoteRules,
    formatIdentifierForSql,
    normalizeScanDialect,
    resolveIdentifierDriver,
    unquoteQuotedIdentifier,
    type SqlFormatContext,
} from '@/utils/sqlFormatStyles';
import {
    findStatementAtOffset,
    type Dialect,
    type DialectInput,
    type QuoteRule,
} from '@/utils/sqlSplitter';
import type {SqlSyntax} from '@/utils/sqlSyntax';
import {CLAUSE_END_WORDS, isName, type FromSource} from './fromClause';
import {
    aliasName,
    dialectName,
    findSelectScopes,
    findTokenOwners,
    labelScopeRegions,
    scanSqlStatements,
    type SelectItem,
    type SelectScope,
} from './selectScopes';
import {readCteList} from './scriptTables';
import {spacedEdit, type SqlTextEdit, type TextRange} from './textEdits';
import {
    findClosingParen,
    isSymbol,
    isUnicodeIdentifier,
    isWord,
    tokenName,
    type SqlToken,
} from './tokens';

/** Why F2 cannot rename the name under the cursor. */
export type RenameRejection = 'notAlias' | 'unsafe' | 'nameTaken' | 'invalidName';

/** The alias under the cursor and every place that names it in the statement. */
export interface RenameTarget {
    kind: 'tableAlias' | 'columnAlias' | 'cte';
    /** The name without quotes. */
    name: string;
    /** The name under the cursor, where Monaco shows its rename input. */
    range: TextRange;
    occurrences: TextRange[];
    /** Names the new one must not clash with, lower-cased. */
    taken: Set<string>;
}

export type RenameLookup = {target: RenameTarget} | {rejection: RenameRejection};

type CapabilitiesContext = Pick<SqlFormatContext, 'capabilities'>;

/** One statement, parsed for rename. */
interface RenameEnv {
    tokens: SqlToken[];
    rules: QuoteRule[];
    dialect: Dialect;
    scopes: SelectScope[];
    owners: Array<SelectScope | undefined>;
    ctes: CteDeclaration[];
    sources: FromSource[];
}

interface CteDeclaration {
    token: SqlToken;
    /** Token indices the `WITH` covers: its bodies and the query after them. */
    from: number;
    end: number;
    /** Token ranges, inclusive, where the name still means a table: see `findCteDeclarations`. */
    hidden: Array<[number, number]>;
}

/** What the name under the cursor declares. */
type Declaration =
    | {kind: 'tableAlias'; source: FromSource}
    | {kind: 'cte'; cte: CteDeclaration}
    | {kind: 'columnAlias'; scope: SelectScope; item: SelectItem};

const UNSAFE = {rejection: 'unsafe'} as const;
// Dialects where a CTE that names itself is recursive, with or without `RECURSIVE`.
const SELF_RECURSIVE_DIALECTS = new Set<Dialect>(['mssql', 'sqlite']);
const NOT_ALIAS = {rejection: 'notAlias'} as const;

const lower = (env: RenameEnv, token: SqlToken) => tokenName(token, env.rules).toLowerCase();

/** `a` in `a.b` or `a.*`, but not `s` in `s.t.c` nor `f` in `s.f(...)`. */
function isQualifierRef(tokens: readonly SqlToken[], k: number): boolean {
    if (!isName(tokens[k]) || !isSymbol(tokens[k + 1], '.')) return false;
    if (isSymbol(tokens[k - 1], '.')) return false;
    const member = tokens[k + 2];
    if (isSymbol(member, '*')) return true;
    return isName(member) && !isSymbol(tokens[k + 3], '.') && !isSymbol(tokens[k + 3], '(');
}

/**
 * `a.b` inside a `SELECT` clause or MySQL's `ON DUPLICATE KEY UPDATE`, where
 * `a` is a table alias. Table names (`FROM s.t`, `INSERT INTO s.t`, `SELECT
 * ... INTO s.t`) are not.
 */
function isScopedQualifierRef(env: RenameEnv, k: number): boolean {
    const {tokens} = env;
    if (!isQualifierRef(tokens, k)) return false;
    if (env.sources.some((source) => source.nameTokens.includes(tokens[k]))) return false;
    const owner = env.owners[k];
    if (owner) {
        const region = labelScopeRegions(tokens, owner, env.owners).get(k);
        // Text the FROM parser skipped, such as a parenthesized join, may name a schema.
        if (region === 'source' && tokens[k].depth > owner.depth) return false;
        return region !== 'other';
    }
    const odku = tokens.findIndex(
        (token, j) =>
            isWord(token, 'ON') &&
            token.depth === 0 &&
            isWord(tokens[j + 1], 'DUPLICATE') &&
            isWord(tokens[j + 2], 'KEY'),
    );
    return odku !== -1 && k > odku;
}

/** A name not followed by `.` or `(` and not after `.`. */
function isBareName(tokens: readonly SqlToken[], k: number): boolean {
    return (
        isName(tokens[k]) &&
        !isSymbol(tokens[k - 1], '.') &&
        !isSymbol(tokens[k + 1], '.') &&
        !isSymbol(tokens[k + 1], '(')
    );
}

/** `o` in `FOR UPDATE OF o, p` or `FOR SHARE OF o`. */
function isLockRef(tokens: readonly SqlToken[], k: number): boolean {
    if (!isBareName(tokens, k)) return false;
    let j = k - 1;
    while (isSymbol(tokens[j], ',') && isName(tokens[j - 1])) j -= 2;
    return isWord(tokens[j], 'OF') && isWord(tokens[j - 1], 'UPDATE', 'SHARE');
}

/** `c` in `q.c`, where `q` is a table, alias or CTE of the statement: a column, not the alias. */
function isColumnMember(env: RenameEnv, k: number, declared: ReadonlySet<string>): boolean {
    const {tokens} = env;
    const qualifier = tokens[k - 2];
    if (!isSymbol(tokens[k - 1], '.') || !isName(qualifier) || isSymbol(tokens[k - 3], '.')) {
        return false;
    }
    if (isSymbol(tokens[k + 1], '.') || isSymbol(tokens[k + 1], '(')) return false;
    return declared.has(lower(env, qualifier));
}

/**
 * Whether two spellings name the same thing in every case the dialect
 * allows: the same name, and quoting that does not change how it folds.
 */
function sameSpelling(env: RenameEnv, a: SqlToken, b: SqlToken): boolean {
    const name = tokenName(a, env.rules);
    if (name !== tokenName(b, env.rules)) return false;
    if ((a.kind === 'ident') === (b.kind === 'ident')) return true;
    if (env.dialect === 'postgres') return name === name.toLowerCase();
    if (env.dialect === 'oracle') return name === name.toUpperCase();
    return env.dialect === 'mysql' || env.dialect === 'sqlite' || env.dialect === 'mssql';
}

/**
 * `WITH [RECURSIVE] name [(cols)] AS [NOT] [MATERIALIZED] (...)`, repeated
 * after commas. In the bodies of earlier CTEs, and in its own body unless
 * that is recursion, the name still means a table.
 */
function findCteDeclarations(tokens: readonly SqlToken[], dialect: Dialect): CteDeclaration[] {
    const ctes: CteDeclaration[] = [];
    tokens.forEach((token, withIdx) => {
        if (!isWord(token, 'WITH')) return;
        const {names, bodies} = readCteList(tokens, withIdx);
        let end = withIdx + 1;
        while (end < tokens.length && tokens[end].depth >= token.depth) {
            if (tokens[end].depth === token.depth && isSymbol(tokens[end], ';')) break;
            end += 1;
        }
        const recursive =
            isWord(tokens[withIdx + 1], 'RECURSIVE') || SELF_RECURSIVE_DIALECTS.has(dialect);
        names.forEach((name, i) => {
            const hidden: Array<[number, number]> = [];
            if (i > 0) hidden.push([bodies[0], findClosingParen(tokens, bodies[i - 1])]);
            if (!recursive) hidden.push([bodies[i], findClosingParen(tokens, bodies[i])]);
            ctes.push({token: name, from: withIdx, end, hidden});
        });
    });
    return ctes;
}

/** Every table, alias and CTE name of the statement, lower-cased. */
function declaredNames(env: RenameEnv): Set<string> {
    return new Set([
        ...env.sources.flatMap((source) => source.name?.toLowerCase() ?? []),
        ...env.ctes.map((cte) => lower(env, cte.token)),
    ]);
}

/** The one table alias or CTE called `name`, or a rejection when there is none or several. */
function resolveTableName(
    env: RenameEnv,
    name: string,
): Declaration | {rejection: RenameRejection} {
    const sources = env.sources.filter((source) => source.name?.toLowerCase() === name);
    const ctes = env.ctes.filter((cte) => lower(env, cte.token) === name);
    if (ctes.length === 1 && sources.every((source) => !source.alias)) {
        return {kind: 'cte', cte: ctes[0]};
    }
    if (ctes.length === 0 && sources.length === 1 && sources[0].alias) {
        return {kind: 'tableAlias', source: sources[0]};
    }
    return sources.length + ctes.length === 0 ? NOT_ALIAS : UNSAFE;
}

/** What the name token `k` declares or refers to, if it is something F2 renames. */
function classifyToken(env: RenameEnv, k: number): Declaration | {rejection: RenameRejection} {
    const {tokens} = env;
    const token = tokens[k];
    const name = lower(env, token);
    if (env.ctes.some((cte) => cte.token === token)) return resolveTableName(env, name);
    const owner = env.owners[k];
    if (owner?.sources.some((source) => source.alias === token)) return resolveTableName(env, name);
    const tableName = owner?.sources.find(
        (source) => source.nameTokens.length === 1 && source.nameTokens[0] === token,
    );
    if (tableName) {
        const declaration = resolveTableName(env, name);
        return 'kind' in declaration && declaration.kind === 'cte' ? declaration : NOT_ALIAS;
    }
    const item = owner?.items.find((candidate) => candidate.alias === token);
    if (owner && item) return item.explicit ? {kind: 'columnAlias', scope: owner, item} : UNSAFE;
    if (isQualifierRef(tokens, k) || isLockRef(tokens, k)) return resolveTableName(env, name);
    if (owner && isBareName(tokens, k)) {
        const aliased = owner.items.find(
            (candidate) =>
                candidate.explicit && candidate.alias && lower(env, candidate.alias) === name,
        );
        const region = labelScopeRegions(tokens, owner, env.owners).get(k);
        if (aliased && region === 'order') {
            return {kind: 'columnAlias', scope: owner, item: aliased};
        }
    }
    return NOT_ALIAS;
}

/** `name` alone as an `ORDER BY` item of `scope`: `ORDER BY name [ASC|DESC|NULLS ...]`. */
function isOrderByItem(env: RenameEnv, scope: SelectScope, k: number): boolean {
    const {tokens} = env;
    const token = tokens[k];
    if (env.owners[k] !== scope || token.depth !== scope.depth) return false;
    if (labelScopeRegions(tokens, scope, env.owners).get(k) !== 'order') return false;
    const prev = tokens[k - 1];
    if (!isWord(prev, 'BY') && !isSymbol(prev, ',')) return false;
    const next = tokens[k + 1];
    return (
        !next ||
        isSymbol(next, ',') ||
        isSymbol(next, ';') ||
        isWord(next, 'ASC', 'DESC', 'NULLS') ||
        (isWord(next) && CLAUSE_END_WORDS.has(next.upper))
    );
}

/**
 * Whether token `k`, spelled like the target, is a place to rename. Any
 * other use of the name, such as a column, a schema or a whole-row
 * reference, refuses the rename.
 */
function isOccurrence(env: RenameEnv, declaration: Declaration, k: number): boolean {
    const {tokens} = env;
    const token = tokens[k];
    if (declaration.kind === 'columnAlias') {
        return token === declaration.item.alias || isOrderByItem(env, declaration.scope, k);
    }
    if (declaration.kind === 'tableAlias') {
        return (
            token === declaration.source.alias ||
            isScopedQualifierRef(env, k) ||
            isLockRef(tokens, k)
        );
    }
    const {cte} = declaration;
    if (k <= cte.from || k >= cte.end) return false;
    if (cte.hidden.some(([from, to]) => from <= k && k <= to)) return false;
    // `name(...)` calls a table function.
    const isTableName =
        !isSymbol(tokens[k + 1], '(') &&
        env.sources.some(
            (source) => source.nameTokens.length === 1 && source.nameTokens[0] === token,
        );
    return (
        token === cte.token || isTableName || isScopedQualifierRef(env, k) || isLockRef(tokens, k)
    );
}

/** The occurrences of the declared name, or a rejection when any use is not safe to rename. */
function findOccurrences(
    env: RenameEnv,
    declaration: Declaration,
    target: SqlToken,
): SqlToken[] | {rejection: RenameRejection} {
    if (declaration.kind === 'columnAlias') {
        const {scope, item} = declaration;
        // Only the outer query of a statement without set operations names the result.
        const outer = env.scopes.filter((other) => other.depth === 0);
        if (scope.depth !== 0 || outer.length !== 1) return UNSAFE;
        // `*` adds names the new alias could collide with.
        if (scope.items.some(({body}) => isSymbol(body[body.length - 1], '*'))) return UNSAFE;
        if (!item.alias || !isName(item.alias)) return UNSAFE;
    }
    const name = lower(env, target);
    const declared = declaredNames(env);
    const occurrences: SqlToken[] = [];
    for (const [k, token] of env.tokens.entries()) {
        if (!isName(token) || lower(env, token) !== name) continue;
        // A spelling in another case may name something else (`o` and `O` on MySQL).
        if (!sameSpelling(env, token, target) || isUnicodeIdentifier(env.tokens, k)) return UNSAFE;
        if (isOccurrence(env, declaration, k)) occurrences.push(token);
        else if (declaration.kind === 'columnAlias' || !isColumnMember(env, k, declared)) {
            return UNSAFE;
        }
    }
    return occurrences;
}

/** Every name the statement uses, lower-cased: a new name must not be one of them. */
function usedNames(env: RenameEnv): Set<string> {
    const names = new Set(env.tokens.filter(isName).map((token) => lower(env, token)));
    for (const scope of env.scopes) {
        for (const alias of scope.outputAliases)
            names.add(aliasName(alias, env.rules).toLowerCase());
    }
    return names;
}

function parseStatementAt(
    sql: string,
    offset: number,
    dialect: DialectInput | SqlSyntax | undefined,
    context: CapabilitiesContext | undefined,
): RenameEnv | null {
    const scan = scanSqlStatements(sql, dialect, context);
    const scanned = findStatementAtOffset(scan.statements, offset);
    if (!scanned) return null;
    const scopes = findSelectScopes(scanned.tokens, scan);
    const name = dialectName(dialect, context?.capabilities);
    return {
        tokens: scanned.tokens,
        rules: scan.rules,
        dialect: name,
        scopes,
        owners: findTokenOwners(scopes, scanned.tokens.length),
        ctes: findCteDeclarations(scanned.tokens, name),
        sources: scopes.flatMap((scope) => scope.sources),
    };
}

/**
 * The table alias, column alias or CTE name at `offset`, with every place in
 * the current statement that names it. It refuses when the name is declared
 * twice, written in another case, or used anywhere a rename could change the
 * query (a column, a schema, an expression in `ORDER BY`...). Strings,
 * comments and other statements are never touched.
 */
export function findRenameTarget(
    sql: string,
    offset: number,
    dialect?: DialectInput | SqlSyntax,
    context?: CapabilitiesContext,
): RenameLookup {
    const env = parseStatementAt(sql, offset, dialect, context);
    // The cursor may sit just before or after the name (`o|.id`, `|o.id`).
    const k =
        env?.tokens.findIndex(
            (token) => isName(token) && token.start <= offset && offset <= token.end,
        ) ?? -1;
    if (!env || k === -1) return NOT_ALIAS;
    const declaration = classifyToken(env, k);
    if ('rejection' in declaration) return declaration;
    const declToken =
        declaration.kind === 'tableAlias'
            ? declaration.source.alias
            : declaration.kind === 'cte'
              ? declaration.cte.token
              : declaration.item.alias;
    if (!declToken) return NOT_ALIAS;
    const occurrences = findOccurrences(env, declaration, declToken);
    if ('rejection' in occurrences) return occurrences;
    const taken = usedNames(env);
    taken.delete(lower(env, declToken));
    const {start, end} = env.tokens[k];
    return {
        target: {
            kind: declaration.kind,
            name: tokenName(declToken, env.rules),
            range: {start, end},
            occurrences: occurrences.map((token) => ({start: token.start, end: token.end})),
            taken,
        },
    };
}

/** Edits that rename the target at `offset` to `newName`, quoted for the dialect if needed. */
export function findRenameEdits(
    sql: string,
    offset: number,
    newName: string,
    dialect?: DialectInput | SqlSyntax,
    context?: CapabilitiesContext,
): {edits: SqlTextEdit[]} | {rejection: RenameRejection} {
    const lookup = findRenameTarget(sql, offset, dialect, context);
    if ('rejection' in lookup) return lookup;
    const target = typedName(newName, dialect, context);
    if (!target) return {rejection: 'invalidName'};
    if (lookup.target.taken.has(target.toLowerCase())) return {rejection: 'nameTaken'};
    const text = formatIdentifierForSql(target, resolveIdentifierDriver(context, dialect));
    if (!text) return {rejection: 'invalidName'};
    return {
        edits: lookup.target.occurrences.map(({start, end}) => spacedEdit(sql, start, end, text)),
    };
}

// Quotes a user may type around a name, whatever the dialect quotes with.
const TYPED_QUOTES: QuoteRule[] = [
    {open: '"', close: '"', doubleClose: true, kind: 'identifier'},
    {open: '`', close: '`', doubleClose: true, kind: 'identifier'},
    {open: '[', close: ']', doubleClose: true, kind: 'identifier'},
    {open: "'", close: "'", doubleClose: true, kind: 'identifier'},
];

/** The name the user typed, without the quotes they may have added. */
function typedName(
    typed: string,
    dialect: DialectInput | SqlSyntax | undefined,
    context: CapabilitiesContext | undefined,
): string | null {
    const trimmed = typed.trim();
    const rules = [
        ...effectiveIdentifierQuoteRules(normalizeScanDialect(dialect), context?.capabilities),
        ...TYPED_QUOTES,
    ];
    const name = unquoteQuotedIdentifier(trimmed, rules) ?? trimmed;
    return name.trim() ? name : null;
}
