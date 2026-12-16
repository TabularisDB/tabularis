// Statement bodies whose `;` belong to the statement: SQLite's
// `CREATE TRIGGER … BEGIN … END`, PostgreSQL's SQL-standard
// `BEGIN ATOMIC … END` function and procedure bodies, and MySQL stored
// program bodies. The splitter feeds it every word and punctuation character
// outside strings and comments. The SQLite and PostgreSQL bodies do not nest,
// but both may hold `CASE … END` expressions, so those are counted and their
// END does not close the body. A MySQL body nests `BEGIN … END` blocks and
// closes its flow control with `END IF`, `END LOOP`, `END WHILE`,
// `END REPEAT` and `END CASE`.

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
    /** Open `BEGIN … END` blocks of a MySQL body; 0 for the other bodies. */
    blockDepth: number;
}

// Enough for `CREATE DEFINER = user@host PROCEDURE`.
const LEADING_WORDS = 6;
const WORD_RE = /[A-Za-z_][A-Za-z0-9_$]*/y;
const WORD_CHAR_RE = /[A-Za-z0-9_$]/;

export function createCompoundBodyState(): CompoundBodyState {
    return {
        leading: [],
        previous: '',
        parenDepth: 0,
        inBody: false,
        caseDepth: 0,
        blockDepth: 0,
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
    state.blockDepth = 0;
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
    for (const word of leading.slice(1)) {
        if (STORED_PROGRAMS.has(word)) return true;
        if (OTHER_OBJECTS.has(word)) return false;
    }
    return false;
}

const FLOW_CONTROL_ENDS = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT']);

/** The upper-cased word after `position`, past whitespace, or ''. */
function nextWord(source: string, position: number): string {
    let index = position;
    while (index < source.length && /\s/.test(source[index])) index++;
    WORD_RE.lastIndex = index;
    const match = WORD_RE.exec(source);
    return match ? match[0].toUpperCase() : '';
}

/** One word inside a MySQL stored program body. */
function onRoutineBodyWord(
    source: string,
    end: number,
    word: string,
    state: CompoundBodyState,
): void {
    if (word === 'BEGIN') state.blockDepth++;
    // The CASE of `END CASE` closes a statement; it was counted at its start.
    else if (word === 'CASE' && state.previous !== 'END') state.caseDepth++;
    else if (word === 'END') {
        const next = nextWord(source, end);
        if (FLOW_CONTROL_ENDS.has(next)) return;
        if (state.caseDepth > 0) state.caseDepth--;
        else if (next !== 'CASE' && --state.blockDepth === 0) state.inBody = false;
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
        return;
    }
    const before = position > 0 ? source[position - 1] : '';
    if (WORD_CHAR_RE.test(before)) return;
    WORD_RE.lastIndex = position;
    const match = WORD_RE.exec(source);
    if (!match) return;
    if (before === '.') {
        state.previous = '';
        return;
    }

    const word = match[0].toUpperCase();
    if (state.leading.length < LEADING_WORDS) state.leading.push(word);

    if (state.inBody && state.blockDepth > 0) {
        onRoutineBodyWord(source, position + word.length, word, state);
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
        state.blockDepth = 1;
    }
    state.previous = word;
}
