import type {Node, Edge} from '@xyflow/react';
import type {ForeignKey, TableSchema} from '@/types/editor';
import type {SchemaNote, SchemaNotesState} from '@/types/schemaNotes';
import {formatColumnType} from './columnType';
import {escapeHtml} from './escape';

export interface SchemaColumn {
    name: string;
    type?: string;
    isPk?: boolean;
    isFk?: boolean;
}

interface SchemaNodeData {
    label?: string;
    columns?: SchemaColumn[];
}

/**
 * What Mermaid cannot read in a bare name: anything but `_` and the letters,
 * marks and digits of any script. Its grammar also leaves out the few letters
 * below U+00C0, such as `µ`.
 */
const MERMAID_UNSAFE_CHARS = /[^\p{L}\p{M}\p{Nd}_]|[\u0080-\u00BF]/gu;

/**
 * Mermaid identifiers must not contain spaces or special characters. These are
 * replaced so the generated diagram stays parseable with table names like
 * "order details" or "public.users", while names such as "用户" are kept.
 */
export const sanitizeMermaidId = (name: string): string => {
    const cleaned = name.replace(MERMAID_UNSAFE_CHARS, '_');
    return /^[0-9]/.test(cleaned) ? `t_${cleaned}` : cleaned;
};

/**
 * A keyword ends before a non-ASCII letter in Mermaid's grammar, so a bare
 * table name like "end用户" would be read as `end`. Quotes prevent that.
 */
const mermaidEntityName = (name: string): string => {
    const id = sanitizeMermaidId(name);
    return /\P{ASCII}/u.test(id) ? `"${id}"` : id;
};

/**
 * Columns and types cannot be quoted. Their only keywords are the key markers,
 * so "PK编号" becomes "PK_编号".
 */
const separateMermaidKey = (name: string): string =>
    name.replace(/^([PpFfUu][Kk])(?=\P{ASCII})/u, '$1_');

/**
 * Mermaid attribute types share the same constraint, and an empty type would
 * produce an invalid line, so fall back to a placeholder.
 */
const sanitizeMermaidType = (type?: string): string => {
    if (!type) return 'unknown';
    const cleaned = type.replace(MERMAID_UNSAFE_CHARS, '_');
    return cleaned.length > 0 ? separateMermaidKey(cleaned) : 'unknown';
};

/**
 * Builds a Mermaid `erDiagram` from the nodes and edges backing the ER view.
 *
 * Rendered natively by GitHub, GitLab and most documentation tools, so the
 * output can be pasted straight into a README.
 */
export const generateMermaidErDiagram = (nodes: Node[], edges: Edge[]): string => {
    const lines: string[] = ['erDiagram'];

    for (const node of nodes) {
        const data = (node.data ?? {}) as SchemaNodeData;
        const tableId = mermaidEntityName(String(data.label ?? node.id));
        const columns = data.columns ?? [];

        if (columns.length === 0) {
            lines.push(`    ${tableId} {`, `    }`);
            continue;
        }

        lines.push(`    ${tableId} {`);
        for (const column of columns) {
            const type = sanitizeMermaidType(column.type);
            const name = separateMermaidKey(sanitizeMermaidId(column.name));
            const keys = [column.isPk ? 'PK' : null, column.isFk ? 'FK' : null]
                .filter(Boolean)
                .join(',');
            lines.push(`        ${type} ${name}${keys ? ` ${keys}` : ''}`);
        }
        lines.push(`    }`);
    }

    // The ER view draws one edge per foreign key column, so a composite FK would
    // otherwise produce duplicate relationship lines between the same two tables.
    const seen = new Set<string>();

    for (const edge of edges) {
        const source = mermaidEntityName(edge.source);
        const target = mermaidEntityName(edge.target);
        const label = edge.sourceHandle
            ? sanitizeMermaidId(String(edge.sourceHandle))
            : 'references';
        const key = `${source}|${target}|${label}`;
        if (seen.has(key)) continue;
        seen.add(key);

        // The child table holds the foreign key, so it is the "many" side.
        lines.push(`    ${target} ||--o{ ${source} : "${label}"`);
    }

    return lines.join('\n') + '\n';
};

/**
 * DBML identifiers only need quoting when they are not plain words, so keep the
 * output readable and quote only when necessary.
 */
const quoteDbmlIdent = (name: string): string =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `"${name}"`;

/**
 * DBML reads a bare type only when it is a name with plain arguments, such as
 * `decimal(10,2)` or `int[]`. Anything else (`int unsigned`, `record<user>`,
 * an enum with its values) has to be quoted as a whole.
 */
const quoteDbmlType = (type: string): string =>
    /^[A-Za-z_][\w.]*(\([\w,]*\))?(\[\])*$/.test(type)
        ? type
        : `"${type.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * Builds a DBML schema (https://dbml.dbdiagram.io) from the ER diagram data.
 *
 * Unlike Mermaid, DBML expresses relationships at column level, so a foreign
 * key keeps both endpoints instead of collapsing to a table-to-table edge. The
 * output round-trips through dbdiagram.io and dbml-to-sql.
 */
export const generateDbml = (nodes: Node[], edges: Edge[]): string => {
    const blocks: string[] = [];

    for (const node of nodes) {
        const data = (node.data ?? {}) as SchemaNodeData;
        const tableName = String(data.label ?? node.id);
        const columns = data.columns ?? [];
        const pkColumns = columns.filter((c) => c.isPk).map((c) => c.name);
        // A composite primary key cannot be expressed with per-column [pk]; DBML
        // requires an Indexes block listing the columns together.
        const isComposite = pkColumns.length > 1;

        const lines: string[] = [`Table ${quoteDbmlIdent(tableName)} {`];

        for (const column of columns) {
            const type = quoteDbmlType(column.type ?? 'unknown');
            const settings = !isComposite && column.isPk ? ' [pk]' : '';
            lines.push(`  ${quoteDbmlIdent(column.name)} ${type}${settings}`);
        }

        if (isComposite) {
            lines.push(
                '',
                '  Indexes {',
                `    (${pkColumns.map(quoteDbmlIdent).join(', ')}) [pk]`,
                '  }',
            );
        }

        lines.push('}');
        blocks.push(lines.join('\n'));
    }

    const refs: string[] = [];
    const seen = new Set<string>();

    for (const edge of edges) {
        if (!edge.sourceHandle || !edge.targetHandle) continue;

        const child = `${quoteDbmlIdent(edge.source)}.${quoteDbmlIdent(String(edge.sourceHandle))}`;
        const parent = `${quoteDbmlIdent(edge.target)}.${quoteDbmlIdent(String(edge.targetHandle))}`;
        const ref = `Ref: ${child} > ${parent}`;
        if (seen.has(ref)) continue;
        seen.add(ref);
        refs.push(ref);
    }

    const out = [...blocks];
    if (refs.length > 0) out.push(refs.join('\n'));
    return out.join('\n\n') + '\n';
};

export interface MarkdownSchemaOptions {
    /** Schema (or database) the diagram was loaded from, shown in the header. */
    scope?: string;
}

/** Shown for a type, column or key endpoint the diagram has no metadata for. */
const MARKDOWN_UNKNOWN = '_unknown_';

const isWordChar = (char: string | undefined): boolean =>
    char !== undefined && /[A-Za-z0-9]/.test(char);

/**
 * Escapes a value for inline Markdown, including table cells.
 *
 * Characters that start inline syntax are backslash-escaped, `|` so it does not
 * split a table cell, and `& < >` become entities so names never render as
 * HTML. An underscore inside a word cannot start emphasis, so `user_id` is left
 * readable. Line breaks would end a table row, so they become a space.
 */
export const escapeMarkdownInline = (value: string): string =>
    value
        .replace(/\r\n|\r|\n/g, ' ')
        .replace(/[\\`*[\]|~#]/g, '\\$&')
        .replace(/_/g, (match, offset: number, text: string) =>
            isWordChar(text[offset - 1]) && isWordChar(text[offset + 1]) ? match : '\\_',
        )
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

const markdownText = (value: string | undefined | null): string =>
    value == null || value.trim() === '' ? MARKDOWN_UNKNOWN : escapeMarkdownInline(value);

/**
 * Case-insensitive first so `Users` sits next to `users`, then by code point so
 * the order never depends on the user's locale.
 */
const compareIdentifiers = (a: string, b: string): number => {
    const lowerA = a.toLowerCase();
    const lowerB = b.toLowerCase();
    if (lowerA !== lowerB) return lowerA < lowerB ? -1 : 1;
    if (a === b) return 0;
    return a < b ? -1 : 1;
};

const markdownRow = (cells: string[]): string => `| ${cells.join(' | ')} |`;

/**
 * File-based databases report their file path as the scope. The reference is
 * meant to be shared, so keep only the file name rather than leak the local
 * directory layout. Schema and database names pass through unchanged.
 */
export const describeMarkdownScope = (scope: string | undefined): string | undefined => {
    const trimmed = scope?.trim();
    if (!trimmed) return undefined;
    const isAbsolutePath = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(trimmed);
    if (!isAbsolutePath) return trimmed;
    const fileName = trimmed.split(/[\\/]/).filter(Boolean).pop();
    return fileName || undefined;
};

/**
 * Builds a Markdown reference of the tables, columns, keys and relationships
 * loaded in the ER diagram.
 *
 * Tables are keyed by node id, the identity the diagram itself uses, so two
 * tables with the same display label (e.g. in different schemas) stay
 * distinct. Tables are sorted by that identity and columns keep their defined
 * order, so the same diagram always produces the same file. Only metadata the
 * diagram already holds is written: missing types and endpoints are shown as
 * unknown rather than guessed.
 */
export const generateMarkdownSchema = (
    nodes: Node[],
    edges: Edge[],
    options: MarkdownSchemaOptions = {},
): string => {
    const tables = [...nodes].sort((a, b) => compareIdentifiers(a.id, b.id));
    const columnOrder = new Map<string, Map<string, number>>();

    const lines: string[] = ['# Schema reference', ''];
    const scope = describeMarkdownScope(options.scope);
    if (scope) lines.push(`Scope: ${escapeMarkdownInline(scope)}`, '');
    lines.push(
        `Covers the ${tables.length} ${tables.length === 1 ? 'table' : 'tables'} loaded in the ER diagram. ` +
            'It lists only the names, types, keys and relationships the diagram knows about; ' +
            'it is not complete database documentation.',
        '',
        '## Tables',
        '',
    );

    if (tables.length === 0) {
        lines.push('_No tables are loaded in the diagram._', '');
    }

    for (const table of tables) {
        const columns = ((table.data ?? {}) as SchemaNodeData).columns ?? [];
        columnOrder.set(table.id, new Map(columns.map((column, index) => [column.name, index])));

        lines.push(`### ${markdownText(table.id)}`, '');

        if (columns.length === 0) {
            lines.push('_No columns are loaded for this table._', '');
            continue;
        }

        lines.push(markdownRow(['Column', 'Type', 'Key']), markdownRow(['---', '---', '---']));
        for (const column of columns) {
            const keys = [column.isPk ? 'PK' : null, column.isFk ? 'FK' : null]
                .filter(Boolean)
                .join(', ');
            lines.push(markdownRow([markdownText(column.name), markdownText(column.type), keys]));
        }
        lines.push('');
    }

    // One edge is drawn per foreign key column, so a composite key arrives as
    // several edges between the same two tables. Each keeps its own row so no
    // column endpoint is lost; only exact duplicates are dropped.
    const seen = new Set<string>();
    const relationships = edges.filter((edge) => {
        const key = JSON.stringify([
            edge.source,
            edge.sourceHandle ?? null,
            edge.target,
            edge.targetHandle ?? null,
        ]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });

    const columnIndex = (table: string, column: string | null | undefined): number =>
        column == null
            ? Number.MAX_SAFE_INTEGER
            : (columnOrder.get(table)?.get(column) ?? Number.MAX_SAFE_INTEGER);

    relationships.sort(
        (a, b) =>
            compareIdentifiers(a.source, b.source) ||
            compareIdentifiers(a.target, b.target) ||
            columnIndex(a.source, a.sourceHandle) - columnIndex(b.source, b.sourceHandle) ||
            compareIdentifiers(a.sourceHandle ?? '', b.sourceHandle ?? '') ||
            compareIdentifiers(a.targetHandle ?? '', b.targetHandle ?? ''),
    );

    lines.push('## Relationships', '');

    if (relationships.length === 0) {
        lines.push('_No relationships between the loaded tables._', '');
    } else {
        lines.push(
            markdownRow(['From table', 'From column', 'To table', 'To column']),
            markdownRow(['---', '---', '---', '---']),
        );
        for (const edge of relationships) {
            lines.push(
                markdownRow([
                    markdownText(edge.source),
                    markdownText(edge.sourceHandle),
                    markdownText(edge.target),
                    markdownText(edge.targetHandle),
                ]),
            );
        }
        lines.push('');
    }

    return lines.join('\n');
};

/** DOT keywords that must be double-quoted when used as an identifier. */
const DOT_KEYWORDS = new Set(['node', 'edge', 'graph', 'digraph', 'subgraph', 'strict']);

/**
 * Quotes a Graphviz DOT identifier when it is not a plain word or collides
 * with a DOT keyword. Backslashes and double quotes are escaped while line
 * breaks are preserved inside quoted DOT strings so distinct table names such
 * as `"a\nb"` and `"a b"` keep distinct DOT node identities.
 */
export const quoteDotId = (name: string): string => {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !DOT_KEYWORDS.has(name.toLowerCase())) {
        return name;
    }
    return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
};

/**
 * Escapes text placed inside a Graphviz `shape=record` label string.
 *
 * Inside double-quoted record labels, backslashes, double quotes, braces,
 * vertical bars and angle brackets have structural meaning and must be
 * backslash-escaped. Line breaks are collapsed to spaces so record cells stay
 * single-line.
 */
export const escapeDotRecordLabel = (value: string): string =>
    value
        .replace(/\r\n|\r|\n/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/[{}|<>]/g, '\\$&');

/**
 * Allocates a Graphviz-safe record port identifier (usable inside `<port>` and
 * `node:port`) and ensures uniqueness within a table when distinct column names
 * collapse to the same sanitized identifier.
 */
const allocateDotPortId = (columnName: string, usedPorts: Set<string>): string => {
    let base = columnName.replace(/[^A-Za-z0-9_]/g, '_');
    if (base.length === 0 || /^[0-9]/.test(base) || DOT_KEYWORDS.has(base.toLowerCase())) {
        base = `c_${base}`;
    }

    let candidate = base;
    let suffix = 2;
    while (usedPorts.has(candidate)) {
        candidate = `${base}_${suffix}`;
        suffix += 1;
    }
    usedPorts.add(candidate);
    return candidate;
};

/**
 * Builds a Graphviz DOT `digraph` from the ER diagram nodes and edges.
 *
 * Each table is emitted as a `shape=record` node listing its columns (with
 * types and PK/FK markers). Primary key, foreign key and edge-referenced
 * columns receive record ports (`<port>`) so foreign-key edges connect
 * column-to-column (`child:col -> parent:ref_col`).
 *
 * Composite foreign keys produce one edge per column pair (matching the ER
 * view's one-edge-per-column model), deduplicating exact duplicate edges and
 * sorting tables and edges deterministically.
 */
export const generateGraphvizDot = (nodes: Node[], edges: Edge[]): string => {
    const tables = [...nodes].sort((a, b) => compareIdentifiers(a.id, b.id));
    const columnOrder = new Map<string, Map<string, number>>();
    const referencedColumns = new Map<string, Set<string>>();

    const recordRef = (tableId: string, col: string | null | undefined) => {
        if (!col) return;
        let set = referencedColumns.get(tableId);
        if (!set) {
            set = new Set<string>();
            referencedColumns.set(tableId, set);
        }
        set.add(col);
    };

    for (const edge of edges) {
        recordRef(edge.source, edge.sourceHandle);
        recordRef(edge.target, edge.targetHandle);
    }

    const lines: string[] = ['digraph schema {', '  node [shape=record];'];
    const tablePorts = new Map<string, Map<string, string>>();

    for (const table of tables) {
        const data = (table.data ?? {}) as SchemaNodeData;
        const displayName = String(data.label ?? table.id);
        const columns = data.columns ?? [];

        columnOrder.set(table.id, new Map(columns.map((column, index) => [column.name, index])));

        const usedPorts = new Set<string>();
        const ports = new Map<string, string>();
        tablePorts.set(table.id, ports);

        const tableRefs = referencedColumns.get(table.id);
        const fields: string[] = [escapeDotRecordLabel(displayName)];

        for (const column of columns) {
            const keys = [column.isPk ? 'PK' : null, column.isFk ? 'FK' : null]
                .filter(Boolean)
                .join(', ');
            const needsPort = Boolean(column.isPk || column.isFk || tableRefs?.has(column.name));
            let portPrefix = '';
            if (needsPort) {
                const portId = allocateDotPortId(column.name, usedPorts);
                ports.set(column.name, portId);
                portPrefix = `<${portId}> `;
            }

            const escapedName = escapeDotRecordLabel(column.name);
            const trimmedType = column.type?.trim();
            const typePart = trimmedType ? ` : ${escapeDotRecordLabel(trimmedType)}` : '';
            const keyPart = keys ? ` (${keys})` : '';
            fields.push(`${portPrefix}${escapedName}${typePart}${keyPart}`);
        }

        lines.push(`  ${quoteDotId(table.id)} [label="{${fields.join('|')}}"];`);
    }

    // One edge is drawn per foreign key column, so a composite foreign key
    // produces one column-to-column edge per column pair. Sort deterministically
    // first, then deduplicate on the formatted DOT edge line so edges that
    // resolve to the same table-level fallback endpoint never emit duplicates.
    const columnIndex = (table: string, column: string | null | undefined): number =>
        column == null
            ? Number.MAX_SAFE_INTEGER
            : (columnOrder.get(table)?.get(column) ?? Number.MAX_SAFE_INTEGER);

    const relationships = [...edges].sort(
        (a, b) =>
            compareIdentifiers(a.source, b.source) ||
            compareIdentifiers(a.target, b.target) ||
            columnIndex(a.source, a.sourceHandle) - columnIndex(b.source, b.sourceHandle) ||
            compareIdentifiers(a.sourceHandle ?? '', b.sourceHandle ?? '') ||
            compareIdentifiers(a.targetHandle ?? '', b.targetHandle ?? ''),
    );

    const formatEndpoint = (tableId: string, handle: string | null | undefined): string => {
        const quotedTable = quoteDotId(tableId);
        if (!handle) return quotedTable;
        const port = tablePorts.get(tableId)?.get(handle);
        return port ? `${quotedTable}:${port}` : quotedTable;
    };

    const seenEdges = new Set<string>();
    for (const edge of relationships) {
        const from = formatEndpoint(edge.source, edge.sourceHandle);
        const to = formatEndpoint(edge.target, edge.targetHandle);
        const edgeLine = `  ${from} -> ${to};`;
        if (seenEdges.has(edgeLine)) continue;
        seenEdges.add(edgeLine);
        lines.push(edgeLine);
    }

    lines.push('}');
    return lines.join('\n') + '\n';
};

export interface HtmlSchemaOptions {
    /** Schema (or database) the diagram was loaded from, shown in the title. */
    scope?: string;
    /** Levels of the loaded scope, used to match local schema notes. */
    database?: string;
    schema?: string;
    /** Local business notes of the connection, when they could be loaded. */
    notes?: SchemaNotesState | null;
    /** Table comments reported by the database, keyed by table name. */
    tableComments?: ReadonlyMap<string, string | null | undefined>;
}

/**
 * System colors follow the reader's light or dark mode without a single
 * hardcoded color, and print as plain dark text on white.
 */
const HTML_SCHEMA_CSS = `
:root { color-scheme: light dark; }
body { font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; background: Canvas; color: CanvasText; max-width: 1100px; margin: 0 auto; padding: 2rem; line-height: 1.5; }
h1, h2, h3 { line-height: 1.25; }
h2 { margin-top: 2.5rem; padding-bottom: .25rem; border-bottom: 1px solid GrayText; }
h3 { font-size: 1rem; margin: 1.25rem 0 .5rem; }
a { color: LinkText; }
code, .ident { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; }
h2.ident { font-size: 1.4rem; }
.muted { color: GrayText; }
.note { white-space: pre-wrap; overflow-wrap: break-word; }
.toc ol { columns: 2 16rem; padding-left: 1.5rem; }
table { width: 100%; border-collapse: collapse; font-size: .875rem; }
th, td { border: 1px solid GrayText; padding: .35rem .6rem; text-align: left; vertical-align: top; overflow-wrap: break-word; }
th { font-weight: 600; }
section { margin-bottom: 2rem; }
@media print {
  :root { color-scheme: light; }
  body { max-width: none; padding: 0; }
  table { font-size: 9pt; }
  th, td, h2 { border-color: CanvasText; }
  a { color: inherit; text-decoration: none; }
  section { break-inside: auto; }
  h2, h3 { break-after: avoid; break-inside: avoid; }
  /* Firefox ignores break-after: avoid; reserving room below a heading keeps
     it on the same page as what follows. */
  h2::after, h3::after { content: ''; display: block; height: 5rem; margin-bottom: -5rem; }
  tr { break-inside: avoid; }
}
`;

const htmlText = (value: string | null | undefined): string =>
    value == null || value.trim() === '' ? '<span class="muted">unknown</span>' : escapeHtml(value);

const htmlOptional = (value: string | null | undefined): string =>
    value == null || value.trim() === '' ? '' : escapeHtml(value);

const htmlNote = (value: string | null | undefined): string =>
    value == null || value.trim() === ''
        ? ''
        : `<div class="note">${escapeHtml(value.trim())}</div>`;

/** A level the note or the export does not know about matches any value. */
const levelMatches = (left: string | undefined, right: string | undefined): boolean =>
    !left || !right || left === right;

const noteLookupKey = (table: string, column?: string): string =>
    JSON.stringify([table, column ?? null]);

/**
 * Finds the note of a table (or one of its columns) in the exported scope.
 * Notes are indexed once, so large schemas with many notes stay fast.
 */
const schemaNoteFinder = (
    notes: SchemaNotesState | null | undefined,
    options: HtmlSchemaOptions,
): ((table: string, column?: string) => SchemaNote | undefined) => {
    const byTarget = new Map<string, SchemaNote[]>();
    for (const note of notes?.notes ?? []) {
        const key = noteLookupKey(note.table, note.column);
        const matches = byTarget.get(key) ?? [];
        matches.push(note);
        byTarget.set(key, matches);
    }
    // A note stored for exactly this scope wins over one that only matches
    // because it has no database or schema level.
    return (table, column) => {
        const candidates = byTarget.get(noteLookupKey(table, column)) ?? [];
        return (
            candidates.find(
                (note) => note.schema === options.schema && note.database === options.database,
            ) ??
            candidates.find(
                (note) =>
                    levelMatches(note.schema, options.schema) &&
                    levelMatches(note.database, options.database),
            )
        );
    };
};

interface ForeignKeyGroup {
    name: string;
    columns: string[];
    refTable: string;
    refColumns: string[];
    onDelete?: string | null;
    onUpdate?: string | null;
}

/** One row per constraint: a composite key arrives as one entry per column. */
const groupForeignKeys = (foreignKeys: readonly ForeignKey[]): ForeignKeyGroup[] => {
    const groups = new Map<string, {fk: ForeignKey; position: number}[]>();
    foreignKeys.forEach((fk, position) => {
        const key = fk.name
            ? JSON.stringify([fk.name, fk.ref_schema ?? null, fk.ref_table])
            : JSON.stringify(['', position]);
        const parts = groups.get(key) ?? [];
        parts.push({fk, position});
        groups.set(key, parts);
    });
    return [...groups.values()].map((parts) => {
        const ordered = [...parts].sort(
            (a, b) =>
                (a.fk.seq_in_fk ?? a.position + 1) - (b.fk.seq_in_fk ?? b.position + 1) ||
                a.position - b.position,
        );
        const first = ordered[0].fk;
        return {
            name: first.name,
            columns: ordered.map((part) => part.fk.column_name),
            refTable: first.ref_schema ? `${first.ref_schema}.${first.ref_table}` : first.ref_table,
            refColumns: ordered.map((part) => part.fk.ref_column),
            onDelete: first.on_delete,
            onUpdate: first.on_update,
        };
    });
};

/**
 * Builds a standalone HTML data dictionary: a table of contents, then for each
 * table its columns (type, nullability, default, keys, comment), its foreign
 * keys and the local business notes when available.
 *
 * Every value from the database or the notes is HTML-escaped and the document
 * carries no script; a Content-Security-Policy that only allows the inline
 * stylesheet keeps it from running code or loading anything, so the file can
 * be opened, mailed or published as is.
 */
export const generateHtmlSchema = (
    tables: readonly TableSchema[],
    options: HtmlSchemaOptions = {},
): string => {
    const sorted = [...tables].sort((a, b) => compareIdentifiers(a.name, b.name));
    const scope = describeMarkdownScope(options.scope);
    const title = scope ? `Data dictionary: ${scope}` : 'Data dictionary';
    const anchor = (index: number) => `table-${index + 1}`;
    const findSchemaNote = schemaNoteFinder(options.notes, options);

    const body: string[] = [`<h1>${escapeHtml(title)}</h1>`];
    body.push(
        `<p class="muted">${sorted.length} ${sorted.length === 1 ? 'table' : 'tables'}. ` +
            'Exported from Tabularis.</p>',
    );
    body.push(htmlNote(options.notes?.projectNote));

    if (sorted.length === 0) {
        body.push('<p class="muted">No tables are loaded.</p>');
    } else {
        body.push(
            '<nav class="toc" aria-label="Tables"><h2>Tables</h2><ol>',
            ...sorted.map(
                (table, index) =>
                    `<li><a href="#${anchor(index)}" class="ident">${htmlText(table.name)}</a></li>`,
            ),
            '</ol></nav>',
        );
    }

    sorted.forEach((table, index) => {
        const tableNote = findSchemaNote(table.name);
        const fkColumns = new Set(table.foreign_keys.map((fk) => fk.column_name));
        const section: string[] = [
            `<section id="${anchor(index)}" aria-labelledby="${anchor(index)}-title">`,
            `<h2 id="${anchor(index)}-title" class="ident">${htmlText(table.name)}</h2>`,
        ];
        const comment = htmlOptional(options.tableComments?.get(table.name));
        if (comment) section.push(`<p>${comment}</p>`);
        if (tableNote?.domain?.trim()) {
            section.push(`<p><strong>Domain:</strong> ${escapeHtml(tableNote.domain.trim())}</p>`);
        }
        section.push(htmlNote(tableNote?.note));

        section.push('<h3>Columns</h3>');
        if (table.columns.length === 0) {
            section.push('<p class="muted">No columns are loaded for this table.</p>');
        } else {
            section.push(
                '<table><thead><tr><th scope="col">Column</th><th scope="col">Type</th>' +
                    '<th scope="col">Nullable</th><th scope="col">Default</th>' +
                    '<th scope="col">Key</th><th scope="col">Comment</th>' +
                    '<th scope="col">Note</th></tr></thead><tbody>',
            );
            for (const column of table.columns) {
                const keys = [column.is_pk ? 'PK' : null, fkColumns.has(column.name) ? 'FK' : null]
                    .filter(Boolean)
                    .join(', ');
                const note = findSchemaNote(table.name, column.name);
                section.push(
                    '<tr>' +
                        `<th scope="row" class="ident">${htmlText(column.name)}</th>` +
                        `<td><code>${htmlText(formatColumnType(column))}</code></td>` +
                        `<td>${column.is_nullable ? 'Yes' : 'No'}</td>` +
                        `<td>${column.default_value == null ? '' : `<code>${escapeHtml(column.default_value)}</code>`}</td>` +
                        `<td>${keys}</td>` +
                        `<td>${htmlOptional(column.comment)}</td>` +
                        `<td>${htmlNote(note?.note)}</td>` +
                        '</tr>',
                );
            }
            section.push('</tbody></table>');
        }

        const foreignKeys = groupForeignKeys(table.foreign_keys);
        if (foreignKeys.length > 0) {
            section.push(
                '<h3>Foreign keys</h3>',
                '<table><thead><tr><th scope="col">Name</th><th scope="col">Columns</th>' +
                    '<th scope="col">References</th><th scope="col">On delete</th>' +
                    '<th scope="col">On update</th></tr></thead><tbody>',
            );
            for (const fk of foreignKeys) {
                section.push(
                    '<tr>' +
                        `<td class="ident">${htmlOptional(fk.name)}</td>` +
                        `<td class="ident">${escapeHtml(fk.columns.join(', '))}</td>` +
                        `<td class="ident">${escapeHtml(`${fk.refTable} (${fk.refColumns.join(', ')})`)}</td>` +
                        `<td>${htmlOptional(fk.onDelete)}</td>` +
                        `<td>${htmlOptional(fk.onUpdate)}</td>` +
                        '</tr>',
                );
            }
            section.push('</tbody></table>');
        }

        section.push('</section>');
        body.push(...section);
    });

    return [
        '<!DOCTYPE html>',
        '<html lang="en">',
        '<head>',
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<meta name="color-scheme" content="light dark">',
        `<title>${escapeHtml(title)}</title>`,
        `<style>${HTML_SCHEMA_CSS}</style>`,
        '</head>',
        '<body>',
        ...body.filter((part) => part !== ''),
        '</body>',
        '</html>',
        '',
    ].join('\n');
};
