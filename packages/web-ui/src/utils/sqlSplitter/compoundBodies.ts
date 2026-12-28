// Statement bodies whose `;` belong to the statement: SQLite's
// `CREATE TRIGGER … BEGIN … END`, PostgreSQL's SQL-standard
// `BEGIN ATOMIC … END` function and procedure bodies, and MySQL stored
// program bodies. The splitter feeds it every word and punctuation character
// outside strings and comments. The SQLite and PostgreSQL bodies do not nest,
// but both may hold `CASE … END` expressions, so those are counted and their
// END does not close the body. A MySQL body nests `BEGIN … END` blocks and
// `CASE … END CASE` statements, closes its other flow control with `END IF`,
// `END LOOP`, `END WHILE` and `END REPEAT`, and may use `begin` and `end` as
// column names.

import type {DialectOptions} from './index';
import {scanComment} from './tokenizer';

export interface CompoundBodyState {
    /** The first words of the current statement, upper-cased. */
    readonly leading: string[];
    /** The previous word, upper-cased (`BEGIN` before `ATOMIC`). */
    previous: string;
    /** Open parentheses: a body opens outside them, after the routine header. */
    parenDepth: number;
    inBody: boolean;
    caseDepth: number;
    /**
     * Open constructs of a MySQL body, innermost last: `BEGIN` blocks, `CASE`
     * statements (`CASE_STATEMENT`) and `CASE … END` expressions (`CASE`).
     * Empty for the other bodies.
     */
    readonly open: string[];
    /** A MySQL body is at the start of a statement, where a block can open or end. */
    atStatementStart: boolean;
    /** The first word of the current statement in a MySQL body. */
    statementWord: string;
    /**
     * Where a MySQL `DECLARE … HANDLER FOR` statement is: reading its
     * conditions (`CONDITION`), after `SQLSTATE` (`SQLSTATE`), or after a
     * condition, where the handler's own statement may start (`AFTER`).
     */
    handler: '' | 'CONDITION' | 'SQLSTATE' | 'AFTER';
    /** Where the last handler condition word, `FOR` or `,` ended. */
    handlerEnd: number;
    /** Where the last `.` outside strings and comments ended, or -1. */
    dotEnd: number;
}

// Enough for `CREATE OR REPLACE DEFINER = user@host AGGREGATE FUNCTION`.
const LEADING_WORDS = 10;
const WORD_RE = /[A-Za-z_][A-Za-z0-9_$]*/y;
const WORD_CHAR_RE = /[A-Za-z0-9_$]/;

export function createCompoundBodyState(): CompoundBodyState {
    return {
        leading: [],
        previous: '',
        parenDepth: 0,
        inBody: false,
        caseDepth: 0,
        open: [],
        atStatementStart: false,
        statementWord: '',
        handler: '',
        handlerEnd: 0,
        dotEnd: -1,
    };
}

/** True while a `;` belongs to an open body. */
export function isInsideBody(state: CompoundBodyState): boolean {
    return state.inBody;
}

/** Reset after a top-level statement boundary. */
export function resetCompoundBodyState(state: CompoundBodyState): void {
    state.leading.length = 0;
    state.previous = '';
    state.parenDepth = 0;
    state.inBody = false;
    state.caseDepth = 0;
    state.open.length = 0;
    state.atStatementStart = false;
    state.statementWord = '';
    state.handler = '';
    state.handlerEnd = 0;
    state.dotEnd = -1;
}

/** `CREATE [TEMP | TEMPORARY] TRIGGER`. */
function isCreateTrigger(leading: ReadonlyArray<string>): boolean {
    if (leading[0] !== 'CREATE') return false;
    const next = leading[1] === 'TEMP' || leading[1] === 'TEMPORARY' ? leading[2] : leading[1];
    return next === 'TRIGGER';
}

/**
 * `CREATE [OR REPLACE] FUNCTION | PROCEDURE`. Only routines have a BEGIN ATOMIC
 * body; elsewhere `begin atomic` is a column and its alias
 * (`CREATE VIEW v AS SELECT begin atomic FROM t`).
 */
function isCreateRoutine(leading: ReadonlyArray<string>): boolean {
    if (leading[0] !== 'CREATE') return false;
    const next = leading[1] === 'OR' && leading[2] === 'REPLACE' ? leading[3] : leading[1];
    return next === 'FUNCTION' || next === 'PROCEDURE';
}

const STORED_PROGRAMS = new Set(['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT']);
// Words after CREATE that name another kind of object.
const OTHER_OBJECTS = new Set([
    'TABLE',
    'VIEW',
    'INDEX',
    'DATABASE',
    'SCHEMA',
    'USER',
    'ROLE',
    'SERVER',
]);

/**
 * MySQL `CREATE [DEFINER = …] PROCEDURE | FUNCTION | TRIGGER | EVENT`, with
 * MariaDB's `OR REPLACE` and `AGGREGATE`.
 */
function isCreateStoredProgram(leading: ReadonlyArray<string>): boolean {
    if (leading[0] !== 'CREATE') return false;
    for (let i = 1; i < leading.length; i++) {
        const word = leading[i];
        // The account of `DEFINER = user@host` is a name, not an object type.
        // A quoted account (`` `root`@`%` ``) is not a word, so nothing is skipped.
        if (word === 'DEFINER' && !STORED_PROGRAMS.has(leading[i + 1])) i++;
        else if (STORED_PROGRAMS.has(word)) return true;
        else if (OTHER_OBJECTS.has(word)) return false;
    }
    return false;
}

// Characters after a `begin` that is a value (`RETURN 1 + begin;`). '' is the end.
const OPERAND_FOLLOWERS = new Set([
    '',
    ';',
    ',',
    ')',
    '+',
    '-',
    '*',
    '/',
    '%',
    '=',
    '!',
    '<',
    '>',
    '|',
    '&',
    '^',
]);
const FLOW_CONTROL_ENDS = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);
// Words after which a MySQL body starts a new statement.
const STATEMENT_OPENERS = new Set(['BEGIN', 'THEN', 'ELSE', 'DO', 'REPEAT', 'LOOP']);

/** The index of the next code after `position`, past whitespace and comments. */
function skipTrivia(source: string, position: number, options: DialectOptions): number {
    let index = position;
    while (index < source.length) {
        if (/\s/.test(source[index])) {
            index++;
            continue;
        }
        // The tokenizer's rules: `END--1` is a subtraction, not a comment.
        const comment = scanComment(source, index, options);
        if (comment === null || comment.kind === 'data') break;
        index += comment.length;
    }
    return index;
}

/** The `.` at `position` ends a number (`1.`), not a qualifier. */
function isAfterNumber(source: string, position: number): boolean {
    let start = position;
    while (start > 0 && WORD_CHAR_RE.test(source[start - 1])) start--;
    return start < position && /[0-9]/.test(source[start]);
}

/** The code at `index` continues an expression; `/*!` is a MySQL executable comment. */
function followsOperand(source: string, index: number): boolean {
    const ch = source[index] ?? '';
    if (ch === '/' && source[index + 1] === '*') return false;
    return OPERAND_FOLLOWERS.has(ch);
}

/** The upper-cased word after `position`, past whitespace and comments, or ''. */
function nextWord(source: string, position: number, options: DialectOptions): string {
    WORD_RE.lastIndex = skipTrivia(source, position, options);
    const match = WORD_RE.exec(source);
    return match ? match[0].toUpperCase() : '';
}

/**
 * One word inside a MySQL stored program body. A block opens or ends only at
 * the start of a statement; elsewhere `begin` and `end` are names
 * (`SELECT start, end FROM shifts`).
 */
function onRoutineBodyWord(
    source: string,
    end: number,
    word: string,
    options: DialectOptions,
    state: CompoundBodyState,
): void {
    const open = state.open;
    // `DECLARE … HANDLER FOR SQLSTATE '23000', NOT FOUND BEGIN … END`: the
    // handler's own statement starts after its conditions.
    let atStart = state.atStatementStart;
    // A quoted condition name (`` FOR `my_cond` BEGIN ``) is not a word, but
    // it leaves code between the condition list and this word.
    if (
        state.handler === 'CONDITION' &&
        skipTrivia(source, state.handlerEnd, options) !== end - word.length
    ) {
        state.handler = 'AFTER';
    }
    if (state.handler === 'CONDITION') {
        if (word === 'SQLSTATE') state.handler = 'SQLSTATE';
        else if (word !== 'NOT') state.handler = 'AFTER';
        state.handlerEnd = end;
        return;
    }
    if (state.handler === 'SQLSTATE' && word === 'VALUE') return;
    if (state.handler !== '') {
        state.handler = '';
        atStart = true;
    }
    if (atStart) state.statementWord = word;
    if (word === 'FOR' && state.statementWord === 'DECLARE' && state.previous === 'HANDLER') {
        state.handler = 'CONDITION';
        state.handlerEnd = end;
    } else if (word === 'BEGIN' && atStart) open.push('BEGIN');
    // The CASE of `END CASE` closes a statement; it was opened at its start.
    else if (word === 'CASE' && state.previous !== 'END') {
        open.push(atStart ? 'CASE_STATEMENT' : 'CASE');
    } else if (word === 'END') {
        const next = nextWord(source, end, options);
        const innermost = open[open.length - 1];
        if (FLOW_CONTROL_ENDS.has(next)) return;
        if (next === 'CASE' ? innermost === 'CASE_STATEMENT' : innermost === 'CASE') {
            open.pop();
        } else if (next !== 'CASE' && innermost === 'BEGIN' && atStart) {
            open.pop();
            if (open.length === 0) state.inBody = false;
        }
    }
}

/**
 * Called on every code character outside strings and comments. Reads the
 * word starting at `position`, if any, and skips field names such as
 * `new.end`.
 */
export function onBodyCharacter(
    source: string,
    position: number,
    options: DialectOptions,
    state: CompoundBodyState,
): void {
    const ch = source[position];
    // Punctuation separates words: `begin, atomic` is not BEGIN ATOMIC.
    if (!WORD_CHAR_RE.test(ch)) {
        if (ch === '(') state.parenDepth++;
        else if (ch === ')') state.parenDepth = Math.max(0, state.parenDepth - 1);
        state.previous = '';
        if (/\s/.test(ch)) return;
        if (ch === '.') state.dotEnd = isAfterNumber(source, position) ? -1 : position + 1;
        // `;` ends a statement and a label (`lbl:`, not `:=`) starts one.
        if (ch === ';' || (ch === ':' && source[position + 1] !== '=')) {
            state.atStatementStart = true;
        } else state.atStatementStart = false;
        // `HANDLER FOR SQLSTATE '23000', SQLWARNING`: another condition follows.
        if (ch === ',' && state.handler !== '') {
            state.handler = 'CONDITION';
            state.handlerEnd = position + 1;
        }
        return;
    }
    const before = position > 0 ? source[position - 1] : '';
    if (WORD_CHAR_RE.test(before)) return;
    WORD_RE.lastIndex = position;
    const match = WORD_RE.exec(source);
    if (!match) {
        // A number, such as the MySQL error code of `HANDLER FOR 1062`.
        if (state.handler === 'CONDITION') state.handler = 'AFTER';
        state.atStatementStart = false;
        return;
    }
    // Field and variable names: `new.end`, `t . case`, `@end`, `@@autocommit`.
    const afterDot = state.dotEnd >= 0 && skipTrivia(source, state.dotEnd, options) === position;
    if (before === '@' || afterDot) {
        state.previous = '';
        state.atStatementStart = false;
        return;
    }

    const word = match[0].toUpperCase();
    if (state.leading.length < LEADING_WORDS) state.leading.push(word);

    if (state.inBody && state.open.length > 0) {
        onRoutineBodyWord(source, position + word.length, word, options, state);
        // The THEN and ELSE of a CASE expression are followed by a value.
        state.atStatementStart =
            STATEMENT_OPENERS.has(word) &&
            !((word === 'THEN' || word === 'ELSE') && state.open[state.open.length - 1] === 'CASE');
    } else if (state.inBody) {
        if (word === 'CASE') state.caseDepth++;
        else if (word === 'END') {
            if (state.caseDepth > 0) state.caseDepth--;
            else state.inBody = false;
        }
    } else if (
        state.parenDepth === 0 &&
        ((options.triggerBodies && word === 'BEGIN' && isCreateTrigger(state.leading)) ||
            (options.atomicBodies &&
                word === 'ATOMIC' &&
                state.previous === 'BEGIN' &&
                isCreateRoutine(state.leading)))
    ) {
        state.inBody = true;
        state.caseDepth = 0;
    } else if (
        options.routineBodies &&
        state.parenDepth === 0 &&
        word === 'BEGIN' &&
        // `RETURN begin;` returns a parameter: a body's BEGIN is followed by
        // its first statement or END, not by an operator or the end.
        state.previous !== 'RETURN' &&
        !followsOperand(source, skipTrivia(source, position + word.length, options)) &&
        isCreateStoredProgram(state.leading)
    ) {
        state.inBody = true;
        state.caseDepth = 0;
        state.open.length = 0;
        state.open.push('BEGIN');
        state.atStatementStart = true;
        state.previous = word;
        return;
    }
    state.previous = word;
}
