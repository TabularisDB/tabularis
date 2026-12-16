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

const FLOW_CONTROL_ENDS = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);
// Words after which a MySQL body starts a new statement.
const STATEMENT_OPENERS = new Set(['BEGIN', 'THEN', 'ELSE', 'DO', 'REPEAT', 'LOOP']);

/** The upper-cased word after `position`, past whitespace and comments, or ''. */
function nextWord(source: string, position: number): string {
    let index = position;
    while (index < source.length) {
        if (/\s/.test(source[index])) index++;
        else if (source.startsWith('/*', index)) {
            const close = source.indexOf('*/', index + 2);
            index = close === -1 ? source.length : close + 2;
        } else if (source.startsWith('--', index) || source[index] === '#') {
            const newline = source.indexOf('\n', index);
            index = newline === -1 ? source.length : newline + 1;
        } else break;
    }
    WORD_RE.lastIndex = index;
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
    state: CompoundBodyState,
): void {
    const open = state.open;
    const atStart = state.atStatementStart;
    if (atStart) state.statementWord = word;
    // A block starts a statement, or is the body of
    // `DECLARE … HANDLER FOR SQLEXCEPTION BEGIN … END`.
    const opensBlock =
        atStart || (state.statementWord === 'DECLARE' && state.previous !== 'DECLARE');
    if (word === 'BEGIN' && opensBlock) open.push('BEGIN');
    // The CASE of `END CASE` closes a statement; it was opened at its start.
    else if (word === 'CASE' && state.previous !== 'END') {
        open.push(opensBlock ? 'CASE_STATEMENT' : 'CASE');
    } else if (word === 'END') {
        const next = nextWord(source, end);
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
        // `;` ends a statement and a label (`lbl:`, not `:=`) starts one.
        if (ch === ';' || (ch === ':' && source[position + 1] !== '=')) {
            state.atStatementStart = true;
        } else if (!/\s/.test(ch)) state.atStatementStart = false;
        return;
    }
    const before = position > 0 ? source[position - 1] : '';
    if (WORD_CHAR_RE.test(before)) return;
    WORD_RE.lastIndex = position;
    const match = WORD_RE.exec(source);
    if (!match) {
        state.atStatementStart = false;
        return;
    }
    // Field and variable names: `new.end`, `@end`, `@@autocommit`.
    if (before === '.' || before === '@') {
        state.previous = '';
        state.atStatementStart = false;
        return;
    }

    const word = match[0].toUpperCase();
    if (state.leading.length < LEADING_WORDS) state.leading.push(word);

    if (state.inBody && state.open.length > 0) {
        onRoutineBodyWord(source, position + word.length, word, state);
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
