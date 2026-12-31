import type {Statement} from './index';
import {stripLeadingComments, type LeadingCommentOptions} from './classify';

/**
 * Resolves which statement a cursor offset falls inside. An offset in the
 * gap between two statements (delimiter/whitespace/comment) resolves to the
 * preceding statement, matching TablePlus/DataGrip's "run statement at
 * cursor" behavior. An offset before the first statement's start (leading
 * comment or blank lines) resolves to the first statement, so every offset
 * in a non-empty buffer maps to a statement — the cursor-statement
 * highlight, the Run button label and the run/explain actions all rely on
 * this resolution being total. Only an empty statement list returns
 * undefined.
 */
export function findStatementAtOffset<T extends Pick<Statement, 'range'>>(
    statements: readonly T[],
    offset: number,
): T | undefined {
    if (statements.length === 0) {
        return undefined;
    }
    let result = statements[0];
    for (const statement of statements) {
        if (offset < statement.range.start) break;
        result = statement;
    }
    return result;
}

/**
 * Where "run statement and move to next" puts the cursor: the offset of the
 * first code token of the statement after the one `offset` resolves to (with
 * the same resolution as `findStatementAtOffset`). A statement's range can
 * open with its own comments, so those are skipped too. Returns undefined on
 * the last statement, where the cursor stays put. Pass the dialect's options
 * so `#` counts as a comment only where the dialect lexes it as one.
 */
export function findNextStatementStart(
    sql: string,
    statements: readonly Statement[],
    offset: number,
    options: LeadingCommentOptions = {},
): number | undefined {
    const current = findStatementAtOffset(statements, offset);
    if (!current) return undefined;
    const next = statements[statements.indexOf(current) + 1];
    if (!next) return undefined;
    const {start, end} = next.range;
    const code = stripLeadingComments(sql.slice(start, end), options);
    return code ? end - code.length : start;
}
