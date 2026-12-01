import {describe, it, expect} from 'vitest';
import type {Node, Edge} from '@xyflow/react';
import {
    describeMarkdownScope,
    escapeMarkdownInline,
    generateDbml,
    generateHtmlSchema,
    generateMarkdownSchema,
    generateMermaidErDiagram,
    sanitizeMermaidId,
} from '@/utils/schemaExport';
import type {TableColumn, TableSchema} from '@/types/editor';
import type {SchemaNotesState} from '@/types/schemaNotes';

const node = (
    id: string,
    columns: Array<{
        name: string;
        type?: string;
        isPk?: boolean;
        isFk?: boolean;
    }>,
): Node =>
    ({
        id,
        type: 'schemaTable',
        position: {x: 0, y: 0},
        data: {label: id, columns},
    }) as Node;

const edge = (source: string, target: string, sourceHandle: string, targetHandle: string): Edge =>
    ({
        id: `e-${source}-${sourceHandle}-${target}-${targetHandle}`,
        source,
        target,
        sourceHandle,
        targetHandle,
    }) as Edge;

describe('sanitizeMermaidId', () => {
    it('replaces characters Mermaid cannot parse in identifiers', () => {
        expect(sanitizeMermaidId('order details')).toBe('order_details');
        expect(sanitizeMermaidId('public.users')).toBe('public_users');
    });

    it('prefixes identifiers starting with a digit', () => {
        expect(sanitizeMermaidId('2fa_tokens')).toBe('t_2fa_tokens');
    });
});

describe('generateMermaidErDiagram', () => {
    it('emits a table block with typed columns and key markers', () => {
        const result = generateMermaidErDiagram(
            [
                node('users', [
                    {name: 'id', type: 'int', isPk: true},
                    {name: 'email', type: 'varchar'},
                ]),
            ],
            [],
        );

        expect(result).toBe(
            [
                'erDiagram',
                '    users {',
                '        int id PK',
                '        varchar email',
                '    }',
                '',
            ].join('\n'),
        );
    });

    it('marks a column that is both primary and foreign key', () => {
        const result = generateMermaidErDiagram(
            [node('profiles', [{name: 'user_id', type: 'int', isPk: true, isFk: true}])],
            [],
        );

        expect(result).toContain('int user_id PK,FK');
    });

    it('points the relationship from the referenced table to the child table', () => {
        const result = generateMermaidErDiagram(
            [
                node('users', [{name: 'id', type: 'int', isPk: true}]),
                node('orders', [{name: 'user_id', type: 'int', isFk: true}]),
            ],
            [edge('orders', 'users', 'user_id', 'id')],
        );

        expect(result).toContain('    users ||--o{ orders : "user_id"');
    });

    it('does not repeat a relationship when the same edge appears twice', () => {
        const result = generateMermaidErDiagram(
            [node('users', []), node('orders', [])],
            [edge('orders', 'users', 'user_id', 'id'), edge('orders', 'users', 'user_id', 'id')],
        );

        const occurrences = result.split('\n').filter((line) => line.includes('||--o{')).length;
        expect(occurrences).toBe(1);
    });

    it('falls back to a placeholder type when the column type is missing', () => {
        const result = generateMermaidErDiagram([node('logs', [{name: 'payload'}])], []);

        expect(result).toContain('unknown payload');
    });

    it('emits an empty block for a table without columns', () => {
        const result = generateMermaidErDiagram([node('empty_table', [])], []);

        expect(result).toBe(['erDiagram', '    empty_table {', '    }', ''].join('\n'));
    });
});

describe('generateDbml', () => {
    it('marks a single primary key inline', () => {
        const result = generateDbml(
            [
                node('users', [
                    {name: 'id', type: 'int', isPk: true},
                    {name: 'email', type: 'varchar'},
                ]),
            ],
            [],
        );

        expect(result).toContain('Table users {');
        expect(result).toContain('  id int [pk]');
        expect(result).toContain('  email varchar');
    });

    it('uses an Indexes block for a composite primary key', () => {
        const result = generateDbml(
            [
                node('lignes_commande', [
                    {name: 'commande_id', type: 'int', isPk: true},
                    {name: 'produit_id', type: 'int', isPk: true},
                    {name: 'quantite', type: 'int'},
                ]),
            ],
            [],
        );

        // Inline [pk] cannot express a composite key, so it must not appear.
        expect(result).not.toContain('[pk]\n  produit_id');
        expect(result).toContain('  Indexes {');
        expect(result).toContain('    (commande_id, produit_id) [pk]');
    });

    it('keeps both endpoints of a foreign key', () => {
        const result = generateDbml(
            [node('orders', []), node('users', [])],
            [edge('orders', 'users', 'user_id', 'id')],
        );

        expect(result).toContain('Ref: orders.user_id > users.id');
    });

    it('emits one ref per distinct foreign key', () => {
        const result = generateDbml(
            [node('lignes', []), node('commandes', []), node('produits', [])],
            [
                edge('lignes', 'commandes', 'commande_id', 'id'),
                edge('lignes', 'produits', 'produit_id', 'id'),
                edge('lignes', 'commandes', 'commande_id', 'id'),
            ],
        );

        const refs = result.split('\n').filter((l) => l.startsWith('Ref:'));
        expect(refs).toEqual([
            'Ref: lignes.commande_id > commandes.id',
            'Ref: lignes.produit_id > produits.id',
        ]);
    });

    it('quotes identifiers that are not plain words', () => {
        const result = generateDbml(
            [node('order details', [{name: 'unit price', type: 'decimal'}])],
            [],
        );

        expect(result).toContain('Table "order details" {');
        expect(result).toContain('  "unit price" decimal');
    });

    it('falls back to a placeholder type when the column type is missing', () => {
        const result = generateDbml([node('logs', [{name: 'payload'}])], []);

        expect(result).toContain('  payload unknown');
    });
});

describe('escapeMarkdownInline', () => {
    it('escapes table delimiters and backticks', () => {
        expect(escapeMarkdownInline('a|b')).toBe('a\\|b');
        expect(escapeMarkdownInline('`code`')).toBe('\\`code\\`');
    });

    it('encodes HTML-sensitive characters', () => {
        expect(escapeMarkdownInline('<img src=x onerror=alert(1)>')).toBe(
            '&lt;img src=x onerror=alert(1)&gt;',
        );
        expect(escapeMarkdownInline('a & b')).toBe('a &amp; b');
    });

    it('turns every kind of line break into a space', () => {
        expect(escapeMarkdownInline('a\nb\r\nc\rd')).toBe('a b c d');
    });

    it('escapes inline syntax characters', () => {
        expect(escapeMarkdownInline('*x* [y] ~z~ #w \\')).toBe('\\*x\\* \\[y\\] \\~z\\~ \\#w \\\\');
    });

    it('keeps underscores inside a word but escapes ones that could start emphasis', () => {
        expect(escapeMarkdownInline('user_id')).toBe('user_id');
        expect(escapeMarkdownInline('_private_')).toBe('\\_private\\_');
    });
});

describe('describeMarkdownScope', () => {
    it('keeps schema and database names as they are', () => {
        expect(describeMarkdownScope('public')).toBe('public');
        expect(describeMarkdownScope('app_db.public')).toBe('app_db.public');
        expect(describeMarkdownScope('  sales  ')).toBe('sales');
    });

    it('reduces an absolute file path to its file name', () => {
        expect(describeMarkdownScope('D:\\data\\projects\\app.db')).toBe('app.db');
        expect(describeMarkdownScope('C:/Users/me/app.sqlite')).toBe('app.sqlite');
        expect(describeMarkdownScope('/home/me/data/app.db')).toBe('app.db');
        expect(describeMarkdownScope('\\\\server\\share\\app.db')).toBe('app.db');
    });

    it('returns undefined when there is no usable scope', () => {
        expect(describeMarkdownScope(undefined)).toBeUndefined();
        expect(describeMarkdownScope('   ')).toBeUndefined();
        expect(describeMarkdownScope('/')).toBeUndefined();
    });
});

describe('generateMarkdownSchema', () => {
    it('does not leak the local directory of a file-based database', () => {
        const result = generateMarkdownSchema([node('users', [])], [], {
            scope: 'D:\\work\\secret-client\\app.db',
        });

        expect(result).toContain('Scope: app.db\n');
        expect(result).not.toContain('secret-client');
    });

    it('writes a header, a column table per table and the relationships', () => {
        const result = generateMarkdownSchema(
            [
                node('users', [
                    {name: 'id', type: 'int', isPk: true},
                    {name: 'email', type: 'varchar(255)'},
                ]),
                node('orders', [
                    {name: 'id', type: 'int', isPk: true},
                    {name: 'user_id', type: 'int', isFk: true},
                ]),
            ],
            [edge('orders', 'users', 'user_id', 'id')],
            {scope: 'public'},
        );

        expect(result).toBe(
            [
                '# Schema reference',
                '',
                'Scope: public',
                '',
                'Covers the 2 tables loaded in the ER diagram. It lists only the names, types, keys and relationships the diagram knows about; it is not complete database documentation.',
                '',
                '## Tables',
                '',
                '### orders',
                '',
                '| Column | Type | Key |',
                '| --- | --- | --- |',
                '| id | int | PK |',
                '| user_id | int | FK |',
                '',
                '### users',
                '',
                '| Column | Type | Key |',
                '| --- | --- | --- |',
                '| id | int | PK |',
                '| email | varchar(255) |  |',
                '',
                '## Relationships',
                '',
                '| From table | From column | To table | To column |',
                '| --- | --- | --- | --- |',
                '| orders | user_id | users | id |',
                '',
            ].join('\n'),
        );
    });

    it('omits the scope line when no scope is known', () => {
        const result = generateMarkdownSchema([node('users', [])], []);

        expect(result).not.toContain('Scope:');
        expect(result).toContain('Covers the 1 table loaded in the ER diagram.');
    });

    it('handles an empty diagram', () => {
        const result = generateMarkdownSchema([], []);

        expect(result).toContain('Covers the 0 tables loaded in the ER diagram.');
        expect(result).toContain('_No tables are loaded in the diagram._');
        expect(result).toContain('_No relationships between the loaded tables._');
    });

    it('marks missing metadata as unknown instead of guessing', () => {
        const result = generateMarkdownSchema(
            [
                node('logs', [{name: 'payload'}, {name: 'level', type: '  '}]),
                node('empty_table', []),
            ],
            [{id: 'e1', source: 'logs', target: 'empty_table'} as Edge],
        );

        expect(result).toContain('| payload | _unknown_ |  |');
        expect(result).toContain('| level | _unknown_ |  |');
        expect(result).toContain('### empty_table\n\n_No columns are loaded for this table._');
        expect(result).toContain('| logs | _unknown_ | empty_table | _unknown_ |');
    });

    it('marks a column that is both primary and foreign key', () => {
        const result = generateMarkdownSchema(
            [node('profiles', [{name: 'user_id', type: 'int', isPk: true, isFk: true}])],
            [],
        );

        expect(result).toContain('| user_id | int | PK, FK |');
    });

    it('escapes hostile names in headings, cells and relationships', () => {
        const result = generateMarkdownSchema(
            [node('a|b', [{name: 'line\nbreak', type: '<script>`x`</script>'}]), node('c', [])],
            [edge('a|b', 'c', 'line\nbreak', 'id')],
        );

        expect(result).toContain('### a\\|b');
        expect(result).toContain('| line break | &lt;script&gt;\\`x\\`&lt;/script&gt; |  |');
        expect(result).toContain('| a\\|b | line break | c | id |');
        expect(result).not.toContain('<script>');
    });

    it('keeps every column pair of a composite foreign key in column order', () => {
        const result = generateMarkdownSchema(
            [
                node('order_lines', [
                    {name: 'line_no', type: 'int', isPk: true},
                    {name: 'order_id', type: 'int', isFk: true},
                    {name: 'order_region', type: 'text', isFk: true},
                ]),
                node('orders', [
                    {name: 'id', type: 'int', isPk: true},
                    {name: 'region', type: 'text', isPk: true},
                ]),
            ],
            [
                // Edges arrive in arbitrary order and may repeat.
                edge('order_lines', 'orders', 'order_region', 'region'),
                edge('order_lines', 'orders', 'order_id', 'id'),
                edge('order_lines', 'orders', 'order_region', 'region'),
            ],
        );

        const rows = result.split('\n').filter((line) => line.startsWith('| order_lines |'));
        expect(rows).toEqual([
            '| order_lines | order_id | orders | id |',
            '| order_lines | order_region | orders | region |',
        ]);
    });

    it('orders tables by identity regardless of input order and keeps column order', () => {
        const columns = [
            {name: 'zeta', type: 'int'},
            {name: 'alpha', type: 'int'},
        ];
        const nodes = [
            node('sales.orders', columns),
            node('Accounts', []),
            node('hr.orders', []),
            node('accounts', []),
        ];

        const forward = generateMarkdownSchema(nodes, []);
        const reversed = generateMarkdownSchema([...nodes].reverse(), []);

        expect(forward).toBe(reversed);
        const headings = forward.split('\n').filter((line) => line.startsWith('### '));
        expect(headings).toEqual([
            '### Accounts',
            '### accounts',
            '### hr.orders',
            '### sales.orders',
        ]);
        expect(forward.indexOf('| zeta |')).toBeLessThan(forward.indexOf('| alpha |'));
    });

    it('keeps tables that share a display label apart by their identity', () => {
        const withLabel = (id: string, label: string): Node =>
            ({...node(id, []), data: {label, columns: []}}) as Node;

        const result = generateMarkdownSchema(
            [withLabel('sales.orders', 'orders'), withLabel('hr.orders', 'orders')],
            [],
        );

        expect(result).toContain('### hr.orders');
        expect(result).toContain('### sales.orders');
        expect(result).toContain('Covers the 2 tables');
    });

    it('orders relationships deterministically', () => {
        const nodes = [node('a', []), node('b', []), node('c', [])];
        const edges = [edge('c', 'a', 'a_id', 'id'), edge('a', 'b', 'b_id', 'id')];

        const forward = generateMarkdownSchema(nodes, edges);
        const reversed = generateMarkdownSchema(nodes, [...edges].reverse());

        expect(forward).toBe(reversed);
        expect(forward.indexOf('| a | b_id | b | id |')).toBeLessThan(
            forward.indexOf('| c | a_id | a | id |'),
        );
    });
});

describe('generateHtmlSchema', () => {
    const col = (
        name: string,
        data_type: string,
        extra: Partial<TableColumn> = {},
    ): TableColumn => ({
        name,
        data_type,
        is_pk: false,
        is_nullable: true,
        is_auto_increment: false,
        ...extra,
    });

    const HOSTILE = '<script>alert(1)</script>';
    const ATTRIBUTE = '"><img src=x onerror=alert(1)>';

    const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

    const sample: TableSchema[] = [
        {
            name: 'users',
            columns: [
                col('id', 'int', {is_pk: true, is_nullable: false}),
                col('email', 'varchar', {full_type: 'varchar(255)', comment: 'Login address'}),
                col('status', 'varchar', {default_value: "'active'", is_nullable: false}),
            ],
            foreign_keys: [],
        },
        {
            name: 'orders',
            columns: [col('id', 'int', {is_pk: true, is_nullable: false}), col('user_id', 'int')],
            foreign_keys: [
                {
                    name: 'fk_orders_user',
                    column_name: 'user_id',
                    ref_table: 'users',
                    ref_column: 'id',
                    on_delete: 'CASCADE',
                },
            ],
        },
    ];

    it('builds a self-contained document with a table of contents in a stable order', () => {
        const html = generateHtmlSchema(sample, {scope: 'shop.public'});
        const doc = parse(html);

        expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
        expect(doc.title).toBe('Data dictionary: shop.public');
        const toc = [...doc.querySelectorAll('nav.toc a')].map((a) => [
            a.textContent,
            a.getAttribute('href'),
        ]);
        expect(toc).toEqual([
            ['orders', '#table-1'],
            ['users', '#table-2'],
        ]);
        expect(doc.getElementById('table-2-title')?.textContent).toBe('users');
        // Nothing is loaded from elsewhere and nothing can run.
        expect(doc.querySelectorAll('script, link, img, iframe, object, embed')).toHaveLength(0);
        expect(html).not.toMatch(/https?:\/\//);
        expect(
            doc
                .querySelector('meta[http-equiv="Content-Security-Policy"]')
                ?.getAttribute('content'),
        ).toBe("default-src 'none'; style-src 'unsafe-inline'");
    });

    it('lists type, nullability, default, keys and comment for every column', () => {
        const doc = parse(generateHtmlSchema(sample));
        const rows = [...doc.querySelectorAll('#table-2 table tbody tr')].map((row) =>
            [...row.children].map((cell) => cell.textContent),
        );
        expect(rows).toEqual([
            ['id', 'int', 'No', '', 'PK', '', ''],
            ['email', 'varchar(255)', 'Yes', '', '', 'Login address', ''],
            ['status', 'varchar', 'No', "'active'", '', '', ''],
        ]);
        const fk = [...doc.querySelectorAll('#table-1 tbody tr')].map((row) =>
            [...row.children].map((cell) => cell.textContent),
        );
        expect(fk).toContainEqual(['user_id', 'int', 'Yes', '', 'FK', '', '']);
        expect(fk).toContainEqual(['fk_orders_user', 'user_id', 'users (id)', 'CASCADE', '']);
    });

    it('groups a composite foreign key into one row in key order', () => {
        const doc = parse(
            generateHtmlSchema([
                {
                    name: 'line',
                    columns: [col('a', 'int'), col('b', 'int')],
                    foreign_keys: [
                        {
                            name: 'fk_ab',
                            column_name: 'b',
                            ref_table: 'head',
                            ref_column: 'y',
                            seq_in_fk: 2,
                            ref_schema: 'sales',
                        },
                        {
                            name: 'fk_ab',
                            column_name: 'a',
                            ref_table: 'head',
                            ref_column: 'x',
                            seq_in_fk: 1,
                            ref_schema: 'sales',
                        },
                    ],
                },
            ]),
        );
        const sections = doc.querySelectorAll('#table-1 table');
        const fkRows = sections[1].querySelectorAll('tbody tr');
        expect(fkRows).toHaveLength(1);
        expect([...fkRows[0].children].map((cell) => cell.textContent)).toEqual([
            'fk_ab',
            'a, b',
            'sales.head (x, y)',
            '',
            '',
        ]);
    });

    it('adds table comments, the project note and table and column notes', () => {
        const notes: SchemaNotesState = {
            projectNote: 'Shop database',
            includeInAiContext: false,
            notes: [
                {
                    schema: 'public',
                    table: 'users',
                    domain: 'Accounts',
                    note: 'One row per customer.\nNever deleted.',
                },
                {schema: 'public', table: 'users', column: 'status', note: 'active | banned'},
                {schema: 'other', table: 'users', note: 'Belongs to another schema'},
            ],
        };
        const doc = parse(
            generateHtmlSchema(sample, {
                schema: 'public',
                notes,
                tableComments: new Map([['users', 'Registered customers']]),
            }),
        );
        expect(doc.body.textContent).toContain('Shop database');
        const users = doc.getElementById('table-2')!;
        expect(users.textContent).toContain('Registered customers');
        expect(users.textContent).toContain('Domain: Accounts');
        expect(users.querySelector('.note')?.textContent).toBe(
            'One row per customer.\nNever deleted.',
        );
        expect(users.textContent).not.toContain('Belongs to another schema');
        const statusRow = [...users.querySelectorAll('tbody tr')].find(
            (row) => row.firstElementChild?.textContent === 'status',
        );
        expect(statusRow?.lastElementChild?.textContent).toBe('active | banned');
    });

    it('prefers the note stored for the exported schema over an unqualified one', () => {
        const tables: TableSchema[] = [
            {name: 'users', columns: [col('id', 'int')], foreign_keys: []},
        ];
        const notes: SchemaNotesState = {
            projectNote: '',
            includeInAiContext: false,
            notes: [
                {table: 'users', note: 'Unqualified note'},
                {table: 'users', column: 'id', note: 'Unqualified column note'},
                {schema: 'public', table: 'users', note: 'Public note'},
                {schema: 'public', table: 'users', column: 'id', note: 'Public column note'},
            ],
        };
        const scoped = parse(generateHtmlSchema(tables, {schema: 'public', notes})).body
            .textContent;
        expect(scoped).toContain('Public note');
        expect(scoped).toContain('Public column note');
        expect(scoped).not.toContain('Unqualified');
        // Without an exact match the unqualified note still applies.
        const other = parse(generateHtmlSchema(tables, {schema: 'sales', notes})).body.textContent;
        expect(other).toContain('Unqualified note');
        expect(other).toContain('Unqualified column note');
        expect(other).not.toContain('Public');
    });

    it('escapes hostile names, types, defaults, comments and notes', () => {
        const hostileColumn = col(HOSTILE, ATTRIBUTE, {
            default_value: '</code></td><script>x()</script>',
            comment: '<img src=x onerror=alert(1)>',
        });
        const tables: TableSchema[] = [
            {
                name: HOSTILE,
                columns: [hostileColumn],
                foreign_keys: [
                    {
                        name: ATTRIBUTE,
                        column_name: HOSTILE,
                        ref_table: '</table><script>',
                        ref_column: "' onmouseover='x",
                        on_delete: '<b>CASCADE</b>',
                    },
                ],
            },
        ];
        const notes: SchemaNotesState = {
            projectNote: '<style>body{display:none}</style>',
            includeInAiContext: false,
            notes: [
                {
                    table: HOSTILE,
                    domain: '<i>d</i>',
                    note: '[x](javascript:alert(1)) <svg onload=alert(1)>',
                },
                {table: HOSTILE, column: HOSTILE, note: '<iframe src="https://evil.test">'},
            ],
        };
        const html = generateHtmlSchema(tables, {
            scope: '<script>scope()</script>',
            notes,
            tableComments: new Map([[HOSTILE, '<a href="https://evil.test">x</a>']]),
        });
        const doc = parse(html);

        // Only the document's own elements exist: no injected tag survives.
        expect(
            doc.querySelectorAll('script, img, svg, iframe, a[href^="https"], i, b'),
        ).toHaveLength(0);
        expect(doc.querySelectorAll('style')).toHaveLength(1);
        expect(
            [...doc.querySelectorAll('*')].some((el) =>
                [...el.attributes].some((attr) => attr.name.startsWith('on')),
            ),
        ).toBe(false);
        // The hostile text reads back verbatim.
        expect(doc.title).toBe('Data dictionary: <script>scope()</script>');
        expect(doc.querySelector('nav.toc a')?.textContent).toBe(HOSTILE);
        expect(doc.getElementById('table-1-title')?.textContent).toBe(HOSTILE);
        const text = doc.body.textContent ?? '';
        for (const value of [
            ATTRIBUTE,
            '</code></td><script>x()</script>',
            '<img src=x onerror=alert(1)>',
            '<style>body{display:none}</style>',
            'Domain: <i>d</i>',
            '[x](javascript:alert(1)) <svg onload=alert(1)>',
            '<iframe src="https://evil.test">',
            '<a href="https://evil.test">x</a>',
            "</table><script> (' onmouseover='x)",
            '<b>CASCADE</b>',
        ]) {
            expect(text).toContain(value);
        }
        expect(html).not.toContain('<script');
    });

    it('keeps only the file name of a file-based database in the title', () => {
        const doc = parse(generateHtmlSchema([], {scope: '/home/alice/private/app.db'}));
        expect(doc.title).toBe('Data dictionary: app.db');
        expect(doc.body.textContent).not.toContain('alice');
        expect(doc.body.textContent).toContain('No tables are loaded.');
    });

    it('marks a missing type as unknown and a table without columns as such', () => {
        const doc = parse(
            generateHtmlSchema([
                {name: 'empty', columns: [], foreign_keys: []},
                {name: 'odd', columns: [col('c', '')], foreign_keys: []},
            ]),
        );
        expect(doc.getElementById('table-1')?.textContent).toContain(
            'No columns are loaded for this table.',
        );
        expect(doc.querySelector('#table-2 tbody td')?.textContent).toBe('unknown');
    });
});
