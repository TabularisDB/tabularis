/**
 * Table Toolbar Utilities
 * Pure functions for managing toolbar state and changes
 */

import {formatSqlIdentifier, shouldQuoteIdentifiers} from './identifiers';
import {isDialect, optionsFor} from './sqlSplitter';
import type {DialectOptions} from './sqlSplitter';
import {endsInsideLineComment, maskSqlComments} from './sqlSplitter/comments';
import type {SqlCommentSpan} from './sqlSplitter/comments';
import {collectNonCodeSpans} from './sqlSplitter/nonCodeSpans';
import {resolveSqlSyntax} from './sqlSyntax';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import type {DefaultSortDirection} from '@/contexts/SettingsContext';

export interface TableToolbarState {
    filterInput: string;
    sortInput: string;
    limitInput: string;
}

export interface TableToolbarProps {
    initialFilter?: string;
    initialSort?: string;
    initialLimit?: number | null;
}

/**
 * Checks if toolbar values have changed compared to initial values
 */
export function haveToolbarValuesChanged(
    state: TableToolbarState,
    props: TableToolbarProps,
): {filterChanged: boolean; sortChanged: boolean; limitChanged: boolean; hasChanges: boolean} {
    const limitVal = state.limitInput ? parseInt(state.limitInput, 10) : undefined;

    const filterChanged = (state.filterInput || '') !== (props.initialFilter || '');
    const sortChanged = (state.sortInput || '') !== (props.initialSort || '');
    const limitChanged = limitVal !== props.initialLimit;

    return {
        filterChanged,
        sortChanged,
        limitChanged,
        hasChanges: filterChanged || sortChanged || limitChanged,
    };
}

/**
 * Parses limit input string to number or undefined
 */
export function parseLimitInput(limitInput: string): number | undefined {
    if (!limitInput || limitInput.trim() === '') {
        return undefined;
    }
    const parsed = parseInt(limitInput, 10);
    return isNaN(parsed) ? undefined : parsed;
}

/**
 * Generates a stable key based on initial values for component reset
 */
export function generateToolbarStateKey(props: TableToolbarProps): string {
    return `${props.initialFilter}-${props.initialSort}-${props.initialLimit}`;
}

/**
 * Validates if a limit value is valid (positive integer)
 */
export function isValidLimit(value: string): boolean {
    if (!value || value.trim() === '') {
        return true; // Empty is valid (means no limit)
    }
    // Check if the entire string is a valid positive integer (no extra characters)
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
        return false;
    }
    const parsed = parseInt(trimmed, 10);
    return parsed > 0;
}

/**
 * Formats limit input for display (removes invalid characters)
 */
export function formatLimitInput(value: string): string {
    // Remove non-numeric characters except leading minus
    const cleaned = value.replace(/[^0-9]/g, '');
    return cleaned;
}

/**
 * Generates placeholder text for WHERE clause
 */
export function generateWherePlaceholder(column: string): string {
    return `${column} > 5 AND status = 'active'`;
}

/**
 * Generates placeholder text for ORDER BY clause
 */
export function generateOrderByPlaceholder(column: string): string {
    return `${column} DESC`;
}

/**
 * Quotes column names in ORDER BY input for PostgreSQL (e.g. `Status DESC` → `"Status" DESC`).
 * Capability-driven (issue #614): routes through `shouldQuoteIdentifiers`
 * instead of its own literal `driver === "postgres"` check, so a
 * postgres-compatible driver registered under a different id (e.g. a
 * standalone PostgreSQL plugin) is quoted the same as the builtin driver.
 */
export function formatSortClause(
    clause: string,
    driver?: string | PluginManifest | DriverCapabilities | null,
): string {
    if (!clause.trim() || !shouldQuoteIdentifiers(driver)) {
        return clause;
    }

    return clause
        .split(',')
        .map((term) => {
            const parts = term.trim().split(/\s+/);

            // Skip empty terms
            if (!parts[0]) return term.trim();

            // Already quoted, no need to format
            if (parts[0].startsWith('"') || parts[0].startsWith('`')) {
                return term.trim();
            }

            // Format the column identifier and preserve the direction (ASC/DESC) if present
            const col = formatSqlIdentifier(parts[0], driver);
            const dir = parts[1]?.toUpperCase();
            return dir ? `${col} ${dir}` : col;
        })
        .join(', ');
}

/**
 * Calculates the next ORDER BY sort clause when clicking on a column header in the data grid.
 *
 * Cycles based on defaultSortDirection ("asc" | "desc"):
 * - With "asc":  none -> ASC -> DESC -> none (clear)
 * - With "desc": none -> DESC -> ASC -> none (clear)
 *
 * Missing direction on an existing sort (e.g. bare "col") is treated as ASC (standard SQL).
 */
export function getNextSortClause(
    currentSort: string,
    colName: string,
    defaultSortDirection: DefaultSortDirection = 'asc',
    driver?: string | PluginManifest | DriverCapabilities | null,
): string {
    const parts = currentSort.trim().split(/\s+/);
    const sortCol = parts[0]?.replace(/^["`]|["`]$/g, '') ?? '';
    const isSameColumn = sortCol === colName && parts.length <= 2;

    const formattedCol = formatSqlIdentifier(colName, driver);

    if (isSameColumn) {
        const currentDir = parts[1]?.toUpperCase();

        if (defaultSortDirection === 'desc') {
            // DESC cycle: DESC -> ASC -> none (clear)
            // When direction is omitted (e.g. bare "col"), SQL treats it as ASC,
            // so in DESC cycle it is already ASC and cycles to none (clear).
            if (currentDir === 'DESC') {
                return `${formattedCol} ASC`;
            }
            return '';
        } else {
            // ASC cycle: ASC -> DESC -> none (clear)
            // Missing direction is treated as default ASC -> cycles to DESC.
            if (!currentDir || currentDir === 'ASC') {
                return `${formattedCol} DESC`;
            }
            return '';
        }
    }

    // New column clicked: first step of cycle
    return defaultSortDirection === 'desc' ? `${formattedCol} DESC` : `${formattedCol} ASC`;
}

/**
 * Returns the action a click on a column's sort button will perform, matching
 * the cycle implemented by getNextSortClause. Used for the button's label.
 */
export function getSortButtonAction(
    state: 'none' | 'asc' | 'desc',
    defaultSortDirection: DefaultSortDirection = 'asc',
): 'asc' | 'desc' | 'clear' {
    if (state === 'none') return defaultSortDirection;
    if (state === defaultSortDirection) {
        return defaultSortDirection === 'asc' ? 'desc' : 'asc';
    }
    return 'clear';
}

/**
 * Comment rules for a pasted filter. An unknown dialect reads only `--` and
 * whitespace as a comment, the form every engine agrees on, so MySQL's
 * `3--1` (3 minus -1) stays code.
 */
function pastedFilterRules(
    driver: string | PluginManifest | DriverCapabilities | null | undefined,
): DialectOptions {
    const syntax = typeof driver === 'string' ? driver : resolveSqlSyntax(driver);
    const known =
        typeof syntax === 'string' ? isDialect(syntax) : syntax.declared || !!syntax.dialect;
    const rules = optionsFor(syntax);
    return known ? rules : {...rules, lineCommentRequiresSpace: true};
}

/** `text` without spaces and tabs at its end. A loop, as a regex is quadratic on long runs. */
function trimTrailingBlanks(text: string): string {
    let end = text.length;
    while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1;
    return text.slice(0, end);
}

/**
 * `text` without its line comments and the blanks before them. A comment that
 * ends the text leaves one space, as no line break follows it to become one.
 */
function dropLineComments(text: string, comments: readonly SqlCommentSpan[]): string {
    let code = '';
    let start = 0;
    for (const comment of comments) {
        code += trimTrailingBlanks(text.slice(start, comment.start));
        start = comment.end;
    }
    return start === text.length ? `${code} ` : code + text.slice(start);
}

/** The line comments of `before + text` that start in `text`, as offsets into `text`. */
function pastedLineComments(text: string, before: string, rules: DialectOptions): SqlCommentSpan[] {
    const caret = before.length;
    return maskSqlComments(before + text, rules)
        .lineCommentSpans.filter((comment) => comment.start >= caret)
        .map((comment) => ({start: comment.start - caret, end: comment.end - caret}));
}

/**
 * Pasted filter SQL as the one line the WHERE input can hold. The input turns
 * line breaks into spaces, so a line comment would hide the code after it, in
 * the paste or after the caret. `before` is the text before the caret, read
 * with the paste as one text: the line comments that start in the paste are
 * dropped, then each line break becomes one space, as a native paste does.
 * Null when the paste has no line break or no line comment, so the browser
 * pastes it as it is.
 */
export function flattenPastedFilter(
    text: string,
    driver?: string | PluginManifest | DriverCapabilities | null,
    before = '',
): string | null {
    if (!/[\r\n]/.test(text)) return null;
    const comments = pastedLineComments(text, before, pastedFilterRules(driver));
    if (comments.length === 0) return null;
    return joinLines(dropLineComments(text, comments));
}

/** `text` with each line break turned into one space, as the WHERE input does. */
function joinLines(text: string): string {
    return text.replace(/\r\n|[\r\n]/g, ' ');
}

/**
 * `text` with each line break outside strings, quoted identifiers and
 * comments turned into one space.
 */
function joinCodeLines(text: string, rules: DialectOptions): string {
    let joined = '';
    let start = 0;
    for (const span of collectNonCodeSpans(text, rules)) {
        joined += joinLines(text.slice(start, span.start)) + text.slice(span.start, span.end);
        start = span.end;
    }
    return joined + joinLines(text.slice(start));
}

/**
 * A filter clause without line comments, its code on one line, so it reads
 * the same after a round trip through the WHERE input, which drops line
 * breaks. A line break inside a string is data and stays.
 */
export function flattenFilterClause(
    clause: string,
    driver?: string | PluginManifest | DriverCapabilities | null,
): string {
    const rules = pastedFilterRules(driver);
    const comments = pastedLineComments(clause, '', rules);
    const code = joinCodeLines(dropLineComments(clause, comments), rules).trim();
    return dropTrailingBareDashes(code, rules);
}

/**
 * `code` without a bare `--` at its end. MySQL reads it as a comment only
 * where the text ends, so SQL glued after it (`--) AND …`) is a syntax error.
 */
function dropTrailingBareDashes(code: string, rules: DialectOptions): string {
    return endsInsideLineComment(code, rules) ? code.slice(0, -2).trimEnd() : code;
}

/**
 * Types `text` over the input's selection. `insertText` keeps the browser's
 * undo history; where it does not run, the value is set and `input` fired so
 * React still sees the change.
 */
export function insertIntoInput(input: HTMLInputElement, text: string): void {
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    // Setting the selection ends the typing run, so undo takes back only the
    // paste and not the words typed just before it.
    input.setSelectionRange(start, end);
    if (document.execCommand('insertText', false, text)) return;
    input.setRangeText(text, start, end, 'end');
    input.dispatchEvent(new Event('input', {bubbles: true}));
}
