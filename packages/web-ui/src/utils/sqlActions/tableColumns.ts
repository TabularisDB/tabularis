import type {RelationRequest, RelationResolver} from '@/utils/sqlDiagnostics';
import {wildcardTableKey} from './expandWildcards';

/**
 * Looks up the columns of `tables`, keyed by `name` or `schema.name`. Tables
 * the resolver does not know, or that fail to load, are left out.
 */
export async function loadTableColumns(
    resolveRelation: RelationResolver,
    tables: readonly RelationRequest[],
): Promise<Record<string, string[]>> {
    const results = await Promise.allSettled(
        tables.map(async (table) => ({table, lookup: await resolveRelation(table)})),
    );
    const entries: Array<[string, string[]]> = [];
    for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        const {table, lookup} = result.value;
        if (lookup.status === 'found' && lookup.columns.length > 0) {
            entries.push([wildcardTableKey(table), [...lookup.columns]]);
        }
    }
    // `fromEntries` keeps a table named `__proto__` as an own key.
    return Object.fromEntries(entries);
}
