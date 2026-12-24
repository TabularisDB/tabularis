import type {RelationRequest, RelationResolver} from '@/utils/sqlDiagnostics';
import {wildcardTableKey} from './expandWildcards';

/** The loaded columns: all of them, or only those `SELECT *` returns. */
interface LoadOptions {
    starColumns?: boolean;
}

/**
 * Looks up the columns of `tables`, keyed by `name` or `schema.name`. Tables
 * the resolver does not know, or that fail to load, are left out.
 */
export async function loadTableColumns(
    resolveRelation: RelationResolver,
    tables: readonly RelationRequest[],
    {starColumns = false}: LoadOptions = {},
): Promise<Record<string, string[]>> {
    const results = await Promise.allSettled(
        tables.map(async (table) => ({table, lookup: await resolveRelation(table)})),
    );
    const entries: Array<[string, string[]]> = [];
    for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        const {table, lookup} = result.value;
        if (lookup.status !== 'found') continue;
        const hidden = new Set(starColumns ? lookup.invisible : []);
        const columns = lookup.columns.filter((column) => !hidden.has(column));
        if (columns.length > 0) entries.push([wildcardTableKey(table), columns]);
    }
    // `fromEntries` keeps a table named `__proto__` as an own key.
    return Object.fromEntries(entries);
}
