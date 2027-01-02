// Statement bodies whose `;` belong to the statement: SQLite's
// `CREATE TRIGGER … BEGIN … END`, PostgreSQL's SQL-standard
// `BEGIN ATOMIC … END` function and procedure bodies, and MySQL stored
// program bodies. The splitter feeds it every word and punctuation character
// outside strings and comments. The SQLite and PostgreSQL bodies do not nest,
// but both may hold `CASE … END` expressions, so those are counted and their
// END does not close the body. A MySQL body nests `BEGIN … END` blocks and
// `CASE … END CASE` statements, closes its other flow control with `END IF`,
// `END LOOP` (including MariaDB Oracle-mode `FOR`/`WHILE … LOOP`), `END WHILE`,
// `END REPEAT` and `END FOR`, and may use `begin` and `end` as column names.

import type {DialectOptions} from './index';
import {scanComment, scanToken} from './tokenizer';

type RoutineHeaderPhase =
    | ''
    | 'CREATE_HEAD'
    | 'PROC_PARAMS'
    | 'FUNC_PARAMS'
    | 'FUNC_EXPECT_RETURNS'
    | 'FUNC_RETURNS_HEAD'
    | 'FUNC_RETURNS_TAIL'
    | 'FUNC_RETURNS_ARG'
    | 'TRIGGER_HEAD'
    | 'TRIGGER_ORDER_OR_BODY'
    | 'TRIGGER_ORDER_NAME'
    | 'EVENT_HEAD'
    | 'EVENT_BODY_WAIT'
    | 'BODY_OPTIONS'
    | 'BODY_START'
    | 'SINGLE_BODY';

type DefinerStep = '' | 'EXPECT_EQ' | 'EXPECT_USER' | 'AFTER_USER' | 'EXPECT_HOST';

type HeaderSubstep =
    | ''
    | 'FOR'
    | 'EACH'
    | 'ON'
    | 'EXPECT_SQL'
    | 'EXPECT_DETERMINISTIC'
    | 'EXPECT_SQL_DATA'
    | 'EXPECT_DATA'
    | 'EXPECT_SECURITY'
    | 'EXPECT_SECURITY_WHO';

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
     * Open constructs of a MySQL body, innermost last: `BEGIN` blocks,
     * compound control statements (`CASE_STATEMENT`, `IF`, `LOOP`, `WHILE`,
     * `REPEAT`, `FOR`), and `CASE … END` expressions (`CASE`). Empty for the
     * other bodies.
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
    /** Where a MySQL stored-program header is on its way to the body start. */
    routineHeader: RoutineHeaderPhase;
    /** Progress within a `DEFINER = user@host` clause in `CREATE_HEAD`. */
    definer: DefinerStep;
    /** Progress within multi-word MySQL header clauses (`FOR EACH ROW`, etc.). */
    headerSubstep: HeaderSubstep;
    /** Whether the parameter list `(...)` of a MySQL routine has opened. */
    seenParamsParen: boolean;
    /** End offset before an optional quoted/unquoted header argument. */
    expectEnd: number;
    /** End offset (closing marker) of the executable comment currently being scanned, or -1. */
    execCommentEnd: number;
    /** `execCommentEnd` active when `dotEnd` was recorded. */
    dotCommentEnd: number;
    /** `execCommentEnd` active when `expectEnd` was recorded. */
    expectCommentEnd: number;
    /** `execCommentEnd` active when `handlerEnd` was recorded. */
    handlerCommentEnd: number;
}

// Enough for `CREATE [TEMP | TEMPORARY] TRIGGER` and `CREATE [OR REPLACE] FUNCTION`.
const LEADING_WORDS = 10;
const WORD_RE = /[\p{L}_$][\p{L}\p{N}\p{M}_$]*/uy;
const WORD_CHAR_RE = /[\p{L}\p{N}\p{M}_$]/u;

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
        routineHeader: '',
        definer: '',
        headerSubstep: '',
        seenParamsParen: false,
        expectEnd: 0,
        execCommentEnd: -1,
        dotCommentEnd: -1,
        expectCommentEnd: -1,
        handlerCommentEnd: -1,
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
    state.routineHeader = '';
    state.definer = '';
    state.headerSubstep = '';
    state.seenParamsParen = false;
    state.expectEnd = 0;
    state.execCommentEnd = -1;
    state.dotCommentEnd = -1;
    state.expectCommentEnd = -1;
    state.handlerCommentEnd = -1;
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

// Words that can continue a `CREATE FUNCTION … RETURNS <type>` clause after its
// leading type keyword (`DOUBLE PRECISION`, `INT UNSIGNED ZEROFILL`, etc.).
const RETURN_TYPE_CONTINUATIONS = new Set([
    'PRECISION',
    'VARBINARY',
    'VARCHAR',
    'VARCHARACTER',
    'CHAR',
    'CHARACTER',
    'VARYING',
    'BYTE',
    'INT',
    'INTEGER',
    'SIGNED',
    'UNSIGNED',
    'ZEROFILL',
    'BINARY',
    'ASCII',
    'UNICODE',
    'TYPE',
    'ROWTYPE',
]);
const FLOW_CONTROL_ENDS = new Set(['IF', 'LOOP', 'WHILE', 'REPEAT', 'FOR']);
const COMPOUND_STATEMENT_OPENERS = new Set([
    'BEGIN',
    'CASE',
    'IF',
    'LOOP',
    'WHILE',
    'REPEAT',
    'FOR',
]);
// Words after which a MySQL body starts a new statement.
const STATEMENT_OPENERS = new Set(['BEGIN', 'THEN', 'ELSE', 'DO', 'REPEAT', 'LOOP']);

interface TriviaSkipResult {
    readonly index: number;
    readonly commentEnd: number;
}

function isWordCharAt(source: string, index: number): boolean {
    const code = source.charCodeAt(index);
    if (code < 0xd800 || code > 0xdfff) {
        return WORD_CHAR_RE.test(source[index]);
    }
    let start = index;
    if (code >= 0xdc00 && index > 0) {
        const prev = source.charCodeAt(index - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) start = index - 1;
    }
    const codePoint = source.codePointAt(start);
    return codePoint !== undefined && WORD_CHAR_RE.test(String.fromCodePoint(codePoint));
}

function skipExecCommentOpen(source: string, index: number, options: DialectOptions): number {
    if (
        !options.executableComments ||
        !options.blockComments ||
        source[index] !== '/' ||
        source[index + 1] !== '*' ||
        source[index + 2] !== '!'
    ) {
        return index;
    }
    let next = index + 3;
    while (next < source.length) {
        const code = source.charCodeAt(next);
        if (code < 0x30 || code > 0x39) break;
        next++;
    }
    return next - (index + 3) >= 5 ? next : index + 3;
}

/**
 * The index of the next code after `position`, stepping through whitespace,
 * comments, and executable-comment boundaries (`/*!digits ... *\/`).
 */
function skipTriviaState(
    source: string,
    position: number,
    options: DialectOptions,
    execCommentEnd = -1,
    skipVersionGated = false,
): TriviaSkipResult {
    let index = position;
    let commentEnd = execCommentEnd;
    while (index < source.length) {
        if (/\s/.test(source[index])) {
            index++;
            continue;
        }
        if (
            commentEnd >= 0 &&
            index === commentEnd &&
            source[index] === '*' &&
            source[index + 1] === '/'
        ) {
            index += 2;
            commentEnd = -1;
            continue;
        }
        // The tokenizer's rules: `END--1` is a subtraction, not a comment.
        const comment = scanComment(source, index, options);
        if (comment !== null) {
            if (comment.kind !== 'data') {
                index += comment.length;
                continue;
            }
            const afterExecOpen = skipExecCommentOpen(source, index, options);
            if (afterExecOpen > index) {
                if (skipVersionGated && afterExecOpen > index + 3) {
                    index += comment.length;
                    continue;
                }
                const end = index + comment.length;
                const hasClose =
                    end >= index + 5 && source[end - 2] === '*' && source[end - 1] === '/';
                commentEnd = hasClose ? end - 2 : -1;
                index = afterExecOpen;
                continue;
            }
        }
        break;
    }
    return {index, commentEnd};
}

/** The index of the next code after `position`, past whitespace and comments. */
function skipTrivia(
    source: string,
    position: number,
    options: DialectOptions,
    execCommentEnd = -1,
    skipVersionGated = false,
): number {
    return skipTriviaState(source, position, options, execCommentEnd, skipVersionGated).index;
}

/** The `.` at `position` ends a number (`1.`), not a qualifier. */
function isAfterNumber(source: string, position: number, minPosition = 0): boolean {
    let start = position;
    while (start > minPosition && isWordCharAt(source, start - 1)) start--;
    return start < position && /[0-9]/.test(source[start]);
}

/** The upper-cased word after `position`, past whitespace and comments, or ''. */
function nextWord(
    source: string,
    position: number,
    options: DialectOptions,
    execCommentEnd = -1,
    skipVersionGated = false,
): string {
    WORD_RE.lastIndex = skipTrivia(source, position, options, execCommentEnd, skipVersionGated);
    const match = WORD_RE.exec(source);
    return match ? match[0].toUpperCase() : '';
}

function isLabelColon(
    source: string,
    end: number,
    options: DialectOptions,
    execCommentEnd = -1,
): boolean {
    const next = skipTrivia(source, end, options, execCommentEnd);
    return source[next] === ':' && source[next + 1] !== '=';
}

function cloneCompoundBodyState(state: CompoundBodyState): CompoundBodyState {
    return {
        ...state,
        leading: [...state.leading],
        open: [...state.open],
    };
}

function restoreCompoundBodyState(target: CompoundBodyState, snapshot: CompoundBodyState): void {
    target.leading.length = 0;
    target.leading.push(...snapshot.leading);
    target.previous = snapshot.previous;
    target.parenDepth = snapshot.parenDepth;
    target.inBody = snapshot.inBody;
    target.caseDepth = snapshot.caseDepth;
    target.open.length = 0;
    target.open.push(...snapshot.open);
    target.atStatementStart = snapshot.atStatementStart;
    target.statementWord = snapshot.statementWord;
    target.handler = snapshot.handler;
    target.handlerEnd = snapshot.handlerEnd;
    target.dotEnd = snapshot.dotEnd;
    target.routineHeader = snapshot.routineHeader;
    target.definer = snapshot.definer;
    target.headerSubstep = snapshot.headerSubstep;
    target.seenParamsParen = snapshot.seenParamsParen;
    target.expectEnd = snapshot.expectEnd;
    target.execCommentEnd = snapshot.execCommentEnd;
    target.dotCommentEnd = snapshot.dotCommentEnd;
    target.expectCommentEnd = snapshot.expectCommentEnd;
    target.handlerCommentEnd = snapshot.handlerCommentEnd;
}

function openRoutineBody(state: CompoundBodyState, opener: string): void {
    state.inBody = true;
    state.caseDepth = 0;
    state.open.length = 0;
    state.open.push(opener === 'CASE' ? 'CASE_STATEMENT' : opener);
    state.statementWord = opener;
    state.atStatementStart = STATEMENT_OPENERS.has(opener);
    state.routineHeader = '';
}

function onCreateHeadWord(
    source: string,
    position: number,
    word: string,
    options: DialectOptions,
    state: CompoundBodyState,
): void {
    if (state.definer === 'EXPECT_USER') {
        const isUser =
            skipTrivia(source, state.expectEnd, options, state.expectCommentEnd) === position;
        if (isUser) {
            state.definer = 'AFTER_USER';
            return;
        }
        state.definer = '';
    } else if (state.definer === 'EXPECT_HOST') {
        const isHost =
            skipTrivia(source, state.expectEnd, options, state.expectCommentEnd) === position;
        state.definer = '';
        if (isHost) return;
    } else {
        state.definer = '';
    }
    if (word === 'DEFINER') {
        state.definer = 'EXPECT_EQ';
    } else if (word === 'PROCEDURE') {
        state.routineHeader = 'PROC_PARAMS';
        state.seenParamsParen = false;
    } else if (word === 'FUNCTION') {
        state.routineHeader = 'FUNC_PARAMS';
        state.seenParamsParen = false;
    } else if (word === 'TRIGGER') {
        state.routineHeader = 'TRIGGER_HEAD';
        state.headerSubstep = '';
    } else if (word === 'EVENT') {
        state.routineHeader = 'EVENT_HEAD';
        state.headerSubstep = '';
    } else if (OTHER_OBJECTS.has(word)) {
        state.routineHeader = '';
    }
}

function advanceTriggerHead(word: string, state: CompoundBodyState): void {
    if (state.headerSubstep === 'FOR' && word === 'EACH') {
        state.headerSubstep = 'EACH';
    } else if (state.headerSubstep === 'EACH' && word === 'ROW') {
        state.routineHeader = 'TRIGGER_ORDER_OR_BODY';
        state.headerSubstep = '';
    } else {
        state.headerSubstep = word === 'FOR' ? 'FOR' : '';
    }
}

function advanceBodyOption(word: string, state: CompoundBodyState): boolean {
    switch (state.headerSubstep) {
        case 'EXPECT_SQL':
            state.headerSubstep = '';
            return word === 'SQL';
        case 'EXPECT_DETERMINISTIC':
            state.headerSubstep = '';
            return word === 'DETERMINISTIC';
        case 'EXPECT_SQL_DATA':
            if (word === 'SQL') {
                state.headerSubstep = 'EXPECT_DATA';
                return true;
            }
            state.headerSubstep = '';
            return false;
        case 'EXPECT_DATA':
            state.headerSubstep = '';
            return word === 'DATA';
        case 'EXPECT_SECURITY':
            if (word === 'SECURITY') {
                state.headerSubstep = 'EXPECT_SECURITY_WHO';
                return true;
            }
            state.headerSubstep = '';
            return false;
        case 'EXPECT_SECURITY_WHO':
            state.headerSubstep = '';
            return word === 'DEFINER' || word === 'INVOKER';
        default:
            state.headerSubstep = '';
            return false;
    }
}

function consumeBodyOptionStart(word: string, state: CompoundBodyState): boolean {
    if (word === 'COMMENT' || word === 'DETERMINISTIC') return true;
    if (word === 'LANGUAGE' || word === 'CONTAINS' || word === 'NO') {
        state.headerSubstep = 'EXPECT_SQL';
        return true;
    }
    if (word === 'NOT') {
        state.headerSubstep = 'EXPECT_DETERMINISTIC';
        return true;
    }
    if (word === 'READS' || word === 'MODIFIES') {
        state.headerSubstep = 'EXPECT_SQL_DATA';
        return true;
    }
    if (word === 'SQL') {
        state.headerSubstep = 'EXPECT_SECURITY';
        return true;
    }
    return false;
}

/**
 * Tracks a MySQL stored program header until its body starts. Only a `BEGIN`
 * right at body start (after optional `label:`) opens a compound body; any
 * other body-start word marks a single-statement body so later identifiers
 * named `begin` are ignored.
 */
function onRoutineHeaderWord(
    source: string,
    position: number,
    end: number,
    word: string,
    options: DialectOptions,
    state: CompoundBodyState,
): void {
    if (state.routineHeader === '') {
        if (state.leading.length === 1 && word === 'CREATE') {
            state.routineHeader = 'CREATE_HEAD';
            state.definer = '';
            state.headerSubstep = '';
            state.seenParamsParen = false;
        }
        return;
    }
    if (state.routineHeader === 'SINGLE_BODY') return;
    if (state.routineHeader === 'CREATE_HEAD') {
        onCreateHeadWord(source, position, word, options, state);
        return;
    }
    if (state.routineHeader === 'PROC_PARAMS') {
        if (!state.seenParamsParen && (word === 'AS' || word === 'IS')) {
            state.routineHeader = 'BODY_START';
        }
        return;
    }
    if (state.routineHeader === 'FUNC_PARAMS') {
        if (!state.seenParamsParen && (word === 'RETURNS' || word === 'RETURN')) {
            state.routineHeader = 'FUNC_RETURNS_HEAD';
        }
        return;
    }
    if (state.routineHeader === 'FUNC_EXPECT_RETURNS') {
        state.routineHeader = word === 'RETURNS' || word === 'RETURN' ? 'FUNC_RETURNS_HEAD' : '';
        return;
    }
    if (state.routineHeader === 'FUNC_RETURNS_HEAD') {
        state.routineHeader = 'FUNC_RETURNS_TAIL';
        return;
    }
    if (state.routineHeader === 'FUNC_RETURNS_ARG') {
        const isArg =
            skipTrivia(source, state.expectEnd, options, state.expectCommentEnd) === position;
        state.routineHeader = 'FUNC_RETURNS_TAIL';
        if (isArg) return;
    }
    if (state.routineHeader === 'FUNC_RETURNS_TAIL') {
        if (
            word === 'CHARSET' ||
            word === 'COLLATE' ||
            (word === 'SET' && (state.previous === 'CHARACTER' || state.previous === 'CHAR')) ||
            (word === 'OF' && state.previous === 'TYPE')
        ) {
            state.routineHeader = 'FUNC_RETURNS_ARG';
            state.expectEnd = end;
            state.expectCommentEnd = state.execCommentEnd;
            return;
        }
        if (word === 'COMPRESSED') {
            const next = skipTriviaState(source, end, options, state.execCommentEnd);
            if (source[next.index] === '=') {
                state.routineHeader = 'FUNC_RETURNS_ARG';
                state.expectEnd = next.index + 1;
                state.expectCommentEnd = next.commentEnd;
            }
            return;
        }
        if (RETURN_TYPE_CONTINUATIONS.has(word)) return;
        state.routineHeader = 'BODY_OPTIONS';
        state.headerSubstep = '';
    }
    if (state.routineHeader === 'TRIGGER_HEAD') {
        advanceTriggerHead(word, state);
        return;
    }
    if (state.routineHeader === 'TRIGGER_ORDER_OR_BODY') {
        if (word === 'FOLLOWS' || word === 'PRECEDES') {
            state.routineHeader = 'TRIGGER_ORDER_NAME';
            state.expectEnd = end;
            state.expectCommentEnd = state.execCommentEnd;
            return;
        }
        state.routineHeader = 'BODY_START';
    }
    if (state.routineHeader === 'TRIGGER_ORDER_NAME') {
        const isName =
            skipTrivia(source, state.expectEnd, options, state.expectCommentEnd) === position;
        state.routineHeader = 'BODY_START';
        if (isName) return;
    }
    if (state.routineHeader === 'EVENT_HEAD') {
        if (state.headerSubstep === 'ON' && word === 'SCHEDULE') {
            state.routineHeader = 'EVENT_BODY_WAIT';
            state.headerSubstep = '';
        } else {
            state.headerSubstep = word === 'ON' ? 'ON' : '';
        }
        return;
    }
    if (state.routineHeader === 'EVENT_BODY_WAIT') {
        if (word === 'DO') {
            state.routineHeader = 'BODY_START';
            state.headerSubstep = '';
        }
        return;
    }
    if (state.routineHeader === 'BODY_OPTIONS') {
        if (advanceBodyOption(word, state)) return;
        if (isLabelColon(source, end, options, state.execCommentEnd)) {
            state.routineHeader = 'BODY_START';
            return;
        }
        if (word === 'AS' || word === 'IS') {
            state.routineHeader = 'BODY_START';
            return;
        }
        if (consumeBodyOptionStart(word, state)) return;
        state.routineHeader = 'BODY_START';
    }
    if (state.routineHeader === 'BODY_START') {
        if (isLabelColon(source, end, options, state.execCommentEnd)) return;
        if (COMPOUND_STATEMENT_OPENERS.has(word)) openRoutineBody(state, word);
        else state.routineHeader = 'SINGLE_BODY';
    }
}

function onRoutineHeaderPunctuation(ch: string, position: number, state: CompoundBodyState): void {
    if (ch === '(') {
        if (
            state.parenDepth === 0 &&
            (state.routineHeader === 'PROC_PARAMS' || state.routineHeader === 'FUNC_PARAMS')
        ) {
            state.seenParamsParen = true;
        }
        if (state.routineHeader === 'CREATE_HEAD' && state.definer === 'EXPECT_EQ') {
            state.definer = '';
        }
        return;
    }
    if (ch === ')') {
        if (state.parenDepth === 0 && state.seenParamsParen) {
            state.seenParamsParen = false;
            state.routineHeader =
                state.routineHeader === 'PROC_PARAMS' ? 'BODY_OPTIONS' : 'FUNC_EXPECT_RETURNS';
            state.headerSubstep = '';
        }
        return;
    }
    if (state.routineHeader !== 'CREATE_HEAD') return;
    if (state.definer === 'EXPECT_EQ') {
        if (ch === '=') {
            state.definer = 'EXPECT_USER';
            state.expectEnd = position + 1;
            state.expectCommentEnd = state.execCommentEnd;
        } else {
            state.definer = '';
        }
    } else if ((state.definer === 'EXPECT_USER' || state.definer === 'AFTER_USER') && ch === '@') {
        state.definer = 'EXPECT_HOST';
        state.expectEnd = position + 1;
        state.expectCommentEnd = state.execCommentEnd;
    }
}

/**
 * One word inside a MySQL stored program body. A block opens or ends only at
 * the start of a statement; elsewhere `begin` and `end` are names
 * (`SELECT start, end FROM shifts`).
 */
function onRoutineBodyWord(
    source: string,
    position: number,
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
        skipTrivia(source, state.handlerEnd, options, state.handlerCommentEnd, true) !== position
    ) {
        state.handler = 'AFTER';
    }
    if (state.handler === 'CONDITION') {
        if (word === 'SQLSTATE') state.handler = 'SQLSTATE';
        else if (word !== 'NOT') state.handler = 'AFTER';
        state.handlerEnd = end;
        state.handlerCommentEnd = state.execCommentEnd;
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
        state.handlerCommentEnd = state.execCommentEnd;
    } else if (
        atStart &&
        COMPOUND_STATEMENT_OPENERS.has(word) &&
        !isLabelColon(source, end, options, state.execCommentEnd)
    ) {
        open.push(word === 'CASE' ? 'CASE_STATEMENT' : word);
    } else if (word === 'CASE' && state.previous !== 'END') {
        open.push('CASE');
    } else if (word === 'END') {
        const next = nextWord(source, end, options, state.execCommentEnd, true);
        const innermost = open[open.length - 1];
        if (innermost === 'CASE') {
            if (next !== 'CASE') open.pop();
        } else if (innermost === 'CASE_STATEMENT') {
            if (next === 'CASE') {
                open.pop();
                if (open.length === 0) state.inBody = false;
            }
        } else if (innermost === 'BEGIN') {
            if (atStart && next !== 'CASE' && !FLOW_CONTROL_ENDS.has(next)) {
                open.pop();
                if (open.length === 0) state.inBody = false;
            }
        } else if (
            innermost !== undefined &&
            FLOW_CONTROL_ENDS.has(innermost) &&
            (next === innermost ||
                (next === 'LOOP' && (innermost === 'FOR' || innermost === 'WHILE'))) &&
            (innermost === 'REPEAT' || atStart)
        ) {
            open.pop();
            if (open.length === 0) state.inBody = false;
        }
    }
}

function onExecutableComment(
    source: string,
    position: number,
    innerStart: number,
    options: DialectOptions,
    state: CompoundBodyState,
): void {
    const hasVersionGate = innerStart > position + 3;
    if (hasVersionGate && state.inBody) return;
    const comment = scanComment(source, position, options);
    if (!comment) return;
    const commentEnd = position + comment.length;
    const hasClose =
        commentEnd >= position + 5 &&
        source[commentEnd - 2] === '*' &&
        source[commentEnd - 1] === '/';
    const innerEnd = hasClose ? commentEnd - 2 : commentEnd;
    const snapshot = hasVersionGate ? cloneCompoundBodyState(state) : null;
    const prevCommentEnd = state.execCommentEnd;
    state.execCommentEnd = hasClose ? innerEnd : -1;
    const innerState = {delimiter: '', lineLeading: false};
    let pos = innerStart;
    while (pos < innerEnd) {
        const token = scanToken(source, pos, options, innerState);
        if (token === null) break;
        if (token.kind === 'data') {
            processBodyCharacter(source, pos, innerStart, options, state);
        }
        pos += token.length;
    }
    state.execCommentEnd = prevCommentEnd;
    if (snapshot !== null && (state.inBody || state.parenDepth !== snapshot.parenDepth)) {
        restoreCompoundBodyState(state, snapshot);
    }
}

function processBodyCharacter(
    source: string,
    position: number,
    minPosition: number,
    options: DialectOptions,
    state: CompoundBodyState,
): void {
    const ch = source[position];
    // Punctuation separates words: `begin, atomic` is not BEGIN ATOMIC.
    if (!isWordCharAt(source, position)) {
        if (ch === '(') {
            if (options.routineBodies && !state.inBody) {
                onRoutineHeaderPunctuation(ch, position, state);
            }
            state.parenDepth++;
        } else if (ch === ')') {
            state.parenDepth = Math.max(0, state.parenDepth - 1);
            if (options.routineBodies && !state.inBody) {
                onRoutineHeaderPunctuation(ch, position, state);
            }
        } else if (options.routineBodies && !state.inBody && !/\s/.test(ch)) {
            onRoutineHeaderPunctuation(ch, position, state);
        }
        state.previous = '';
        if (/\s/.test(ch)) return;
        if (ch === '.') {
            state.dotEnd = isAfterNumber(source, position, minPosition) ? -1 : position + 1;
            state.dotCommentEnd = state.dotEnd >= 0 ? state.execCommentEnd : -1;
        }
        // `;` ends a statement and a label (`lbl:`, not `:=`) starts one.
        if (ch === ';' || (ch === ':' && source[position + 1] !== '=')) {
            state.atStatementStart = true;
        } else state.atStatementStart = false;
        // `HANDLER FOR SQLSTATE '23000', SQLWARNING`: another condition follows.
        if (ch === ',' && state.handler !== '') {
            state.handler = 'CONDITION';
            state.handlerEnd = position + 1;
            state.handlerCommentEnd = state.execCommentEnd;
        }
        return;
    }
    const before = position > minPosition ? source[position - 1] : '';
    if (position > minPosition && isWordCharAt(source, position - 1)) return;
    WORD_RE.lastIndex = position;
    const match = WORD_RE.exec(source);
    if (!match) {
        // A number, such as the MySQL error code of `HANDLER FOR 1062`.
        if (state.handler === 'CONDITION') state.handler = 'AFTER';
        state.atStatementStart = false;
        return;
    }
    // Field and variable names: `new.end`, `t . case`, `@end`, `@@autocommit`.
    const afterDot =
        state.dotEnd >= 0 &&
        skipTrivia(source, state.dotEnd, options, state.dotCommentEnd, state.inBody) === position;
    if (before === '@' || afterDot) {
        state.previous = '';
        state.atStatementStart = false;
        return;
    }

    const end = position + match[0].length;
    const word = match[0].toUpperCase();
    if (state.leading.length < LEADING_WORDS) state.leading.push(word);

    if (state.inBody && state.open.length > 0) {
        onRoutineBodyWord(source, position, end, word, options, state);
        // The THEN and ELSE of a CASE expression are followed by a value.
        state.atStatementStart =
            STATEMENT_OPENERS.has(word) &&
            !(
                (word === 'THEN' || word === 'ELSE') &&
                state.open[state.open.length - 1] === 'CASE'
            ) &&
            !(word === 'DO' && state.statementWord === 'DO') &&
            !(word === 'LOOP' && state.previous === 'END' && state.statementWord === 'END') &&
            !(word === 'REPEAT' && state.previous === 'END');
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
    } else if (options.routineBodies && state.parenDepth === 0) {
        onRoutineHeaderWord(source, position, end, word, options, state);
    }
    state.previous = word;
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
    const afterExecOpen = skipExecCommentOpen(source, position, options);
    if (afterExecOpen > position) {
        onExecutableComment(source, position, afterExecOpen, options, state);
        return;
    }
    processBodyCharacter(source, position, 0, options, state);
}
