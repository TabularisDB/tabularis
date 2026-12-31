/**
 * Sort documents (`{ created_at: -1, name: 1 }`) for the column headers of the data grid, on
 * drivers that sort with documents instead of an ORDER BY clause.
 */

import type {DefaultSortDirection} from '@/contexts/SettingsContext';
import {documentKey} from './documentFilter';
import {stripDocumentComments} from './smartQuotes';

type Direction = 'asc' | 'desc';

interface DocumentSortTerm {
    field: string;
    direction: Direction;
}

const TERM = /\s*(?:([A-Za-z_$][\w$]*)|("(?:[^"\\]|\\.)*")|'([^'\\]*)')\s*:\s*([+-]?1)\s*(,|$)/y;

/**
 * The fields of a sort document, or null when it holds more than fields sorted by 1 or -1, such
 * as `{ score: { $meta: 'textScore' } }`.
 */
function parseDocumentSort(sort: string | undefined): DocumentSortTerm[] | null {
    const text = sort?.trim() ?? '';
    if (!text) return [];
    if (!text.startsWith('{') || !text.endsWith('}')) return null;
    const body = text.slice(1, -1).trimEnd();
    const terms: DocumentSortTerm[] = [];
    TERM.lastIndex = 0;
    while (TERM.lastIndex < body.length) {
        const match = TERM.exec(body);
        if (!match) return null;
        const [, plain, doubleQuoted, singleQuoted, order] = match;
        const field = doubleQuoted ? parseJsonString(doubleQuoted) : (plain ?? singleQuoted);
        if (field === null) return null;
        terms.push({field, direction: order === '-1' ? 'desc' : 'asc'});
    }
    return terms;
}

function parseJsonString(text: string): string | null {
    try {
        return JSON.parse(text) as string;
    } catch {
        return null;
    }
}

function formatDocumentSort(terms: readonly DocumentSortTerm[]): string {
    if (terms.length === 0) return '';
    const fields = terms.map(
        ({field, direction}) => `${documentKey(field)}: ${direction === 'asc' ? 1 : -1}`,
    );
    return `{ ${fields.join(', ')} }`;
}

/** Direction and position of each sorted field, for the arrows in the column headers. */
export function getDocumentSortInfo(sort: string | undefined): {
    byColumn: Map<string, {direction: Direction; priority: number}>;
    termCount: number;
} {
    const terms = parseDocumentSort(sort) ?? [];
    return {
        byColumn: new Map(
            terms.map(({field, direction}, index) => [field, {direction, priority: index + 1}]),
        ),
        termCount: terms.length,
    };
}

/**
 * The sort document after a click on the header of `field`: default direction, then the other
 * one, then no sort. An additive click (Shift) keeps the other fields, and leaves a document it
 * cannot read as it is.
 */
export function updateDocumentSort(
    sort: string | undefined,
    field: string,
    additive: boolean,
    defaultDirection: DefaultSortDirection = 'asc',
): string {
    const terms = parseDocumentSort(sort);
    if (!terms && additive) return sort ?? '';

    const current = terms?.find((term) => term.field === field)?.direction;
    const opposite: Direction = defaultDirection === 'asc' ? 'desc' : 'asc';
    const next = !current ? defaultDirection : current === defaultDirection ? opposite : null;

    if (!additive) return formatDocumentSort(next ? [{field, direction: next}] : []);

    const others = terms ?? [];
    if (!current) return formatDocumentSort([...others, {field, direction: defaultDirection}]);
    return formatDocumentSort(
        next
            ? others.map((term) => (term.field === field ? {field, direction: next} : term))
            : others.filter((term) => term.field !== field),
    );
}

/**
 * A saved sort for a driver that sorts with documents: kept as it was typed, or dropped when it is
 * an ORDER BY clause from before the driver took documents, which it could not read.
 */
export function restoreDocumentSort(sort: string | undefined): string {
    if (!sort) return '';
    return stripDocumentComments(sort).trim().startsWith('{') ? sort : '';
}
