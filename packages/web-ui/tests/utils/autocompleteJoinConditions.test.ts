import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {
    clearAutocompleteCache,
    FOREIGN_KEY_WAIT_MS,
    getTableColumns,
    registerSqlAutocomplete,
} from '@/utils/autocomplete';
import {analyzeSqlContext} from '@/utils/sqlContext';
import {parseTablesFromQuery} from '@/utils/sqlAnalysis';
import type {TableInfo} from '@/contexts/DatabaseContext';
import type {TypedCommandCaller} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';

/**
 * Join conditions from foreign keys, offered right after `JOIN <table> [alias] ON`.
 *
 * The provider runs with the real clause analysis and alias parsing; only the
 * client is a stand-in that answers `get_columns` and `get_foreign_keys` with
 * the rows the built-in drivers return for these tables.
 */

type Range = {
    startLineNumber: number;
    endLineNumber: number;
    startColumn: number;
    endColumn: number;
};
type Suggestion = {
    label: string;
    insertText: string;
    kind: number;
    detail?: string;
    documentation?: string;
    sortText?: string;
    filterText?: string;
    range: Range;
};
type ColumnRow = {name: string; data_type: string; is_pk?: boolean};
type Driver = Parameters<typeof registerSqlAutocomplete>[4];

const COLUMNS: Record<string, ColumnRow[]> = {
    customers: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'name', data_type: 'TEXT'},
    ],
    orders: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'customer_id', data_type: 'INTEGER'},
        {name: 'total', data_type: 'NUMERIC'},
    ],
    order_items: [
        {name: 'order_id', data_type: 'INTEGER', is_pk: true},
        {name: 'line_no', data_type: 'INTEGER', is_pk: true},
        {name: 'sku', data_type: 'TEXT'},
    ],
    shipments: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'line_no', data_type: 'INTEGER'},
        {name: 'order_id', data_type: 'INTEGER'},
    ],
    accounts: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'label', data_type: 'TEXT'},
    ],
    transfers: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'from_account', data_type: 'INTEGER'},
        {name: 'to_account', data_type: 'INTEGER'},
    ],
    employees: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'manager_id', data_type: 'INTEGER'},
    ],
    'order notes': [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'order id', data_type: 'INTEGER'},
    ],
    reviews: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'customer_id', data_type: 'INTEGER'},
    ],
    returns: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'order_id', data_type: 'INTEGER'},
        {name: 'line_no', data_type: 'INTEGER'},
    ],
    invoices: [
        {name: 'id', data_type: 'INTEGER', is_pk: true},
        {name: 'customer_id', data_type: 'INTEGER'},
    ],
};

// The rows the SQLite driver returns: one row per key column, the rows of one
// key sharing a name, `seq_in_fk` giving the column order. `reviews` and
// `returns` declare their keys without a column list, which SQLite reports as
// an empty `ref_column`.
const FOREIGN_KEYS: Record<string, ForeignKey[]> = {
    orders: [
        {
            name: 'fk_0_customers',
            column_name: 'customer_id',
            ref_table: 'customers',
            ref_column: 'id',
            seq_in_fk: 1,
        },
    ],
    order_items: [
        {
            name: 'fk_0_orders',
            column_name: 'order_id',
            ref_table: 'orders',
            ref_column: 'id',
            seq_in_fk: 1,
        },
    ],
    shipments: [
        {
            name: 'fk_0_order_items',
            column_name: 'order_id',
            ref_table: 'order_items',
            ref_column: 'order_id',
            seq_in_fk: 1,
        },
        {
            name: 'fk_0_order_items',
            column_name: 'line_no',
            ref_table: 'order_items',
            ref_column: 'line_no',
            seq_in_fk: 2,
        },
    ],
    transfers: [
        {
            name: 'fk_0_accounts',
            column_name: 'to_account',
            ref_table: 'accounts',
            ref_column: 'id',
            seq_in_fk: 1,
        },
        {
            name: 'fk_1_accounts',
            column_name: 'from_account',
            ref_table: 'accounts',
            ref_column: 'id',
            seq_in_fk: 1,
        },
    ],
    employees: [
        {
            name: 'fk_0_employees',
            column_name: 'manager_id',
            ref_table: 'employees',
            ref_column: 'id',
            seq_in_fk: 1,
        },
    ],
    'order notes': [
        {
            name: 'fk_0_orders',
            column_name: 'order id',
            ref_table: 'orders',
            ref_column: 'id',
            seq_in_fk: 1,
        },
    ],
    reviews: [
        {
            name: 'fk_0_customers',
            column_name: 'customer_id',
            ref_table: 'customers',
            ref_column: '',
            seq_in_fk: 1,
        },
    ],
    returns: [
        {
            name: 'fk_0_order_items',
            column_name: 'order_id',
            ref_table: 'order_items',
            ref_column: '',
            seq_in_fk: 1,
        },
        {
            name: 'fk_0_order_items',
            column_name: 'line_no',
            ref_table: 'order_items',
            ref_column: '',
            seq_in_fk: 2,
        },
    ],
    invoices: [
        {
            name: 'fk_0_customers',
            column_name: 'customer_id',
            ref_table: 'customers',
            ref_column: 'id',
            seq_in_fk: 1,
        },
    ],
};

const TABLES: TableInfo[] = Object.keys(COLUMNS).map((name) => ({name}));

const KIND = {Field: 1, Keyword: 2, Class: 3, Reference: 21, Snippet: 28};

const createMonaco = () => ({
    languages: {
        CompletionItemKind: KIND,
        registerCompletionItemProvider: vi.fn(() => ({dispose: vi.fn()})),
    },
});

/** A model over `value` with Monaco's word range; the cursor sits at its end. */
const createModel = (value: string) => {
    const lines = value.split('\n');
    const offsetAt = (pos: {lineNumber: number; column: number}) =>
        lines.slice(0, pos.lineNumber - 1).reduce((sum, line) => sum + line.length + 1, 0) +
        pos.column -
        1;
    return {
        getValue: () => value,
        getOffsetAt: offsetAt,
        getWordUntilPosition: (pos: {lineNumber: number; column: number}) => {
            const before = lines[pos.lineNumber - 1].slice(0, pos.column - 1);
            const word = /[A-Za-z0-9_$]*$/.exec(before)?.[0] ?? '';
            return {word, startColumn: pos.column - word.length, endColumn: pos.column};
        },
        getValueInRange: (range: Range) =>
            value.slice(
                offsetAt({lineNumber: range.startLineNumber, column: range.startColumn}),
                offsetAt({lineNumber: range.endLineNumber, column: range.endColumn}),
            ),
        end: {lineNumber: lines.length, column: lines[lines.length - 1].length + 1},
    };
};

type Call = {command: string; tableName?: string; schema?: string};

interface HarnessOptions {
    /** Foreign-key rows by table name, or by `schema.table` when the request names a schema. */
    foreignKeys?: Record<string, ForeignKey[]>;
    tables?: TableInfo[];
    driver?: Driver;
    schema?: string | null;
    /** Make every `get_foreign_keys` call fail, as a plugin without the method does. */
    failForeignKeys?: boolean;
    /**
     * Answer `get_foreign_keys` only after this many milliseconds, as a slow
     * driver does: one delay for every table, or a delay per table name.
     */
    foreignKeyDelayMs?: number | Record<string, number>;
    /** Answer `get_columns` for these tables only after this many milliseconds. */
    columnDelayMs?: Record<string, number>;
    /**
     * What `get_columns` does for these tables, call by call, instead of answering
     * with their columns: `'fail'` rejects, `'malformed'` answers with no list.
     */
    columnFaults?: Record<string, Array<'fail' | 'malformed'>>;
    /**
     * With the default `match` the provider flags every list opened at an empty
     * word as incomplete; `upper` leaves the flag to the rules under test.
     */
    keywordCase?: 'match' | 'upper' | 'lower';
    connectionId?: string;
}

type CompletionResult = {suggestions: Suggestion[]; incomplete?: boolean};

/** One provider registration on a recording client. */
const createHarness = (options: HarnessOptions = {}) => {
    const foreignKeys = options.foreignKeys ?? FOREIGN_KEYS;
    const calls: Call[] = [];
    const columnFaults = Object.fromEntries(
        Object.entries(options.columnFaults ?? {}).map(([table, faults]) => [table, [...faults]]),
    );
    const client = {
        call: async (command: string, request: {tableName?: string; schema?: string}) => {
            const tableName = request?.tableName ?? '';
            calls.push({command, tableName, schema: request?.schema});
            if (command === 'get_columns') {
                const delay = options.columnDelayMs?.[tableName];
                if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
                const fault = columnFaults[tableName]?.shift();
                if (fault === 'fail') throw new Error('Method not found: get_columns');
                if (fault === 'malformed') return null;
                return COLUMNS[tableName] ?? [];
            }
            if (command === 'get_foreign_keys') {
                const delay =
                    typeof options.foreignKeyDelayMs === 'object'
                        ? options.foreignKeyDelayMs[tableName]
                        : options.foreignKeyDelayMs;
                // Read when the call is made, as a driver reads the catalog: a
                // slow answer describes the schema as it was when it was asked.
                const rows =
                    foreignKeys[`${request?.schema ?? ''}.${tableName}`] ??
                    foreignKeys[tableName] ??
                    [];
                if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
                if (options.failForeignKeys) throw new Error('Method not found: get_foreign_keys');
                return rows;
            }
            return [];
        },
    } as unknown as TypedCommandCaller;

    const monaco = createMonaco();
    registerSqlAutocomplete(
        monaco as unknown as Parameters<typeof registerSqlAutocomplete>[0],
        options.connectionId ?? 'conn1',
        options.tables ?? TABLES,
        options.schema ?? null,
        options.driver === undefined ? 'sqlite' : options.driver,
        client,
        options.keywordCase,
    );
    const provider = (
        monaco.languages.registerCompletionItemProvider.mock.calls as unknown as Array<
            [
                string,
                {
                    provideCompletionItems: (
                        model: unknown,
                        position: {lineNumber: number; column: number},
                    ) => Promise<CompletionResult>;
                },
            ]
        >
    )[0][1];

    return {
        calls,
        client,
        foreignKeyCalls: () =>
            calls.filter((c) => c.command === 'get_foreign_keys').map((c) => c.tableName),
        columnCalls: () => calls.filter((c) => c.command === 'get_columns').map((c) => c.tableName),
        /** The provider's whole answer, with the flag that makes Monaco ask again. */
        request: (sql: string): Promise<CompletionResult> => {
            const model = createModel(sql);
            return provider.provideCompletionItems(model, model.end);
        },
        complete: async (sql: string): Promise<Suggestion[]> => {
            const model = createModel(sql);
            const result = await provider.provideCompletionItems(model, model.end);
            return result.suggestions;
        },
    };
};

/** The join-condition items: the only suggestions that insert an equality. */
const joinItems = (suggestions: Suggestion[]): Suggestion[] =>
    suggestions.filter((s) => s.insertText.includes(' = '));
const conditions = (suggestions: Suggestion[]): string[] =>
    joinItems(suggestions).map((s) => s.insertText);

const complete = async (sql: string, options?: HarnessOptions): Promise<Suggestion[]> =>
    createHarness(options).complete(sql);

const pluginCapabilities = (overrides: Partial<DriverCapabilities>): DriverCapabilities => ({
    schemas: false,
    views: true,
    routines: false,
    file_based: false,
    folder_based: false,
    identifier_quote: '"',
    alter_primary_key: false,
    ...overrides,
});

describe('join conditions from foreign keys', () => {
    beforeEach(() => {
        clearAutocompleteCache();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe('what the provider already does', () => {
        it('reports the ON clause and the joined table for the cursor after ON', () => {
            const context = analyzeSqlContext('SELECT * FROM orders o JOIN customers c ON ');
            expect(context.clause).toBe('on');
            expect(context.lastTableRef).toBe('c');
        });

        it('resolves the aliases of the tables in the query', () => {
            const aliases = parseTablesFromQuery('SELECT * FROM orders o JOIN customers c ON ');
            expect(aliases?.get('o')?.name).toBe('orders');
            expect(aliases?.get('c')?.name).toBe('customers');
        });

        it('offers the columns of both tables and keywords after ON', async () => {
            const harness = createHarness();
            const suggestions = await harness.complete(
                'SELECT * FROM orders o JOIN customers c ON ',
            );
            const columns = suggestions.filter((s) => s.kind === KIND.Field);
            expect(columns.map((s) => s.label)).toEqual(
                expect.arrayContaining(['id', 'name', 'customer_id', 'total']),
            );
            expect(suggestions.some((s) => s.kind === KIND.Keyword)).toBe(true);
            expect(
                harness.calls
                    .filter((c) => c.command === 'get_columns')
                    .map((c) => c.tableName)
                    .sort(),
            ).toEqual(['customers', 'orders']);
        });

        it('offers no join condition when the driver returns no foreign keys', async () => {
            const suggestions = await complete('SELECT * FROM orders o JOIN customers c ON ', {
                foreignKeys: {},
            });
            expect(conditions(suggestions)).toEqual([]);
        });
    });

    describe('one item per foreign key', () => {
        it('uses the key of an earlier table that references the joined table', async () => {
            const suggestions = await complete('SELECT * FROM orders o JOIN customers c ON ');
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
        });

        it('uses the key of the joined table that references an earlier table', async () => {
            const suggestions = await complete('SELECT * FROM customers c JOIN orders o ON ');
            expect(conditions(suggestions)).toEqual(['o.customer_id = c.id']);
        });

        it('joins the columns of a composite key with AND, in key order', async () => {
            const suggestions = await complete('SELECT * FROM order_items i JOIN shipments s ON ');
            expect(conditions(suggestions)).toEqual([
                's.order_id = i.order_id AND s.line_no = i.line_no',
            ]);
        });

        it('offers each of several keys between two tables as its own item', async () => {
            const suggestions = await complete('SELECT * FROM accounts a JOIN transfers t ON ');
            expect(conditions(suggestions)).toEqual([
                't.to_account = a.id',
                't.from_account = a.id',
            ]);
        });

        it('offers both directions for a table joined to itself', async () => {
            const suggestions = await complete('SELECT * FROM employees e JOIN employees m ON ');
            expect(conditions(suggestions)).toEqual(['m.manager_id = e.id', 'm.id = e.manager_id']);
        });

        it('looks at every table that precedes the joined one', async () => {
            const suggestions = await complete(
                'SELECT * FROM customers c JOIN orders o ON o.customer_id = c.id JOIN order_items i ON ',
            );
            expect(conditions(suggestions)).toEqual(['i.order_id = o.id']);
        });

        it('describes the key in the documentation and leaves the row to the condition', async () => {
            const [item] = joinItems(await complete('SELECT * FROM orders o JOIN customers c ON '));
            expect(item.label).toBe('c.id = o.customer_id');
            expect(item.documentation).toBe('orders (customer_id) → customers (id)');
            expect(item.detail).toBeUndefined();
        });
    });

    describe('aliases and quoting', () => {
        it('copies aliases as they are written in the query', async () => {
            const suggestions = await complete('SELECT * FROM orders O JOIN customers C ON ');
            expect(conditions(suggestions)).toEqual(['C.id = O.customer_id']);
        });

        it('uses the table name when the query gives no alias', async () => {
            const suggestions = await complete('SELECT * FROM orders JOIN customers ON ');
            expect(conditions(suggestions)).toEqual(['customers.id = orders.customer_id']);
        });

        it('leaves out the schema of a qualified table without an alias', async () => {
            const suggestions = await complete(
                'SELECT * FROM shop.orders JOIN shop.customers ON ',
                {tables: TABLES.map((t) => ({...t, schema: 'shop'}))},
            );
            expect(conditions(suggestions)).toEqual(['customers.id = orders.customer_id']);
        });

        it('keeps a quoted table name and quotes a column that needs it', async () => {
            const suggestions = await complete('SELECT * FROM orders JOIN "order notes" ON ');
            expect(conditions(suggestions)).toEqual(['"order notes"."order id" = orders.id']);
        });

        it('keeps a quoted alias', async () => {
            const suggestions = await complete('SELECT * FROM orders o JOIN customers "My C" ON ');
            expect(conditions(suggestions)).toEqual(['"My C".id = o.customer_id']);
        });

        it("quotes columns with the identifier quote of a plugin's capabilities", async () => {
            const mysql = pluginCapabilities({identifier_quote: '`', sql_dialect: 'mysql'});
            expect(
                conditions(
                    await complete('SELECT * FROM orders o JOIN `order notes` n ON ', {
                        driver: mysql,
                    }),
                ),
            ).toEqual(['n.`order id` = o.id']);

            const brackets = pluginCapabilities({identifier_quote: '[', sql_dialect: 'mssql'});
            expect(
                conditions(
                    await complete('SELECT * FROM orders o JOIN "order notes" n ON ', {
                        driver: brackets,
                    }),
                ),
            ).toEqual(['n.[order id] = o.id']);
        });
    });

    describe('where the items appear', () => {
        it('puts them before every other suggestion, in the order they were built', async () => {
            const suggestions = await complete('SELECT * FROM accounts a JOIN transfers t ON ');
            const items = joinItems(suggestions);
            const others = suggestions.filter((s) => !items.includes(s));

            expect(items.map((s) => s.sortText)).toEqual(['00_00', '00_01']);
            expect(others.some((s) => s.kind === KIND.Field)).toBe(true);
            expect(others.some((s) => s.kind === KIND.Keyword)).toBe(true);
            // Monaco orders the list by plain string comparison of sortText.
            for (const item of items) {
                for (const other of others) {
                    expect(item.sortText! < other.sortText!).toBe(true);
                }
            }
        });

        it('replaces only the word being typed', async () => {
            const sql = 'SELECT * FROM orders o JOIN customers c ON c';
            const [item] = joinItems(await complete(sql));

            expect(item.label).toBe('c.id = o.customer_id');
            expect(item.insertText).toBe(item.label);
            expect(item.filterText).toBeUndefined();
            expect(item.range).toEqual({
                startLineNumber: 1,
                endLineNumber: 1,
                startColumn: sql.length,
                endColumn: sql.length + 1,
            });
            expect(createModel(sql).getValueInRange(item.range)).toBe('c');
        });

        it('reads an ON that sits on an earlier line', async () => {
            const suggestions = await complete('SELECT *\nFROM orders o\nJOIN customers c ON\n  ');
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
        });

        it('accepts a lowercase on', async () => {
            const suggestions = await complete('select * from orders o join customers c on ');
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
        });

        it.each([
            [
                'after AND in the same ON',
                'SELECT * FROM orders o JOIN customers c ON c.id = 1 AND ',
            ],
            ['after a dot', 'SELECT * FROM orders o JOIN customers c ON c.'],
            ['in WHERE', 'SELECT * FROM orders o JOIN customers c ON c.id = 1 WHERE '],
            ['after a comparison operator', 'SELECT * FROM orders o JOIN customers c ON c.id = '],
            ['after JOIN', 'SELECT * FROM orders o JOIN '],
            ['after FROM', 'SELECT * FROM '],
            [
                'after a second ON behind a finished condition',
                'SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id ON ',
            ],
            [
                'after the ON of an INSERT ... SELECT',
                'INSERT INTO orders (customer_id) SELECT id FROM customers ON ',
            ],
            ['after the ON of an INSERT ... VALUES', 'INSERT INTO orders VALUES (1, 2, 3) ON '],
            [
                'after a JOIN ... ON that is commented out',
                'SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id\n-- JOIN customers c ON\n',
            ],
            ['inside an opened identifier quote', 'SELECT * FROM orders o JOIN customers c ON "'],
        ])('offers none and reads no foreign keys %s', async (_where, sql) => {
            const harness = createHarness();
            const suggestions = await harness.complete(sql);
            expect(conditions(suggestions)).toEqual([]);
            expect(harness.foreignKeyCalls()).toEqual([]);
        });

        it('skips a CTE, which has no foreign keys', async () => {
            const harness = createHarness();
            const suggestions = await harness.complete(
                'WITH recent AS (SELECT * FROM orders) SELECT * FROM recent r JOIN customers c ON ',
            );
            expect(conditions(suggestions)).toEqual([]);
            expect(harness.foreignKeyCalls()).toEqual([]);
        });
    });

    describe('the tables a condition can name', () => {
        // `invoices` has a foreign key to `customers`, so a condition that names
        // it shows a table read from outside the FROM list being written.
        it('leaves out the target of an INSERT ... SELECT', async () => {
            const harness = createHarness();
            const suggestions = await harness.complete(
                'INSERT INTO invoices (customer_id) SELECT c.id FROM orders o JOIN customers c ON ',
            );
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
            expect(harness.foreignKeyCalls().sort()).toEqual(['customers', 'orders']);
        });

        it('leaves out the target of an UPDATE ... FROM', async () => {
            const suggestions = await complete(
                'UPDATE invoices SET customer_id = c.id FROM orders o JOIN customers c ON ',
            );
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
        });

        it('reads the UNION branch being written, not an earlier one', async () => {
            const suggestions = await complete(
                'SELECT c.id FROM invoices i JOIN customers c ON c.id = i.customer_id ' +
                    'UNION ALL SELECT c.id FROM orders o JOIN customers c ON ',
            );
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
        });

        it('reads a branch written without SELECT from its set operator', async () => {
            const suggestions = await complete(
                'FROM invoices i JOIN customers c ON c.id = i.customer_id ' +
                    'UNION ALL FROM orders o JOIN customers c ON ',
            );
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
        });

        it('ignores a join that is commented out', async () => {
            const suggestions = await complete(
                'SELECT * FROM orders o\n' +
                    '-- JOIN invoices i ON i.customer_id = o.customer_id\n' +
                    'JOIN customers c ON ',
            );
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
        });

        it('ignores a table named in a string literal', async () => {
            const suggestions = await complete(
                "SELECT 'from invoices i' AS note FROM orders o JOIN customers c ON ",
            );
            expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
        });

        describe('names that differ only by case', () => {
            // PostgreSQL holds `orders` and `"Orders"` as two tables.
            const buyerKey: ForeignKey[] = [
                {
                    name: 'fk_0_customers',
                    column_name: 'buyer_id',
                    ref_table: 'customers',
                    ref_column: 'id',
                    seq_in_fk: 1,
                },
            ];

            it('reads the table whose name is written exactly', async () => {
                const options: HarnessOptions = {
                    tables: [{name: 'Orders'}, {name: 'orders'}, {name: 'customers'}],
                    foreignKeys: {...FOREIGN_KEYS, Orders: buyerKey},
                };
                expect(
                    conditions(
                        await complete('SELECT * FROM orders o JOIN customers c ON ', options),
                    ),
                ).toEqual(['c.id = o.customer_id']);
                expect(
                    conditions(
                        await complete('SELECT * FROM "Orders" o JOIN customers c ON ', options),
                    ),
                ).toEqual(['c.id = o.buyer_id']);
            });

            it('still finds a table that is written in another case', async () => {
                const harness = createHarness({
                    tables: [{name: 'Orders'}, {name: 'customers'}],
                    foreignKeys: {Orders: buyerKey},
                });
                const suggestions = await harness.complete(
                    'SELECT * FROM orders o JOIN customers c ON ',
                );
                expect(conditions(suggestions)).toEqual(['c.id = o.buyer_id']);
                expect(harness.foreignKeyCalls().sort()).toEqual(['Orders', 'customers']);
            });

            describe('in the table a key references', () => {
                // `orders.customer_id` references `"Customers"`; `customers` is
                // another table, with no key to or from `orders`.
                const options: HarnessOptions = {
                    tables: [{name: 'customers'}, {name: 'Customers'}, {name: 'orders'}],
                    foreignKeys: {
                        orders: [
                            {
                                name: 'fk_orders_customer',
                                column_name: 'customer_id',
                                ref_table: 'Customers',
                                ref_column: 'id',
                                seq_in_fk: 1,
                            },
                        ],
                    },
                };

                it('offers the key for the referenced table only', async () => {
                    expect(
                        conditions(
                            await complete(
                                'SELECT * FROM orders o JOIN "Customers" c ON ',
                                options,
                            ),
                        ),
                    ).toEqual(['c.id = o.customer_id']);
                    expect(
                        conditions(
                            await complete('SELECT * FROM orders o JOIN customers c ON ', options),
                        ),
                    ).toEqual([]);
                });

                it('does the same when the joined table declares the key', async () => {
                    expect(
                        conditions(
                            await complete(
                                'SELECT * FROM "Customers" c JOIN orders o ON ',
                                options,
                            ),
                        ),
                    ).toEqual(['o.customer_id = c.id']);
                    expect(
                        conditions(
                            await complete('SELECT * FROM customers c JOIN orders o ON ', options),
                        ),
                    ).toEqual([]);
                });

                it('tells the two tables apart when both are in the query', async () => {
                    const suggestions = await complete(
                        'SELECT * FROM "Customers" k JOIN customers c ON c.id = k.id JOIN orders o ON ',
                        options,
                    );
                    expect(conditions(suggestions)).toEqual(['o.customer_id = k.id']);
                });

                it('still matches a key that spells the only such table in another case', async () => {
                    // SQLite reports the name as the key's declaration spells it.
                    const suggestions = await complete(
                        'SELECT * FROM orders o JOIN customers c ON ',
                        {...options, tables: [{name: 'customers'}, {name: 'orders'}]},
                    );
                    expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
                });
            });
        });
    });

    describe('foreign-key metadata', () => {
        it('reads the keys of each table in the join once and caches them', async () => {
            const harness = createHarness();
            const sql = 'SELECT * FROM orders o JOIN customers c ON ';

            await harness.complete(sql);
            expect(harness.foreignKeyCalls().sort()).toEqual(['customers', 'orders']);

            await harness.complete(sql);
            await harness.complete(`${sql}c`);
            expect(harness.foreignKeyCalls()).toHaveLength(2);

            clearAutocompleteCache('conn1');
            await harness.complete(sql);
            expect(harness.foreignKeyCalls()).toHaveLength(4);
        });

        it('caches a table without foreign keys like any other', async () => {
            const harness = createHarness({foreignKeys: {}});
            const sql = 'SELECT * FROM orders o JOIN customers c ON ';
            vi.useFakeTimers();

            await harness.complete(sql);
            vi.advanceTimersByTime(60 * 1000);
            await harness.complete(sql);
            expect(harness.foreignKeyCalls()).toHaveLength(2);
        });

        it('offers nothing new for a driver that cannot read foreign keys', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const sql = 'SELECT * FROM orders o JOIN customers c ON ';
            const withoutKeys = await complete(sql, {foreignKeys: {}});
            clearAutocompleteCache();

            const harness = createHarness({failForeignKeys: true});
            vi.useFakeTimers();
            const suggestions = await harness.complete(sql);

            expect(conditions(suggestions)).toEqual([]);
            expect(suggestions.map((s) => [s.label, s.sortText])).toEqual(
                withoutKeys.map((s) => [s.label, s.sortText]),
            );
            expect(warn).toHaveBeenCalledTimes(2);

            // A failed lookup is retried, but not on every keystroke.
            await harness.complete(sql);
            expect(harness.foreignKeyCalls()).toHaveLength(2);
            vi.advanceTimersByTime(31 * 1000);
            await harness.complete(sql);
            expect(harness.foreignKeyCalls()).toHaveLength(4);
        });

        it('uses the primary key when a key names no referenced column', async () => {
            const suggestions = await complete('SELECT * FROM customers c JOIN reviews r ON ');
            expect(conditions(suggestions)).toEqual(['r.customer_id = c.id']);
        });

        it('skips a composite key that names no referenced columns', async () => {
            const suggestions = await complete('SELECT * FROM order_items i JOIN returns r ON ');
            expect(conditions(suggestions)).toEqual([]);
        });

        describe('a slow lookup', () => {
            const sql = 'SELECT * FROM orders o JOIN customers c ON ';
            /** Starts a request and reports its answer once it is there. */
            const start = (harness: ReturnType<typeof createHarness>, statement = sql) => {
                const state: {result?: CompletionResult} = {};
                void harness.request(statement).then((result) => {
                    state.result = result;
                });
                return state;
            };

            beforeEach(() => {
                vi.useFakeTimers();
            });

            it('does not hold the list back', async () => {
                const harness = createHarness({foreignKeyDelayMs: 10_000, keywordCase: 'upper'});
                const first = start(harness);

                // The columns and keywords come without waiting for the driver, and
                // the flag makes Monaco ask again on the next keystroke.
                await vi.advanceTimersByTimeAsync(1_000);
                expect(first.result).toBeDefined();
                expect(conditions(first.result!.suggestions)).toEqual([]);
                expect(first.result!.suggestions.some((s) => s.kind === KIND.Field)).toBe(true);
                expect(first.result!.suggestions.some((s) => s.kind === KIND.Keyword)).toBe(true);
                expect(first.result!.incomplete).toBe(true);

                // Once the driver has answered, the next request has the condition.
                await vi.advanceTimersByTimeAsync(10_000);
                const later = await harness.request(sql);
                expect(conditions(later.suggestions)).toEqual(['c.id = o.customer_id']);
                expect(later.incomplete).toBeUndefined();
            });

            it('waits for the driver up to the limit and no longer', async () => {
                const harness = createHarness({foreignKeyDelayMs: 10_000});
                const first = start(harness);
                await vi.advanceTimersByTimeAsync(FOREIGN_KEY_WAIT_MS - 1);
                expect(first.result).toBeUndefined();
                await vi.advanceTimersByTimeAsync(1);
                expect(first.result).toBeDefined();
            });

            it('returns at once when the driver answers within the limit', async () => {
                const harness = createHarness({foreignKeyDelayMs: FOREIGN_KEY_WAIT_MS - 50});
                const first = start(harness);
                await vi.advanceTimersByTimeAsync(FOREIGN_KEY_WAIT_MS - 50);
                expect(conditions(first.result!.suggestions)).toEqual(['c.id = o.customer_id']);
            });

            it('does not hold the list back for a plugin driver either', async () => {
                const harness = createHarness({
                    foreignKeyDelayMs: 10_000,
                    driver: pluginCapabilities({identifier_quote: '`', sql_dialect: 'mysql'}),
                });
                const first = start(harness);
                await vi.advanceTimersByTimeAsync(1_000);
                expect(first.result).toBeDefined();
                expect(conditions(first.result!.suggestions)).toEqual([]);
            });

            it('starts no second lookup and waits no second time while one is running', async () => {
                const harness = createHarness({foreignKeyDelayMs: 10_000});
                const first = start(harness);
                await vi.advanceTimersByTimeAsync(1_000);
                expect(first.result).toBeDefined();

                // The lookups are a second old: this request joins them and has
                // nothing left to wait for.
                const second = start(harness);
                await vi.advanceTimersByTimeAsync(0);
                expect(second.result).toBeDefined();
                expect(harness.foreignKeyCalls()).toHaveLength(2);
            });

            it('uses the keys that have arrived and leaves the rest for the next request', async () => {
                const statement =
                    'SELECT * FROM customers c ' +
                    'JOIN order_items i ON i.order_id = c.id ' +
                    'JOIN orders o ON ';
                const harness = createHarness({
                    foreignKeyDelayMs: {order_items: 10_000},
                    keywordCase: 'upper',
                });
                const first = start(harness, statement);
                await vi.advanceTimersByTimeAsync(1_000);

                // `orders` has answered and declares the key to `customers`; the key
                // to `orders` is declared by `order_items`, which has not.
                expect(first.result).toBeDefined();
                expect(conditions(first.result!.suggestions)).toEqual(['o.customer_id = c.id']);
                expect(first.result!.incomplete).toBe(true);

                await vi.advanceTimersByTimeAsync(10_000);
                const later = await harness.request(statement);
                expect(conditions(later.suggestions)).toEqual([
                    'o.customer_id = c.id',
                    'o.id = i.order_id',
                ]);
                expect(later.incomplete).toBeUndefined();
            });

            it('does not flag the list for a lookup that failed', async () => {
                const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
                const harness = createHarness({failForeignKeys: true, keywordCase: 'upper'});
                const result = await harness.request(sql);
                expect(conditions(result.suggestions)).toEqual([]);
                expect(result.incomplete).toBeUndefined();
                expect(warn).toHaveBeenCalled();
            });

            it('does not keep the answer of a lookup that a cache clear overtook', async () => {
                const harness = createHarness({foreignKeyDelayMs: 10_000});
                const first = start(harness);
                await vi.advanceTimersByTimeAsync(1_000);
                expect(first.result).toBeDefined();

                // The schema changes while the driver is still answering.
                clearAutocompleteCache('conn1');
                await vi.advanceTimersByTimeAsync(10_000);
                expect(harness.foreignKeyCalls()).toHaveLength(2);

                // What came back describes the schema before the clear: ask again.
                const second = start(harness);
                await vi.advanceTimersByTimeAsync(1_000);
                expect(second.result).toBeDefined();
                expect(harness.foreignKeyCalls()).toHaveLength(4);
            });

            // Item 2 of the review of #1906: the test above has no second request
            // before the old answer lands, so it passes with the identity check
            // weakened to `foreignKeyLookups.has(cacheKey)`. This one does not.
            it('does not let an overtaken lookup answer for the one started after the clear', async () => {
                const foreignKeys = {...FOREIGN_KEYS};
                const harness = createHarness({
                    foreignKeys,
                    foreignKeyDelayMs: 10_000,
                    keywordCase: 'upper',
                });
                const first = start(harness);
                await vi.advanceTimersByTimeAsync(1_000);
                expect(first.result).toBeDefined();

                // The key is dropped and the caches are cleared while the driver
                // is still answering with the key.
                foreignKeys.orders = [];
                clearAutocompleteCache('conn1');

                // A second request starts new lookups, a second after the clear.
                await vi.advanceTimersByTimeAsync(1_000);
                const second = start(harness);
                await vi.advanceTimersByTimeAsync(FOREIGN_KEY_WAIT_MS);
                expect(second.result).toBeDefined();
                expect(harness.foreignKeyCalls()).toHaveLength(4);

                // The first lookups answer with the dropped key; the new ones are
                // still running, and theirs is the answer to wait for.
                await vi.advanceTimersByTimeAsync(8_500);
                const third = await harness.request(sql);
                expect(conditions(third.suggestions)).toEqual([]);
                expect(third.incomplete).toBe(true);
                expect(harness.foreignKeyCalls()).toHaveLength(4);

                // The new lookups answer: no key, and nothing is read again.
                await vi.advanceTimersByTimeAsync(2_000);
                const fourth = await harness.request(sql);
                expect(conditions(fourth.suggestions)).toEqual([]);
                expect(fourth.incomplete).toBeUndefined();
                expect(harness.foreignKeyCalls()).toHaveLength(4);
            });

            it("keeps the answer when another connection's cache is cleared", async () => {
                const harness = createHarness({foreignKeyDelayMs: 10_000});
                start(harness);
                await vi.advanceTimersByTimeAsync(1_000);

                clearAutocompleteCache('conn2');
                await vi.advanceTimersByTimeAsync(10_000);

                expect(conditions(await harness.complete(sql))).toEqual(['c.id = o.customer_id']);
                expect(harness.foreignKeyCalls()).toHaveLength(2);
            });
        });

        describe('columns read for the join', () => {
            it('reads none of its own when the keys name their columns', async () => {
                const harness = createHarness();
                const suggestions = await harness.complete(
                    'SELECT * FROM customers c JOIN orders o ON o.customer_id = c.id ' +
                        'JOIN order_items i ON i.order_id = o.id ' +
                        'JOIN shipments s ON s.order_id = i.order_id ' +
                        'JOIN employees e ON e.id = c.id ' +
                        'JOIN accounts a ON a.id = c.id ' +
                        'JOIN transfers t ON ',
                );
                expect(conditions(suggestions)).toEqual([
                    't.to_account = a.id',
                    't.from_account = a.id',
                ]);
                // The column list reads the joined table and the first four of the
                // statement; the join adds nothing to that.
                expect(harness.columnCalls().sort()).toEqual([
                    'customers',
                    'order_items',
                    'orders',
                    'shipments',
                    'transfers',
                ]);
                expect(harness.foreignKeyCalls()).toHaveLength(5);
            });

            // `reviews` declares its key as `REFERENCES customers`, without a column.
            const longJoin =
                'SELECT * FROM orders o JOIN order_items i ON i.order_id = o.id ' +
                'JOIN shipments s ON s.order_id = i.order_id ' +
                'JOIN accounts a ON a.id = o.id ' +
                'JOIN transfers t ON t.to_account = a.id ' +
                'JOIN employees e ON e.id = o.id ' +
                'JOIN customers c ON c.id = o.customer_id ' +
                'JOIN reviews r ON ';

            it('reads the primary key of a table the column list did not read', async () => {
                const harness = createHarness({keywordCase: 'upper'});
                const result = await harness.request(longJoin);
                expect(conditions(result.suggestions)).toEqual(['r.customer_id = c.id']);
                expect(result.incomplete).toBeUndefined();
                // The column list's five tables, and `customers` for its primary key.
                expect(harness.columnCalls().sort()).toEqual([
                    'accounts',
                    'customers',
                    'order_items',
                    'orders',
                    'reviews',
                    'shipments',
                ]);
            });

            it('reads none for a table whose name only matches the key by case', async () => {
                // The connection lists `customers` and `Customers`, and the key of
                // `reviews` names `Customers`: `customers` gets no condition, so
                // its primary key is not read either.
                const harness = createHarness({
                    tables: [...TABLES, {name: 'Customers'}],
                    foreignKeys: {
                        ...FOREIGN_KEYS,
                        reviews: [{...FOREIGN_KEYS.reviews[0], ref_table: 'Customers'}],
                    },
                });
                const suggestions = await harness.complete(longJoin);
                expect(conditions(suggestions)).toEqual([]);
                expect(harness.columnCalls().sort()).toEqual([
                    'accounts',
                    'order_items',
                    'orders',
                    'reviews',
                    'shipments',
                ]);
            });

            it('reads it in a later UNION branch too', async () => {
                const harness = createHarness();
                const suggestions = await harness.complete(
                    'SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id ' +
                        'UNION ALL SELECT 1 FROM customers c JOIN reviews r ON ',
                );
                expect(conditions(suggestions)).toEqual(['r.customer_id = c.id']);
                // The column list reads the first branch; the join needs `customers`.
                expect(harness.columnCalls().sort()).toEqual([
                    'customers',
                    'order_items',
                    'orders',
                ]);
            });

            it('leaves out a condition whose primary key is late', async () => {
                vi.useFakeTimers();
                const harness = createHarness({
                    columnDelayMs: {customers: 10_000},
                    keywordCase: 'upper',
                });
                const state: {result?: CompletionResult} = {};
                void harness.request(longJoin).then((result) => {
                    state.result = result;
                });
                await vi.advanceTimersByTimeAsync(1_000);

                expect(state.result).toBeDefined();
                expect(conditions(state.result!.suggestions)).toEqual([]);
                expect(state.result!.incomplete).toBe(true);
            });

            // Item 3 of the review of #1906: the primary-key read is not shared
            // between requests, so each keystroke while it runs sends another.
            it('reads a primary key once while requests keep coming', async () => {
                vi.useFakeTimers();
                const harness = createHarness({
                    columnDelayMs: {customers: 10_000},
                    keywordCase: 'upper',
                });
                for (let keystroke = 0; keystroke < 3; keystroke++) {
                    void harness.request(longJoin);
                    await vi.advanceTimersByTimeAsync(1_000);
                }
                expect(harness.columnCalls().filter((t) => t === 'customers')).toEqual([
                    'customers',
                ]);
            });

            // The same read behind the column list, which is older than #1767
            // ("Same as the column list on main").
            it('reads a table of the column list once while requests keep coming', async () => {
                vi.useFakeTimers();
                const harness = createHarness({columnDelayMs: {orders: 10_000}});
                for (let keystroke = 0; keystroke < 3; keystroke++) {
                    void harness.request('SELECT * FROM orders o WHERE ');
                    await vi.advanceTimersByTimeAsync(1_000);
                }
                expect(harness.columnCalls()).toEqual(['orders']);
            });

            // Not in the review: #1906 lists it under "Not included". A column
            // read that a cache clear overtook is cached when it answers.
            it('does not keep the columns of a read that a cache clear overtook', async () => {
                vi.useFakeTimers();
                const harness = createHarness({
                    columnDelayMs: {customers: 10_000},
                    keywordCase: 'upper',
                });
                void harness.request(longJoin);
                await vi.advanceTimersByTimeAsync(1_000);

                // The schema changes while the driver is still answering.
                clearAutocompleteCache('conn1');
                await vi.advanceTimersByTimeAsync(10_000);

                // What came back describes the table before the clear: read again.
                const state: {result?: CompletionResult} = {};
                void harness.request(longJoin).then((result) => {
                    state.result = result;
                });
                await vi.advanceTimersByTimeAsync(1_000);
                expect(state.result).toBeDefined();
                expect(harness.columnCalls().filter((t) => t === 'customers')).toHaveLength(2);
                expect(conditions(state.result!.suggestions)).toEqual([]);
                expect(state.result!.incomplete).toBe(true);
            });

            // The gap of item 2 again, for the column reads: the test above has no
            // request between the clear and the late answer, so it passes with
            // the check weakened to "a read of this table is running".
            it('does not let an overtaken column read answer for the one started after the clear', async () => {
                vi.useFakeTimers();
                const harness = createHarness({
                    columnDelayMs: {customers: 10_000},
                    keywordCase: 'upper',
                });
                const customerReads = () =>
                    harness.columnCalls().filter((t) => t === 'customers').length;
                void harness.request(longJoin);
                await vi.advanceTimersByTimeAsync(1_000);

                // The schema changes, and a second request reads `customers` again.
                clearAutocompleteCache('conn1');
                await vi.advanceTimersByTimeAsync(1_000);
                void harness.request(longJoin);
                await vi.advanceTimersByTimeAsync(1_000);
                expect(customerReads()).toBe(2);

                // The first read answers; the second is still running, and its
                // answer is the one to wait for.
                await vi.advanceTimersByTimeAsync(7_500);
                const state: {result?: CompletionResult} = {};
                void harness.request(longJoin).then((result) => {
                    state.result = result;
                });
                await vi.advanceTimersByTimeAsync(500);
                expect(state.result).toBeDefined();
                expect(conditions(state.result!.suggestions)).toEqual([]);
                expect(state.result!.incomplete).toBe(true);
                expect(customerReads()).toBe(2);

                // The second read answers: the key is known and nothing is read again.
                await vi.advanceTimersByTimeAsync(2_000);
                const last = await harness.request(longJoin);
                expect(conditions(last.suggestions)).toEqual(['r.customer_id = c.id']);
                expect(customerReads()).toBe(2);
            });

            // A read that gave no columns is not kept, running or cached.
            it.each(['fail', 'malformed'] as const)(
                'reads again after a read that ended in "%s"',
                async (fault) => {
                    const harness = createHarness({
                        columnFaults: {customers: [fault]},
                        keywordCase: 'upper',
                    });
                    vi.spyOn(console, 'error').mockImplementation(() => undefined);
                    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

                    const first = await harness.request(longJoin);
                    expect(conditions(first.suggestions)).toEqual([]);

                    const second = await harness.request(longJoin);
                    expect(conditions(second.suggestions)).toEqual(['r.customer_id = c.id']);
                    expect(harness.columnCalls().filter((t) => t === 'customers')).toHaveLength(2);
                },
            );

            // SQL diagnostics read columns with a maximum age, so that an error
            // never rests on columns from before a DDL statement.
            it('shares a running read only with a caller it is recent enough for', async () => {
                vi.useFakeTimers();
                const harness = createHarness({columnDelayMs: {customers: 10_000}});
                const read = (maxAgeMs?: number) =>
                    getTableColumns(
                        harness.client,
                        'conn1',
                        'customers',
                        undefined,
                        undefined,
                        maxAgeMs,
                    );

                const first = read();
                await vi.advanceTimersByTimeAsync(6_000);
                // That read began 6 s ago: too old for a caller that accepts 5 s.
                const second = read(5_000);
                expect(harness.columnCalls()).toHaveLength(2);

                // The newer read is shared, with and without a maximum age.
                await vi.advanceTimersByTimeAsync(1_000);
                const third = read(5_000);
                const fourth = read();
                expect(harness.columnCalls()).toHaveLength(2);

                await vi.advanceTimersByTimeAsync(20_000);
                const answers = await Promise.all([first, second, third, fourth]);
                expect(answers.map((columns) => columns.length)).toEqual([2, 2, 2, 2]);
                // An answer was kept: a later caller reads nothing.
                await read();
                expect(harness.columnCalls()).toHaveLength(2);
            });
        });

        describe('across schemas', () => {
            const tables: TableInfo[] = [
                {name: 'invoices', schema: 'billing'},
                {name: 'customers', schema: 'public'},
                {name: 'customers', schema: 'archive'},
            ];
            const key = (refSchema?: string): Record<string, ForeignKey[]> => ({
                'billing.invoices': [
                    {
                        name: 'fk_invoices_customer',
                        column_name: 'customer_id',
                        ref_table: 'customers',
                        ref_column: 'id',
                        ...(refSchema ? {ref_schema: refSchema} : {}),
                        seq_in_fk: 1,
                    },
                ],
            });
            const postgres = pluginCapabilities({schemas: true, sql_dialect: 'postgres'});

            it('follows ref_schema to the referenced table', async () => {
                const options = {
                    tables,
                    driver: postgres,
                    schema: 'public',
                    foreignKeys: key('public'),
                };
                expect(
                    conditions(
                        await complete(
                            'SELECT * FROM billing.invoices i JOIN public.customers c ON ',
                            options,
                        ),
                    ),
                ).toEqual(['c.id = i.customer_id']);
                clearAutocompleteCache();
                expect(
                    conditions(
                        await complete(
                            'SELECT * FROM billing.invoices i JOIN archive.customers c ON ',
                            options,
                        ),
                    ),
                ).toEqual([]);
            });

            it('matches the table by name when the driver reports no ref_schema', async () => {
                const suggestions = await complete(
                    'SELECT * FROM billing.invoices i JOIN archive.customers c ON ',
                    {tables, driver: postgres, schema: 'public', foreignKeys: key()},
                );
                expect(conditions(suggestions)).toEqual(['c.id = i.customer_id']);
            });

            it('asks for the keys of a table in its own schema', async () => {
                const harness = createHarness({
                    tables,
                    driver: postgres,
                    schema: 'public',
                    foreignKeys: key('public'),
                });
                await harness.complete('SELECT * FROM billing.invoices i JOIN customers c ON ');
                expect(
                    harness.calls
                        .filter((c) => c.command === 'get_foreign_keys')
                        .map((c) => `${c.schema}.${c.tableName}`)
                        .sort(),
                ).toEqual(['billing.invoices', 'public.customers']);
            });
        });

        // Promised in #1906: PostgreSQL schemas `"Sales"` and `sales`, each with a
        // table `regions`, and a key from `public.visits` to the quoted one. The
        // connection gives completion the tables of the active schema only, as
        // the app does (`useSqlAutocompleteRegistration`).
        describe('schemas that differ only by case', () => {
            const options: HarnessOptions = {
                tables: [{name: 'visits', schema: 'public'}],
                driver: pluginCapabilities({schemas: true, sql_dialect: 'postgres'}),
                schema: 'public',
                foreignKeys: {
                    'public.visits': [
                        {
                            name: 'fk_visits_region',
                            column_name: 'region_id',
                            ref_table: 'regions',
                            ref_column: 'id',
                            ref_schema: 'Sales',
                            seq_in_fk: 1,
                        },
                    ],
                },
            };

            it('offers the key for the table in the schema it references', async () => {
                const suggestions = await complete(
                    'SELECT * FROM visits v JOIN "Sales".regions r ON ',
                    options,
                );
                expect(conditions(suggestions)).toEqual(['r.id = v.region_id']);
            });

            it('offers none for the table of the other schema', async () => {
                // `sales.regions` has no column `id`: PostgreSQL rejects the condition.
                const suggestions = await complete(
                    'SELECT * FROM visits v JOIN sales.regions r ON ',
                    options,
                );
                expect(conditions(suggestions)).toEqual([]);
            });
        });

        // The same pair from the other side: the active schema is `"Sales"`,
        // and the query names `sales.regions`, which PostgreSQL reads as the
        // table of the other schema.
        describe('a schema that differs only by case from the loaded one', () => {
            const options: HarnessOptions = {
                tables: [
                    {name: 'regions', schema: 'Sales'},
                    {name: 'visits', schema: 'Sales'},
                ],
                driver: pluginCapabilities({schemas: true, sql_dialect: 'postgres'}),
                schema: 'Sales',
                foreignKeys: {
                    'Sales.visits': [
                        {
                            name: 'fk_visits_region',
                            column_name: 'region_id',
                            ref_table: 'regions',
                            ref_column: 'id',
                            ref_schema: 'Sales',
                            seq_in_fk: 1,
                        },
                    ],
                },
            };
            const reads = (harness: ReturnType<typeof createHarness>, command: string) =>
                harness.calls
                    .filter((c) => c.command === command)
                    .map((c) => `${c.schema}.${c.tableName}`)
                    .sort();

            it('offers the key for the loaded table under its own name', async () => {
                const suggestions = await complete(
                    'SELECT * FROM visits v JOIN "Sales".regions r ON ',
                    options,
                );
                expect(conditions(suggestions)).toEqual(['r.id = v.region_id']);
            });

            it('offers none for the table the lowercase name means', async () => {
                const harness = createHarness(options);
                const suggestions = await harness.complete(
                    'SELECT * FROM visits v JOIN sales.regions r ON ',
                );
                expect(conditions(suggestions)).toEqual([]);
                expect(reads(harness, 'get_foreign_keys')).toEqual([
                    'Sales.visits',
                    'sales.regions',
                ]);
            });

            it('reads the columns of the table the name means', async () => {
                const harness = createHarness(options);
                await harness.complete('SELECT * FROM sales.regions r WHERE ');
                expect(reads(harness, 'get_columns')).toEqual(['sales.regions']);
            });

            it('reads them after `schema.table.`, and lists no table after `schema.`', async () => {
                const harness = createHarness(options);
                await harness.complete('SELECT sales.regions.');
                expect(reads(harness, 'get_columns')).toEqual(['sales.regions']);

                const tables = await complete('SELECT * FROM sales.', options);
                expect(tables.filter((s) => s.kind === KIND.Class)).toEqual([]);
                const loaded = await complete('SELECT * FROM "Sales".', options);
                expect(loaded.filter((s) => s.kind === KIND.Class).map((s) => s.label)).toEqual([
                    'regions',
                    'visits',
                ]);
            });

            // Two tables of a schema that is not loaded: only the key's own
            // spelling tells them apart.
            it('offers none for a table of another schema that differs by case', async () => {
                const other: HarnessOptions = {
                    ...options,
                    tables: [{name: 'visits', schema: 'public'}],
                    schema: 'public',
                    foreignKeys: {
                        'public.visits': [
                            {
                                name: 'fk_visits_region',
                                column_name: 'region_id',
                                ref_table: 'Regions',
                                ref_column: 'id',
                                ref_schema: 'Sales',
                                seq_in_fk: 1,
                            },
                        ],
                    },
                };
                expect(
                    conditions(
                        await complete('SELECT * FROM visits v JOIN "Sales".regions r ON ', other),
                    ),
                ).toEqual([]);
                expect(
                    conditions(
                        await complete(
                            'SELECT * FROM visits v JOIN "Sales"."Regions" r ON ',
                            other,
                        ),
                    ),
                ).toEqual(['r.id = v.region_id']);
            });
        });

        // PostgreSQL reads an unquoted name in lower case, whatever is loaded:
        // with only `"Users"` there, `Users` and `users` name a table that does
        // not exist, and the statement fails on it. Completion asks the driver
        // for the name PostgreSQL reads and offers nothing of `"Users"`.
        describe('a PostgreSQL name whose only loaded match differs by case', () => {
            const options: HarnessOptions = {
                tables: [
                    {name: 'Users', schema: 'public'},
                    {name: 'orders', schema: 'public'},
                ],
                driver: pluginCapabilities({schemas: true, sql_dialect: 'postgres'}),
                schema: 'public',
                foreignKeys: {
                    'public.orders': [
                        {
                            name: 'fk_orders_user',
                            column_name: 'user_id',
                            ref_table: 'Users',
                            ref_column: 'id',
                            ref_schema: 'public',
                            seq_in_fk: 1,
                        },
                    ],
                },
            };
            const columnReads = async (sql: string, harnessOptions = options) => {
                // Each read is asked of the driver, not of an earlier statement's cache.
                clearAutocompleteCache();
                const harness = createHarness(harnessOptions);
                await harness.complete(sql);
                return harness.calls
                    .filter((c) => c.command === 'get_columns')
                    .map((c) => `${c.schema}.${c.tableName}`);
            };

            it.each(['Users', 'users'])('reads the columns of `users` for %s', async (written) => {
                expect(await columnReads(`SELECT * FROM ${written} u WHERE `)).toEqual([
                    'public.users',
                ]);
            });

            it('reads them after its alias and after its name, too', async () => {
                expect(await columnReads('SELECT * FROM Users u WHERE u.')).toEqual([
                    'public.users',
                ]);
                expect(await columnReads('SELECT * FROM orders o WHERE Users.')).toContain(
                    'public.users',
                );
            });

            it('offers no condition for it', async () => {
                expect(
                    conditions(await complete('SELECT * FROM orders o JOIN Users u ON ', options)),
                ).toEqual([]);
            });

            it('reads the quoted name as the loaded table', async () => {
                expect(await columnReads('SELECT * FROM "Users" u WHERE ')).toEqual([
                    'public.Users',
                ]);
                expect(await columnReads('SELECT * FROM "Users" u WHERE u.')).toEqual([
                    'public.Users',
                ]);
                expect(
                    conditions(
                        await complete('SELECT * FROM orders o JOIN "Users" u ON ', options),
                    ),
                ).toEqual(['u.id = o.user_id']);
            });

            it('does the same with the bare `postgres` driver id', async () => {
                expect(
                    await columnReads('SELECT * FROM Users u WHERE ', {
                        ...options,
                        driver: 'postgres',
                    }),
                ).toEqual(['public.users']);
            });
        });

        // Only PostgreSQL and MySQL change. Every other dialect, and a
        // connection whose dialect completion cannot tell, keeps finding a
        // table that is written in another case, under the lowercase name the
        // parser has always given an unquoted one.
        describe.each([
            ['SQLite', 'sqlite' as Driver],
            ['Oracle', pluginCapabilities({schemas: true, sql_dialect: 'oracle'})],
            ['SQL Server', pluginCapabilities({schemas: true, sql_dialect: 'mssql'})],
            ['a generic dialect', pluginCapabilities({schemas: true, sql_dialect: 'generic'})],
            ['capabilities with no dialect', pluginCapabilities({schemas: true})],
            ['the bare `postgresql` plugin id', 'postgresql' as Driver],
            ['no driver', null],
        ])('a name that differs only by case, on %s', (_dialect, driver) => {
            const options: HarnessOptions = {
                tables: [
                    {name: 'Users', schema: 'public'},
                    {name: 'orders', schema: 'public'},
                ],
                driver,
                schema: 'public',
                foreignKeys: {
                    'public.orders': [
                        {
                            name: 'fk_orders_user',
                            column_name: 'user_id',
                            ref_table: 'Users',
                            ref_column: 'id',
                            seq_in_fk: 1,
                        },
                    ],
                },
            };

            it('still resolves to the loaded table', async () => {
                const harness = createHarness(options);
                const suggestions = await harness.complete(
                    'SELECT * FROM orders o JOIN users u ON ',
                );
                // One condition, quoted as the dialect needs (Oracle quotes `id`).
                expect(conditions(suggestions)).toHaveLength(1);
                expect(harness.columnCalls().sort()).toEqual(['Users', 'orders']);
            });

            it('still asks for a table outside the list in lower case', async () => {
                const harness = createHarness(options);
                await harness.complete('SELECT * FROM archive.Events e WHERE ');
                expect(harness.calls.filter((c) => c.command === 'get_columns')).toEqual([
                    {command: 'get_columns', tableName: 'events', schema: 'archive'},
                ]);
            });
        });

        // Promised in #1906: MySQL with case-sensitive table names holds
        // `Clients` and `clients` as two tables, and reads an unquoted name as
        // it is written. The app registers the provider with the connection's
        // capabilities; a bare driver id is what a caller without them passes.
        describe.each([
            ['the driver id', 'mysql' as Driver],
            ['capabilities', pluginCapabilities({sql_dialect: 'mysql', identifier_quote: '`'})],
        ])('unquoted MySQL names that differ only by case, with %s', (_how, driver) => {
            const key = (table: string, column: string): ForeignKey[] => [
                {
                    name: 'fk_client',
                    column_name: 'client_id',
                    ref_table: table,
                    ref_column: column,
                    seq_in_fk: 1,
                },
            ];
            const options: HarnessOptions = {
                tables: [{name: 'clients'}, {name: 'Clients'}, {name: 'deals'}, {name: 'leads'}],
                driver,
                foreignKeys: {deals: key('Clients', 'id'), leads: key('clients', 'other_id')},
            };
            const columnReads = async (sql: string, harnessOptions = options) => {
                // Each read is asked of the driver, not of an earlier statement's cache.
                clearAutocompleteCache();
                const harness = createHarness(harnessOptions);
                await harness.complete(sql);
                return harness.calls
                    .filter((c) => c.command === 'get_columns')
                    .map((c) => (c.schema ? `${c.schema}.${c.tableName}` : c.tableName));
            };

            it('reads a quoted name and a lowercase one as written', async () => {
                expect(
                    conditions(
                        await complete('SELECT * FROM deals d JOIN `Clients` c ON ', options),
                    ),
                ).toEqual(['c.id = d.client_id']);
                expect(
                    conditions(await complete('SELECT * FROM leads l JOIN clients c ON ', options)),
                ).toEqual(['c.other_id = l.client_id']);
            });

            it('offers the key of the table an unquoted capitalised name means', async () => {
                const suggestions = await complete(
                    'SELECT * FROM deals d JOIN Clients c ON ',
                    options,
                );
                expect(conditions(suggestions)).toEqual(['c.id = d.client_id']);
            });

            it('offers no key of the other table for it', async () => {
                // `Clients` has no column `other_id`: MySQL rejects the condition.
                const suggestions = await complete(
                    'SELECT * FROM leads l JOIN Clients c ON ',
                    options,
                );
                expect(conditions(suggestions)).toEqual([]);
            });

            it('reads the columns of the table the name means', async () => {
                expect(await columnReads('SELECT * FROM Clients c WHERE ')).toEqual(['Clients']);
            });

            it('reads them after its alias and after its name, too', async () => {
                expect(await columnReads('SELECT * FROM Clients c WHERE c.')).toEqual(['Clients']);
                expect(await columnReads('SELECT * FROM deals d WHERE Clients.')).toEqual([
                    'Clients',
                ]);
            });

            it('asks for a table outside the list by the name as written', async () => {
                expect(await columnReads('SELECT * FROM archive.Clients c WHERE ')).toEqual([
                    'archive.Clients',
                ]);
            });

            it('prefers the database spelled as written', async () => {
                const databases: HarnessOptions = {
                    ...options,
                    tables: [
                        {name: 'clients', schema: 'shop'},
                        {name: 'clients', schema: 'Shop'},
                    ],
                };
                expect(await columnReads('SELECT * FROM Shop.clients c WHERE ', databases)).toEqual(
                    ['Shop.clients'],
                );
            });

            // `Orders` and `orders` are one table where the server ignores case:
            // it takes one of the column list's five reads, not two.
            it('reads a table named in two cases once', async () => {
                expect(
                    (
                        await columnReads(
                            'SELECT * FROM Orders a JOIN orders b ON b.id = a.id ' +
                                'JOIN customers c ON c.id = a.id JOIN shipments s ON s.id = a.id ' +
                                'JOIN accounts x ON x.id = a.id JOIN employees e ON e.id = a.id ' +
                                'WHERE ',
                            {...options, tables: TABLES},
                        )
                    ).sort(),
                ).toEqual(['accounts', 'customers', 'employees', 'orders', 'shipments']);
            });

            // On macOS and Windows MySQL compares table names without case, and
            // completion cannot tell which server it talks to.
            it('still finds a table that is only written in another case', async () => {
                const one: HarnessOptions = {...options, tables: [{name: 'Clients'}]};
                expect(await columnReads('SELECT * FROM clients c WHERE ', one)).toEqual([
                    'Clients',
                ]);
                expect(
                    conditions(await complete('SELECT * FROM deals d JOIN clients c ON ', one)),
                ).toEqual(['c.id = d.client_id']);
            });
        });

        // A plugin may declare `sql_dialect: "mysql"` for older hosts and a
        // syntax of its own (the plugin guide's BigQuery example): it is not
        // MySQL, and keeps the reading every other dialect has.
        it('leaves a dialect that only falls back to MySQL as it was', async () => {
            const harness = createHarness({
                tables: [{name: 'clients'}, {name: 'Clients'}],
                driver: pluginCapabilities({
                    sql_dialect: 'mysql',
                    sql_syntax: {extends: 'generic'},
                }),
            });
            await harness.complete('SELECT * FROM Clients c WHERE ');
            expect(harness.columnCalls().sort()).toEqual(['Clients', 'clients']);
        });

        // Not from the review of #1906. In `FROM invoices i, orders o JOIN
        // customers c ON` PostgreSQL and MySQL join `o` to `c` first: a comma
        // binds looser than JOIN there, and the ON cannot name `i`. Both reject
        // `c.id = i.customer_id`. SQLite and GoogleSQL read the list left to
        // right and run it.
        describe('a table that a comma separates from the join', () => {
            const sql = 'SELECT * FROM invoices i, orders o JOIN customers c ON ';
            const postgres = pluginCapabilities({sql_dialect: 'postgres'});

            it.each([
                ['PostgreSQL', postgres],
                ['the `postgres` driver id', 'postgres' as Driver],
                ['MySQL', pluginCapabilities({sql_dialect: 'mysql', identifier_quote: '`'})],
                ['the `mysql` driver id', 'mysql' as Driver],
            ])('is not offered a condition on %s', async (_dialect, driver) => {
                expect(conditions(await complete(sql, {driver}))).toEqual(['c.id = o.customer_id']);
            });

            // Engines that were not run keep what they have, and so does a
            // connection whose dialect cannot be told.
            it.each([
                ['SQLite', 'sqlite' as Driver],
                ['SQL Server', pluginCapabilities({sql_dialect: 'mssql'})],
                ['Oracle', pluginCapabilities({sql_dialect: 'oracle'})],
                ['a generic dialect', pluginCapabilities({sql_dialect: 'generic'})],
                [
                    'a dialect that only falls back to MySQL',
                    pluginCapabilities({sql_dialect: 'mysql', sql_syntax: {extends: 'generic'}}),
                ],
                ['capabilities with no dialect', pluginCapabilities({})],
                ['the bare `postgresql` plugin id', 'postgresql' as Driver],
                ['no driver', null],
            ])('still is on %s', async (_dialect, driver) => {
                // Two conditions, each quoted as the dialect needs.
                const offered = conditions(await complete(sql, {driver}));
                expect(offered).toHaveLength(2);
                expect(offered[0]).toMatch(/\bi\b/);
                expect(offered[1]).toMatch(/\bo\b/);
            });

            it('keeps every table joined after the comma', async () => {
                const suggestions = await complete(
                    'SELECT * FROM invoices i, orders o ' +
                        'JOIN order_items x ON x.order_id = o.id JOIN customers c ON ',
                    {driver: postgres},
                );
                expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
            });

            it('reads a comma that follows a condition', async () => {
                const suggestions = await complete(
                    'SELECT * FROM orders o JOIN order_items x ON x.order_id = o.id, ' +
                        'invoices i JOIN customers c ON ',
                    {driver: postgres},
                );
                expect(conditions(suggestions)).toEqual(['c.id = i.customer_id']);
            });

            it('reads a comma with no space after it', async () => {
                const suggestions = await complete(
                    'SELECT * FROM invoices i,orders o JOIN customers c ON ',
                    {driver: postgres},
                );
                expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
            });

            // The FROM of `IS [NOT] DISTINCT FROM` does not start a FROM list:
            // the comma before it still separates `i` from the join.
            it.each(['IS DISTINCT FROM', 'IS NOT DISTINCT FROM'])(
                'reads the comma before a condition written with %s',
                async (operator) => {
                    const suggestions = await complete(
                        'SELECT * FROM invoices i, orders o ' +
                            `JOIN order_items x ON x.order_id ${operator} o.id JOIN customers c ON `,
                        {driver: postgres},
                    );
                    expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
                },
            );

            // Nor does the FROM of PostgreSQL's `ROWS FROM (...)`, a list item.
            it('reads the comma before a ROWS FROM item', async () => {
                const suggestions = await complete(
                    'SELECT * FROM invoices i, ROWS FROM (generate_series(1, 2)) AS r (n) ' +
                        'JOIN orders o ON o.id = r.n JOIN customers c ON ',
                    {driver: postgres},
                );
                expect(conditions(suggestions)).toEqual(['c.id = o.customer_id']);
            });

            it('leaves the commas of a select list and of parentheses alone', async () => {
                const withCommas =
                    'SELECT o.id, c.name FROM invoices i ' +
                    'JOIN orders o ON o.id IN (1, 2) JOIN customers c ON ';
                expect(conditions(await complete(withCommas, {driver: postgres}))).toEqual([
                    'c.id = i.customer_id',
                    'c.id = o.customer_id',
                ]);
            });
        });
    });
});
