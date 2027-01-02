import type {QueryResult} from '@/types/editor';
import type {RowCountCheck, RowCountCheckVerdict} from '@/types/notebook';
import {isDataModifyingQuery} from './sql';
import {returnsResultSet, stripLeadingComments} from './sqlSplitter';
import type {Tone} from './tones';

/** Read a check from a notebook file. Anything it does not understand means no check. */
export function sanitizeRowCountCheck(raw: unknown): RowCountCheck | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const {kind, count} = raw as Record<string, unknown>;
    if (kind === 'zero' || kind === 'atLeastOne') return {kind};
    if (kind === 'exactly' && Number.isSafeInteger(count) && (count as number) >= 0) {
        return {kind, count: count as number};
    }
    return null;
}

// `PRAGMA user_version = 1` sets a value and returns nothing, unlike `PRAGMA table_info(t)`.
const PRAGMA_ASSIGNMENT_RE = /^PRAGMA\s+[^;=(]*=/i;

const LEADING_COMMENT_PROFILES = [
    {hashComments: false, nestedBlockComments: false},
    {hashComments: true, nestedBlockComments: false},
    {hashComments: false, nestedBlockComments: true},
    {hashComments: true, nestedBlockComments: true},
] as const;

/**
 * Whether `sql` is a query that returns rows. The dialect is unknown here, so
 * leading `#` comments and nested block comments are checked under all
 * combinations.
 */
function readsRows(sql: string): boolean {
    return LEADING_COMMENT_PROFILES.some(
        (options) =>
            returnsResultSet(sql, options) &&
            !PRAGMA_ASSIGNMENT_RE.test(stripLeadingComments(sql, options)),
    );
}

/** More rows exist than the result holds. */
export function isPartialResult(result: QueryResult | null | undefined): boolean {
    return !!result?.truncated || !!result?.pagination?.has_more;
}

/**
 * Judge a successful result of `sql`. Only the loaded rows are known: when the
 * driver says more exist, a check passes or fails only if those rows already
 * prove it.
 */
export function evaluateRowCountCheck(
    check: RowCountCheck,
    result: QueryResult,
    sql: string,
    /** A referenced cell loaded only part of its rows, so this result proves nothing. */
    partialInput = false,
): RowCountCheckVerdict {
    // An empty SELECT can still have no columns, as on MySQL behind a bastion.
    // Only a read query counts as zero rows: the missing output of an UPDATE,
    // a CTE write or SELECT INTO never does.
    if (
        result.columns.length === 0 &&
        (result.affected_rows > 0 || !readsRows(sql) || isDataModifyingQuery(sql))
    ) {
        return {status: 'inconclusive', reason: 'noResultSet'};
    }
    if (partialInput) return {status: 'inconclusive', reason: 'partialInput'};
    const observed = result.rows.length;
    const partial = isPartialResult(result);
    const settled = (passed: boolean): RowCountCheckVerdict => ({
        status: passed ? 'passed' : 'failed',
        observed,
        ...(partial && {partial: true as const}),
    });
    const inconclusive: RowCountCheckVerdict = {
        status: 'inconclusive',
        reason: 'partial',
        observed,
    };
    switch (check.kind) {
        case 'zero':
            return observed > 0 ? settled(false) : partial ? inconclusive : settled(true);
        case 'atLeastOne':
            return observed > 0 ? settled(true) : partial ? inconclusive : settled(false);
        case 'exactly':
            return observed > check.count
                ? settled(false)
                : partial
                  ? inconclusive
                  : settled(observed === check.count);
    }
}

export type RowCountCheckState =
    {status: 'notRun' | 'outdated' | 'error' | 'disabled'} | RowCountCheckVerdict;

/**
 * What a cell's check says about the output it shows. Derived on every render
 * from the cell, so a new result, an edit or a changed expectation updates it
 * without anything being stored. `outdated`: the output no longer matches the
 * cell's SQL or the notebook parameters.
 */
export function getRowCountCheckState(
    check: RowCountCheck,
    {
        sql,
        result,
        error,
        isDisabled,
        outdated,
        partialInput,
    }: {
        sql: string;
        result?: QueryResult | null;
        error?: string;
        isDisabled?: boolean;
        outdated?: boolean;
        partialInput?: boolean;
    },
): RowCountCheckState {
    // A disabled cell keeps its last output, but no run can confirm it.
    if (isDisabled) return {status: 'disabled'};
    // An SQL error is not a failed check, even when an older result is kept.
    if (error) return {status: 'error'};
    if (!result) return {status: 'notRun'};
    if (outdated) return {status: 'outdated'};
    return evaluateRowCountCheck(check, result, sql, partialInput);
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** One line saying what the check found, shared by the cell and the run summary. */
export function describeRowCountCheck(
    t: Translate,
    check: RowCountCheck,
    state: RowCountCheckState,
): string {
    const expected =
        check.kind === 'zero'
            ? '0'
            : check.kind === 'atLeastOne'
              ? t('editor.notebook.rowCountCheck.expectedAtLeastOne')
              : String(check.count);
    switch (state.status) {
        case 'passed':
        case 'failed':
            return t(`editor.notebook.rowCountCheck.${state.status}`, {
                observed: state.partial ? `${state.observed}+` : state.observed,
                expected,
            });
        case 'inconclusive':
            return state.reason === 'partial'
                ? t('editor.notebook.rowCountCheck.partial', {observed: state.observed, expected})
                : t(`editor.notebook.rowCountCheck.${state.reason}`);
        default:
            return t(`editor.notebook.rowCountCheck.${state.status}`);
    }
}

/** Tone of a check state; the words, not the color, carry the outcome. */
export function rowCountCheckTone(state: RowCountCheckState): Tone {
    switch (state.status) {
        case 'passed':
            return 'success';
        case 'failed':
            return 'danger';
        case 'inconclusive':
        case 'outdated':
            return 'warning';
        default:
            return 'neutral';
    }
}
