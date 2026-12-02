import {describe, it, expect} from 'vitest';
import type {Node, Edge} from '@xyflow/react';
import {
    describeMarkdownScope,
    escapeDotRecordLabel,
    escapeMarkdownInline,
    generateDbml,
    generateGraphvizDot,
    generateMarkdownSchema,
    generateMermaidErDiagram,
    quoteDotId,
    sanitizeMermaidId,
} from '@/utils/schemaExport';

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

describe('quoteDotId', () => {
    it('leaves plain DOT identifiers unquoted', () => {
        expect(quoteDotId('users')).toBe('users');
        expect(quoteDotId('order_items_2')).toBe('order_items_2');
    });

    it('quotes schema-qualified names, spaces, punctuation, line breaks and DOT keywords', () => {
        expect(quoteDotId('public.users')).toBe('"public.users"');
        expect(quoteDotId('order details')).toBe('"order details"');
        expect(quoteDotId('node')).toBe('"node"');
        expect(quoteDotId('Edge')).toBe('"Edge"');
        expect(quoteDotId('a"b\\c')).toBe('"a\\"b\\\\c"');
        expect(quoteDotId('a{b}|<c>')).toBe('"a{b}|<c>"');
        expect(quoteDotId('a\nb')).toBe('"a\nb"');
        expect(quoteDotId('a\nb')).not.toBe(quoteDotId('a b'));
    });
});

describe('escapeDotRecordLabel', () => {
    it('escapes quotes, braces, vertical bars, angle brackets and backslashes', () => {
        expect(escapeDotRecordLabel('a"b{c}d|e<f>g\\h')).toBe('a\\"b\\{c\\}d\\|e\\<f\\>g\\\\h');
    });

    it('collapses line breaks to spaces', () => {
        expect(escapeDotRecordLabel('line1\nline2\r\nline3')).toBe('line1 line2 line3');
    });
});

describe('generateGraphvizDot', () => {
    it('emits record-shaped nodes with column ports and foreign-key edges', () => {
        const result = generateGraphvizDot(
            [
                node('users', [
                    {name: 'id', type: 'int', isPk: true},
                    {name: 'name', type: 'text'},
                ]),
                node('orders', [
                    {name: 'id', type: 'int', isPk: true},
                    {name: 'user_id', type: 'int', isFk: true},
                ]),
            ],
            [edge('orders', 'users', 'user_id', 'id')],
        );

        expect(result).toBe(
            [
                'digraph schema {',
                '  node [shape=record];',
                '  orders [label="{orders|<id> id : int (PK)|<user_id> user_id : int (FK)}"];',
                '  users [label="{users|<id> id : int (PK)|name : text}"];',
                '  orders:user_id -> users:id;',
                '}',
                '',
            ].join('\n'),
        );
    });

    it('emits one column-to-column edge per column pair for a composite foreign key', () => {
        const result = generateGraphvizDot(
            [
                node('tenants_orders', [
                    {name: 'tenant_id', type: 'int', isPk: true},
                    {name: 'order_id', type: 'int', isPk: true},
                ]),
                node('order_items', [
                    {name: 'tenant_id', type: 'int', isPk: true, isFk: true},
                    {name: 'order_id', type: 'int', isPk: true, isFk: true},
                    {name: 'sku', type: 'text'},
                ]),
            ],
            [
                edge('order_items', 'tenants_orders', 'order_id', 'order_id'),
                edge('order_items', 'tenants_orders', 'tenant_id', 'tenant_id'),
                // Duplicate edge should be collapsed
                edge('order_items', 'tenants_orders', 'tenant_id', 'tenant_id'),
            ],
        );

        expect(result).toContain(
            '  order_items [label="{order_items|<tenant_id> tenant_id : int (PK, FK)|<order_id> order_id : int (PK, FK)|sku : text}"];',
        );
        const edgeLines = result.split('\n').filter((line) => line.includes(' -> '));
        expect(edgeLines).toEqual([
            '  order_items:tenant_id -> tenants_orders:tenant_id;',
            '  order_items:order_id -> tenants_orders:order_id;',
        ]);
    });

    it('escapes schema, table, column and type names with special DOT characters', () => {
        const result = generateGraphvizDot(
            [
                node('public.a"b{c}|<d>', [
                    {name: 'col|1<x>', type: 'map<text, int>', isPk: true},
                    {name: 'col-1-x-', type: 'text', isPk: true},
                ]),
                node('node', [
                    {name: 'ref{1}', type: 'varchar(64)', isFk: true},
                    {name: 'plain_note'},
                ]),
            ],
            [edge('node', 'public.a"b{c}|<d>', 'ref{1}', 'col|1<x>')],
        );

        expect(result).toContain(
            '  "node" [label="{node|<ref_1_> ref\\{1\\} : varchar(64) (FK)|plain_note}"];',
        );
        expect(result).toContain(
            '  "public.a\\"b{c}|<d>" [label="{public.a\\"b\\{c\\}\\|\\<d\\>|<col_1_x_> col\\|1\\<x\\> : map\\<text, int\\> (PK)|<col_1_x__2> col-1-x- : text (PK)}"];',
        );
        expect(result).toContain('  "node":ref_1_ -> "public.a\\"b{c}|<d>":col_1_x_;');
    });

    it('allocates a port for a non-PK column referenced by a foreign key', () => {
        const result = generateGraphvizDot(
            [
                node('users', [
                    {name: 'id', type: 'int', isPk: true},
                    {name: 'email', type: 'text'},
                ]),
                node('invites', [{name: 'user_email', type: 'text', isFk: true}]),
            ],
            [edge('invites', 'users', 'user_email', 'email')],
        );

        expect(result).toContain('<email> email : text');
        expect(result).toContain('  invites:user_email -> users:email;');
    });

    it('handles empty tables, empty diagrams and deterministic ordering', () => {
        expect(generateGraphvizDot([], [])).toBe('digraph schema {\n  node [shape=record];\n}\n');

        const nodes = [node('zebra', []), node('alpha', [])];
        const forward = generateGraphvizDot(nodes, []);
        const reversed = generateGraphvizDot([...nodes].reverse(), []);
        expect(forward).toBe(reversed);
        expect(forward).toContain('  alpha [label="{alpha}"];');
        expect(forward).toContain('  zebra [label="{zebra}"];');
    });

    it('prefixes digit-leading and DOT-keyword column ports and falls back to table endpoints without handles', () => {
        const result = generateGraphvizDot(
            [
                node('tokens', [
                    {name: '2fa_code', type: 'text', isPk: true},
                    {name: 'node', type: 'int', isFk: true},
                ]),
                node('targets', [{name: 'id', type: 'int', isPk: true}]),
            ],
            [
                edge('tokens', 'targets', 'node', 'id'),
                {id: 'e-table-level', source: 'tokens', target: 'targets'} as Edge,
                // Missing column handle falls back to the same table-level endpoint and is deduplicated
                edge('tokens', 'targets', 'missing_col', 'missing_ref'),
            ],
        );

        expect(result).toContain('<c_2fa_code> 2fa_code : text (PK)');
        expect(result).toContain('<c_node> node : int (FK)');
        expect(result).toContain('  tokens:c_node -> targets:id;');
        const tableEdges = result.split('\n').filter((line) => line === '  tokens -> targets;');
        expect(tableEdges).toHaveLength(1);
    });

    it('keeps distinct DOT node IDs for table names differing only by line breaks vs spaces', () => {
        const result = generateGraphvizDot(
            [
                node('a\nb', [{name: 'x', type: 'int', isPk: true}]),
                node('a b', [{name: 'y', type: 'int', isFk: true}]),
            ],
            [edge('a b', 'a\nb', 'y', 'x')],
        );

        expect(result).toContain('  "a\nb" [label="{a b|<x> x : int (PK)}"];');
        expect(result).toContain('  "a b" [label="{a b|<y> y : int (FK)}"];');
        expect(result).toContain('  "a b":y -> "a\nb":x;');
    });
});
