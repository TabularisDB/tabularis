import type {ComparedColumn, CompareRow, DataComparePlan, DataCompareResult} from '@/api/contract';

/** Fixtures of the compare tab: two `customers` tables with three differences. */
export const column = (name: string, change: Partial<ComparedColumn> = {}): ComparedColumn => ({
    sourceName: name,
    targetName: name,
    sourceType: 'varchar',
    targetType: 'varchar',
    isKey: false,
    ignored: false,
    canBeKey: true,
    ...change,
});

export const COLUMNS = [column('id', {isKey: true}), column('name'), column('note')];

export const plan = (change: Partial<DataComparePlan> = {}): DataComparePlan => ({
    columns: COLUMNS,
    sourceOnly: [],
    targetOnly: [],
    generated: [],
    issues: [],
    warnings: [],
    script: 'available',
    ...change,
});

const text = (...values: (string | null)[]) =>
    values.map((value) => (value === null ? null : {text: value}));

export const ROWS: CompareRow[] = [
    {id: 1, kind: 'insert', source: text('1', 'Ada', null), target: null, changed: []},
    {
        id: 2,
        kind: 'update',
        source: text('2', 'Bruno', 'new'),
        target: text('2', 'Bruno', 'old'),
        changed: [2],
    },
    {id: 3, kind: 'delete', source: null, target: text('3', 'Test', null), changed: []},
];

export const result = (change: Partial<DataCompareResult> = {}): DataCompareResult => ({
    reference: {
        compareId: 'run-1',
        sourceConnectionId: 'a',
        sourceDatabase: 'shop',
        targetConnectionId: 'b',
    },
    status: 'completed',
    columns: COLUMNS,
    counts: {
        sourceRows: 12,
        targetRows: 12,
        identical: 10,
        insert: 1,
        update: 1,
        delete: 1,
        nullKeys: 0,
        duplicateKeys: 0,
        outsideFilter: 0,
        skipped: 0,
    },
    kept: 3,
    changed: [0, 0, 1],
    duplicateSample: null,
    warnings: [],
    script: 'available',
    finishedAt: '2026-12-29T21:00:00Z',
    durationMs: 1_500,
    ...change,
});
