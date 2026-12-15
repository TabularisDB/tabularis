import {describe, expect, it} from 'vitest';
import type {DeleteImpact, DeleteImpactEntry} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';
import {
    impactTableName,
    needsImpactConfirmation,
    pendingEditsUnchanged,
    sortImpactEntries,
    supportsDeleteImpact,
    totalsByAction,
} from '@/utils/deleteImpact';

function entry(overrides: Partial<DeleteImpactEntry>): DeleteImpactEntry {
    return {
        table: 'books',
        schema: null,
        constraint: 'fk',
        columns: ['author_id'],
        via: 'authors',
        depth: 1,
        action: 'cascade',
        rows: 1,
        cycle: false,
        ...overrides,
    };
}

function impact(overrides: Partial<DeleteImpact>): DeleteImpact {
    return {
        status: 'checked',
        entries: [],
        blocked: false,
        limitReached: false,
        incomplete: false,
        maxDepth: 3,
        rowCap: 1000,
        timeoutSecs: 15,
        ...overrides,
    };
}

describe('supportsDeleteImpact', () => {
    it('runs for any SQL dialect, including a plugin under its own id', () => {
        expect(supportsDeleteImpact({sql_dialect: 'postgres'} as DriverCapabilities)).toBe(true);
        expect(supportsDeleteImpact({sql_dialect: 'sqlite'} as DriverCapabilities)).toBe(true);
        expect(
            supportsDeleteImpact({
                sql_dialect: 'generic',
                identifier_quote: '`',
            } as DriverCapabilities),
        ).toBe(true);
    });

    it('does not run without a dialect, for read-only drivers or without capabilities', () => {
        expect(supportsDeleteImpact({} as DriverCapabilities)).toBe(false);
        expect(
            supportsDeleteImpact({sql_dialect: 'mysql', readonly: true} as DriverCapabilities),
        ).toBe(false);
        expect(supportsDeleteImpact(null)).toBe(false);
        expect(supportsDeleteImpact(undefined)).toBe(false);
    });
});

describe('needsImpactConfirmation', () => {
    it('lets the delete go on when nothing references the rows or the driver cannot tell', () => {
        expect(needsImpactConfirmation(impact({}))).toBe(false);
        expect(needsImpactConfirmation(impact({status: 'unsupported'}))).toBe(false);
    });

    it('stops when rows are referenced, the row cap is hit or the check timed out', () => {
        expect(needsImpactConfirmation(impact({entries: [entry({})]}))).toBe(true);
        expect(needsImpactConfirmation(impact({status: 'tooManyRows'}))).toBe(true);
        expect(needsImpactConfirmation(impact({status: 'timedOut'}))).toBe(true);
    });

    it('stops when the check could not follow every reference, even with no rows found', () => {
        expect(needsImpactConfirmation(impact({entries: [], limitReached: true}))).toBe(true);
    });

    it('stops when some schemas could not be read, even with no rows found', () => {
        expect(needsImpactConfirmation(impact({entries: [], incomplete: true}))).toBe(true);
    });
});

describe('pendingEditsUnchanged', () => {
    const edits = {
        pendingChanges: {},
        pendingDeletions: {a: {id: 1}},
        pendingInsertions: undefined,
        selectedRows: undefined,
    };

    it('holds while the tab is still active with the same pending edits', () => {
        expect(pendingEditsUnchanged(edits, {...edits}, true)).toBe(true);
    });

    it('fails when the tab is gone, no longer active or any pending edit was replaced', () => {
        expect(pendingEditsUnchanged(edits, undefined, true)).toBe(false);
        expect(pendingEditsUnchanged(edits, {...edits}, false)).toBe(false);
        expect(pendingEditsUnchanged(edits, {...edits, pendingDeletions: {}}, true)).toBe(false);
        expect(pendingEditsUnchanged(edits, {...edits, pendingChanges: {}}, true)).toBe(false);
        expect(pendingEditsUnchanged(edits, {...edits, pendingInsertions: {}}, true)).toBe(false);
        expect(pendingEditsUnchanged(edits, {...edits, selectedRows: new Set([0])}, true)).toBe(
            false,
        );
    });
});

describe('sortImpactEntries', () => {
    it('puts blocking references first, then orders by depth and table', () => {
        const sorted = sortImpactEntries([
            entry({table: 'reviews', depth: 2}),
            entry({table: 'fans', action: 'setNull'}),
            entry({table: 'loans', action: 'block', depth: 2}),
            entry({table: 'books'}),
            entry({table: 'awards', action: 'unknown'}),
        ]);
        expect(sorted.map((e) => e.table)).toEqual(['loans', 'books', 'reviews', 'fans', 'awards']);
    });

    it('does not reorder the input array', () => {
        const input = [entry({table: 'b'}), entry({table: 'a'})];
        sortImpactEntries(input);
        expect(input.map((e) => e.table)).toEqual(['b', 'a']);
    });
});

describe('totalsByAction', () => {
    it('sums rows per action and drops actions without rows', () => {
        expect(
            totalsByAction([
                entry({rows: 3}),
                entry({rows: 4, depth: 2}),
                entry({action: 'setNull', rows: 2}),
            ]),
        ).toEqual([
            {action: 'cascade', rows: 7},
            {action: 'setNull', rows: 2},
        ]);
        expect(totalsByAction([])).toEqual([]);
    });
});

describe('impactTableName', () => {
    it('qualifies the table with its schema when there is one', () => {
        expect(impactTableName({schema: 'public', table: 'books'})).toBe('public.books');
        expect(impactTableName({schema: null, table: 'books'})).toBe('books');
        expect(impactTableName({schema: '', table: 'books'})).toBe('books');
    });
});
