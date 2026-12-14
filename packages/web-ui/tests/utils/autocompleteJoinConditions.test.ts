import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {clearAutocompleteCache, registerSqlAutocomplete} from '@/utils/autocomplete';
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
}

/** One provider registration on a recording client. */
const createHarness = (options: HarnessOptions = {}) => {
    const foreignKeys = options.foreignKeys ?? FOREIGN_KEYS;
    const calls: Call[] = [];
    const client = {
        call: async (command: string, request: {tableName?: string; schema?: string}) => {
            const tableName = request?.tableName ?? '';
            calls.push({command, tableName, schema: request?.schema});
            if (command === 'get_columns') return COLUMNS[tableName] ?? [];
            if (command === 'get_foreign_keys') {
                if (options.failForeignKeys) throw new Error('Method not found: get_foreign_keys');
                return (
                    foreignKeys[`${request?.schema ?? ''}.${tableName}`] ??
                    foreignKeys[tableName] ??
                    []
                );
            }
            return [];
        },
    } as unknown as TypedCommandCaller;

    const monaco = createMonaco();
    registerSqlAutocomplete(
        monaco as unknown as Parameters<typeof registerSqlAutocomplete>[0],
        'conn1',
        options.tables ?? TABLES,
        options.schema ?? null,
        options.driver === undefined ? 'sqlite' : options.driver,
        client,
    );
    const provider = (
        monaco.languages.registerCompletionItemProvider.mock.calls as unknown as Array<
            [
                string,
                {
                    provideCompletionItems: (
                        model: unknown,
                        position: {lineNumber: number; column: number},
                    ) => Promise<{suggestions: Suggestion[]}>;
                },
            ]
        >
    )[0][1];

    return {
        calls,
        foreignKeyCalls: () =>
            calls.filter((c) => c.command === 'get_foreign_keys').map((c) => c.tableName),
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
    });
});
