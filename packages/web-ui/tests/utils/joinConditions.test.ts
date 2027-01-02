import {describe, it, expect} from 'vitest';
import {
    buildJoinConditions,
    joinedQualifierAtEmptyOn,
    primaryKeyTargets,
    type JoinTable,
} from '@/utils/joinConditions';
import type {DriverCapabilities} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';

const fk = (
    name: string,
    column: string,
    refTable: string,
    refColumn: string,
    extra: Partial<ForeignKey> = {},
): ForeignKey => ({
    name,
    column_name: column,
    ref_table: refTable,
    ref_column: refColumn,
    ...extra,
});

const table = (name: string, qualifier: string, extra: Partial<JoinTable> = {}): JoinTable => ({
    name,
    qualifier,
    foreignKeys: [],
    primaryKey: ['id'],
    ...extra,
});

const conditions = (
    joined: JoinTable,
    earlier: JoinTable[],
    driver: unknown = 'sqlite',
    knownTables?: Parameters<typeof buildJoinConditions>[3],
) =>
    buildJoinConditions(
        joined,
        earlier,
        driver as Parameters<typeof buildJoinConditions>[2],
        knownTables,
    ).map((c) => c.condition);

describe('joinedQualifierAtEmptyOn', () => {
    it.each([
        ['SELECT * FROM orders o JOIN customers c ON ', 'c'],
        ['SELECT * FROM orders o JOIN customers AS c ON ', 'c'],
        ['SELECT * FROM orders JOIN customers ON ', 'customers'],
        ['SELECT * FROM orders o LEFT OUTER JOIN shop.customers ON ', 'customers'],
        ['SELECT * FROM orders o JOIN shop."Customer List" "C L" ON ', '"C L"'],
        ['select * from orders o join `customer list` on ', '`customer list`'],
        ['SELECT * FROM orders O STRAIGHT_JOIN customers C ON ', 'C'],
        ['SELECT *\nFROM orders o\nJOIN customers c\n  ON\n  ', 'c'],
    ])('reads the joined table of %j', (text, qualifier) => {
        expect(joinedQualifierAtEmptyOn(text)).toBe(qualifier);
    });

    it.each([
        ['a condition already started', 'SELECT * FROM orders o JOIN customers c ON c.id = '],
        ['AND in the condition', 'SELECT * FROM orders o JOIN customers c ON c.id = 1 AND '],
        [
            'a second ON behind a finished condition',
            'SELECT * FROM orders o JOIN customers c ON c.id = o.customer_id ON ',
        ],
        ['an INSERT ... SELECT', 'INSERT INTO orders (customer_id) SELECT id FROM customers ON '],
        ['an index definition', 'CREATE INDEX idx ON '],
        ['a table operand still being typed', 'SELECT * FROM orders o JOIN customers c'],
        ['a derived table', 'SELECT * FROM orders o JOIN (SELECT 1) d ON '],
        ['a lateral subquery', 'SELECT * FROM orders o JOIN LATERAL (SELECT 1) d ON '],
        ['ONLY before the table', 'SELECT * FROM orders o JOIN ONLY customers ON '],
        ['USING', 'SELECT * FROM orders o JOIN customers c USING ('],
    ])('reads nothing from %s', (_what, text) => {
        expect(joinedQualifierAtEmptyOn(text)).toBeNull();
    });
});

describe('buildJoinConditions', () => {
    const orderKey = [fk('fk_orders_customer', 'customer_id', 'customers', 'id')];

    it('puts the joined table on the left in both directions', () => {
        // The earlier table declares the key.
        expect(
            conditions(table('customers', 'c'), [table('orders', 'o', {foreignKeys: orderKey})]),
        ).toEqual(['c.id = o.customer_id']);
        // The joined table declares the key.
        expect(
            conditions(table('orders', 'o', {foreignKeys: orderKey}), [table('customers', 'c')]),
        ).toEqual(['o.customer_id = c.id']);
    });

    it('returns nothing when no key links the tables', () => {
        expect(conditions(table('customers', 'c'), [table('accounts', 'a')])).toEqual([]);
        expect(
            conditions(table('accounts', 'a'), [table('orders', 'o', {foreignKeys: orderKey})]),
        ).toEqual([]);
    });

    it('orders the columns of a composite key by seq_in_fk', () => {
        const shipments = table('shipments', 's', {
            foreignKeys: [
                fk('fk_item', 'line_no', 'order_items', 'line_no', {seq_in_fk: 2}),
                fk('fk_item', 'order_id', 'order_items', 'order_id', {seq_in_fk: 1}),
            ],
        });
        expect(conditions(shipments, [table('order_items', 'i')])).toEqual([
            's.order_id = i.order_id AND s.line_no = i.line_no',
        ]);
    });

    it('keeps row order for a composite key without seq_in_fk', () => {
        const shipments = table('shipments', 's', {
            foreignKeys: [
                fk('fk_item', 'line_no', 'order_items', 'line_no'),
                fk('fk_item', 'order_id', 'order_items', 'order_id'),
            ],
        });
        expect(conditions(shipments, [table('order_items', 'i')])).toEqual([
            's.line_no = i.line_no AND s.order_id = i.order_id',
        ]);
    });

    it('gives each key its own condition, in the order the driver returns them', () => {
        const transfers = table('transfers', 't', {
            foreignKeys: [
                fk('fk_to', 'to_account', 'accounts', 'id'),
                fk('fk_from', 'from_account', 'accounts', 'id'),
            ],
        });
        expect(conditions(transfers, [table('accounts', 'a')])).toEqual([
            't.to_account = a.id',
            't.from_account = a.id',
        ]);
    });

    it('keeps rows without a key name apart', () => {
        // A plugin may leave `name` empty: nothing then says two rows are one key.
        const transfers = table('transfers', 't', {
            foreignKeys: [
                fk('', 'from_account', 'accounts', 'id'),
                fk('', 'to_account', 'accounts', 'id'),
            ],
        });
        expect(conditions(transfers, [table('accounts', 'a')])).toEqual([
            't.from_account = a.id',
            't.to_account = a.id',
        ]);
    });

    it('keeps rows apart that share a name but reference different tables', () => {
        const orders = table('orders', 'o', {
            foreignKeys: [
                fk('fk', 'customer_id', 'customers', 'id'),
                fk('fk', 'store_id', 'stores', 'id'),
            ],
        });
        expect(conditions(orders, [table('customers', 'c'), table('stores', 's')])).toEqual([
            'o.customer_id = c.id',
            'o.store_id = s.id',
        ]);
    });

    it('goes through the earlier tables in query order', () => {
        const items = table('order_items', 'i', {
            foreignKeys: [
                fk('fk_product', 'product_id', 'products', 'id'),
                fk('fk_order', 'order_id', 'orders', 'id'),
            ],
        });
        expect(
            conditions(items, [
                table('customers', 'c'),
                table('orders', 'o'),
                table('products', 'p'),
            ]),
        ).toEqual(['i.order_id = o.id', 'i.product_id = p.id']);
    });

    it('offers both directions when a table is joined to itself', () => {
        const managerKey = [fk('fk_manager', 'manager_id', 'employees', 'id')];
        expect(
            conditions(table('employees', 'm', {foreignKeys: managerKey}), [
                table('employees', 'e', {foreignKeys: managerKey}),
            ]),
        ).toEqual(['m.manager_id = e.id', 'm.id = e.manager_id']);
    });

    it('emits an identical condition once', () => {
        const orders = table('orders', 'o', {
            foreignKeys: [
                fk('fk_a', 'customer_id', 'customers', 'id'),
                fk('fk_b', 'customer_id', 'customers', 'id'),
            ],
        });
        expect(conditions(table('customers', 'c'), [orders, orders])).toEqual([
            'c.id = o.customer_id',
        ]);
    });

    describe('a referenced table spelled in another case', () => {
        const orders = (refTable: string) =>
            table('orders', 'o', {
                foreignKeys: [fk('fk', 'customer_id', refTable, 'id')],
            });

        it('matches when no table is spelled as the key says', () => {
            expect(conditions(table('customers', 'c'), [orders('Customers')])).toEqual([
                'c.id = o.customer_id',
            ]);
            // SQLite reports the name as the key's declaration spells it.
            expect(
                conditions(table('Customers', 'c'), [orders('CUSTOMERS')], 'sqlite', [
                    {name: 'Customers'},
                    {name: 'orders'},
                ]),
            ).toEqual(['c.id = o.customer_id']);
        });

        // PostgreSQL holds `customers` and `"Customers"` as two tables.
        const both = [{name: 'customers'}, {name: 'Customers'}, {name: 'orders'}];

        it('is another table when one is spelled as the key says', () => {
            expect(
                conditions(table('Customers', 'c'), [orders('Customers')], 'sqlite', both),
            ).toEqual(['c.id = o.customer_id']);
            expect(
                conditions(table('customers', 'c'), [orders('Customers')], 'sqlite', both),
            ).toEqual([]);
        });

        it('is another table for a key the joined table declares, too', () => {
            expect(
                conditions(orders('customers'), [table('customers', 'c')], 'sqlite', both),
            ).toEqual(['o.customer_id = c.id']);
            expect(
                conditions(orders('customers'), [table('Customers', 'c')], 'sqlite', both),
            ).toEqual([]);
        });

        it('still matches when the table spelled as the key says is in another schema', () => {
            const key = table('orders', 'o', {
                foreignKeys: [fk('fk', 'customer_id', 'Customers', 'id', {ref_schema: 'crm'})],
            });
            expect(
                conditions(table('customers', 'c', {schema: 'crm'}), [key], 'sqlite', [
                    {name: 'Customers', schema: 'archive'},
                    {name: 'customers', schema: 'crm'},
                ]),
            ).toEqual(['c.id = o.customer_id']);
        });
    });

    it('ignores rows that are not foreign keys', () => {
        const rows = [
            {name: 'id', data_type: 'INTEGER'},
            {name: 'fk', column_name: 'customer_id', ref_table: '', ref_column: 'id'},
            {name: 'fk', column_name: '', ref_table: 'customers', ref_column: 'id'},
        ] as unknown as ForeignKey[];
        expect(
            conditions(table('customers', 'c'), [table('orders', 'o', {foreignKeys: rows})]),
        ).toEqual([]);
    });

    describe('qualifiers and quoting', () => {
        it('copies the qualifiers as given and quotes only the columns that need it', () => {
            const notes = table('order notes', '"order notes"', {
                foreignKeys: [fk('fk', 'order id', 'orders', 'id')],
            });
            expect(conditions(notes, [table('orders', 'O')])).toEqual([
                '"order notes"."order id" = O.id',
            ]);
        });

        it('quotes with the identifier quote of the driver', () => {
            const notes = table('notes', 'n', {
                foreignKeys: [fk('fk', 'order id', 'orders', 'Id')],
            });
            const orders = [table('orders', 'o')];
            const capabilities = (overrides: Partial<DriverCapabilities>) =>
                ({identifier_quote: '"', ...overrides}) as DriverCapabilities;

            expect(conditions(notes, orders, 'mysql')).toEqual(['n.`order id` = o.Id']);
            expect(
                conditions(
                    notes,
                    orders,
                    capabilities({identifier_quote: '[', sql_dialect: 'mssql'}),
                ),
            ).toEqual(['n.[order id] = o.Id']);
            // PostgreSQL folds unquoted names to lower case, so `Id` needs quotes there.
            expect(conditions(notes, orders, capabilities({sql_dialect: 'postgres'}))).toEqual([
                'n."order id" = o."Id"',
            ]);
        });
    });

    describe('a key without a referenced column', () => {
        const reviewKey = [fk('fk_0_customers', 'customer_id', 'customers', '')];

        it('uses the single primary-key column of the referenced table', () => {
            expect(
                conditions(table('reviews', 'r', {foreignKeys: reviewKey}), [
                    table('customers', 'c', {primaryKey: ['customer_no']}),
                ]),
            ).toEqual(['r.customer_id = c.customer_no']);
        });

        it('yields nothing when the primary key is unknown or composite', () => {
            const reviews = table('reviews', 'r', {foreignKeys: reviewKey});
            expect(conditions(reviews, [table('customers', 'c', {primaryKey: []})])).toEqual([]);
            expect(
                conditions(reviews, [table('customers', 'c', {primaryKey: ['a', 'b']})]),
            ).toEqual([]);
        });

        it('yields nothing for a composite key', () => {
            const returns = table('returns', 'r', {
                foreignKeys: [
                    fk('fk', 'order_id', 'order_items', ''),
                    fk('fk', 'line_no', 'order_items', ''),
                ],
            });
            expect(
                conditions(returns, [
                    table('order_items', 'i', {primaryKey: ['order_id', 'line_no']}),
                ]),
            ).toEqual([]);
        });
    });

    // PostgreSQL holds `regions` and `"Regions"`, and `sales` and `"Sales"`,
    // as different things: a key points at the table and schema it spells,
    // whether or not the connection lists that table.
    describe('on PostgreSQL', () => {
        const postgres = {identifier_quote: '"', sql_dialect: 'postgres'} as DriverCapabilities;
        const visits = (refTable: string, refSchema: string) =>
            table('visits', 'v', {
                schema: 'public',
                foreignKeys: [fk('fk', 'region_id', refTable, 'id', {ref_schema: refSchema})],
            });
        const regions = (name: string, schema: string) => table(name, 'r', {schema});

        it('matches a key only under the schema it spells', () => {
            expect(
                conditions(regions('regions', 'Sales'), [visits('regions', 'Sales')], postgres),
            ).toEqual(['r.id = v.region_id']);
            expect(
                conditions(regions('regions', 'sales'), [visits('regions', 'Sales')], postgres),
            ).toEqual([]);
        });

        it('matches a key only under the table name it spells', () => {
            expect(
                conditions(regions('Regions', 'Sales'), [visits('Regions', 'Sales')], postgres),
            ).toEqual(['r.id = v.region_id']);
            // No table is listed as `Regions`: on other dialects that makes the
            // match ignore case.
            expect(
                conditions(regions('regions', 'Sales'), [visits('Regions', 'Sales')], postgres),
            ).toEqual([]);
            expect(
                conditions(regions('regions', 'Sales'), [visits('Regions', 'Sales')], 'sqlite'),
            ).toEqual(['r.id = v.region_id']);
        });

        it('needs no primary key of a table the key does not spell', () => {
            const reviews = table('reviews', 'r', {
                foreignKeys: [fk('fk', 'customer_id', 'Customers', '')],
            });
            const needed = (name: string) =>
                primaryKeyTargets(reviews, [table(name, 'c')], [], postgres).map((t) => t.name);
            expect(needed('Customers')).toEqual(['Customers']);
            expect(needed('customers')).toEqual([]);
        });

        // A plugin can declare `postgres` for older hosts and a syntax of its own.
        it('is not assumed of a dialect that only falls back to it', () => {
            const other = {
                ...postgres,
                sql_syntax: {extends: 'generic'},
            } as DriverCapabilities;
            expect(
                conditions(regions('regions', 'sales'), [visits('regions', 'Sales')], other),
            ).toEqual(['r.id = v.region_id']);
        });
    });

    describe('the tables whose primary key is needed', () => {
        const names = (joined: JoinTable, earlier: JoinTable[]) =>
            primaryKeyTargets(joined, earlier).map((t) => t.name);

        it('is the table a single-column key references without a column', () => {
            const customers = table('customers', 'c');
            const reviews = table('reviews', 'r', {
                foreignKeys: [fk('fk_reviews', 'customer_id', 'customers', '')],
            });
            // Whichever of the two is being joined.
            expect(names(reviews, [customers])).toEqual(['customers']);
            expect(names(customers, [reviews])).toEqual(['customers']);
        });

        it('is none when the keys name their columns', () => {
            const customers = table('customers', 'c');
            const orders = table('orders', 'o', {
                foreignKeys: [fk('fk_orders', 'customer_id', 'customers', 'id')],
            });
            expect(names(orders, [customers])).toEqual([]);
        });

        it('is none for a composite key without columns, which gives no condition', () => {
            const items = table('order_items', 'i', {primaryKey: ['order_id', 'line_no']});
            const returns = table('returns', 'r', {
                foreignKeys: [
                    fk('fk_returns', 'order_id', 'order_items', '', {seq_in_fk: 1}),
                    fk('fk_returns', 'line_no', 'order_items', '', {seq_in_fk: 2}),
                ],
            });
            expect(names(returns, [items])).toEqual([]);
        });

        it('leaves out a table the key does not point at', () => {
            const customers = table('customers', 'c');
            const orders = table('orders', 'o');
            const reviews = table('reviews', 'r', {
                foreignKeys: [fk('fk_reviews', 'customer_id', 'customers', '')],
            });
            expect(names(reviews, [orders, customers])).toEqual(['customers']);
        });

        it('leaves out a table whose name only matches the key by case', () => {
            // PostgreSQL holds `customers` and `"Customers"` as two tables.
            const both = [{name: 'customers'}, {name: 'Customers'}, {name: 'reviews'}];
            const reviews = table('reviews', 'r', {
                foreignKeys: [fk('fk_reviews', 'customer_id', 'Customers', '')],
            });
            const targets = (joined: JoinTable) =>
                primaryKeyTargets(reviews, [joined], both).map((t) => t.name);
            expect(targets(table('Customers', 'c'))).toEqual(['Customers']);
            expect(targets(table('customers', 'c'))).toEqual([]);
        });
    });

    describe('the schema of the referenced table', () => {
        const invoices = (refSchema?: string) =>
            table('invoices', 'i', {
                schema: 'billing',
                foreignKeys: [
                    fk(
                        'fk',
                        'customer_id',
                        'customers',
                        'id',
                        refSchema ? {ref_schema: refSchema} : {},
                    ),
                ],
            });

        it('must be the schema the key names', () => {
            expect(
                conditions(table('customers', 'c', {schema: 'public'}), [invoices('public')]),
            ).toEqual(['c.id = i.customer_id']);
            expect(
                conditions(table('customers', 'c', {schema: 'PUBLIC'}), [invoices('public')]),
            ).toEqual(['c.id = i.customer_id']);
            expect(
                conditions(table('customers', 'c', {schema: 'archive'}), [invoices('public')]),
            ).toEqual([]);
        });

        it('is not checked when the table in the query has no known schema', () => {
            expect(conditions(table('customers', 'c'), [invoices('public')])).toEqual([
                'c.id = i.customer_id',
            ]);
        });

        it('is not checked when the driver reports none: the table is matched by name', () => {
            expect(conditions(table('customers', 'c', {schema: 'archive'}), [invoices()])).toEqual([
                'c.id = i.customer_id',
            ]);
        });
    });

    it('describes the key behind each condition', () => {
        const shipments = table('shipments', 's', {
            foreignKeys: [
                fk('fk_item', 'order_id', 'order_items', 'order_id', {seq_in_fk: 1}),
                fk('fk_item', 'line_no', 'order_items', 'line_no', {seq_in_fk: 2}),
            ],
        });
        expect(buildJoinConditions(shipments, [table('order_items', 'i')], 'sqlite')).toEqual([
            {
                condition: 's.order_id = i.order_id AND s.line_no = i.line_no',
                detail: 'shipments (order_id, line_no) → order_items (order_id, line_no)',
            },
        ]);
    });
});
