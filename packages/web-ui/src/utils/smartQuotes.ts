/** Curly quotes (macOS "Smart Quotes") in the filter and sort of a table. */

import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {usesQueryDocuments} from './driverCapabilities';

/**
 * Fold macOS "Smart Quotes" (curly ‘ ’ “ ”) back to straight ASCII quotes.
 * SQL engines only accept straight ' as a string delimiter, so a filter typed
 * as `status = 'x'` that the OS rewrote to `status = ‘x’` fails to parse
 * ("unterminated quoted string").
 */
export function normalizeSmartQuotes(s: string): string {
    return s.replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"');
}

type Quote = "'" | '"';

interface Literal {
    text: string;
    /** Index just after the literal in the source. */
    end: number;
}

/** The straight quote a straight or curly one stands for. */
function straightQuote(character: string | undefined): Quote | null {
    if (!character) return null;
    const straight = normalizeSmartQuotes(character);
    return straight === "'" || straight === '"' ? straight : null;
}

function unicodeEscape(character: string): string {
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/** Regular expressions on the server (PCRE) have no `\u`. */
function regexEscape(character: string): string {
    return `\\x{${character.charCodeAt(0).toString(16)}}`;
}

/** Whitespace that would not stay as it is: a run becomes one space on the way to the driver. */
function isFragileSpace(character: string, previous: string): boolean {
    return /\s/.test(character) && (character !== ' ' || previous === ' ');
}

/** A curly quote inside curly quotes ends the string only where a value or a key can end. */
function endsLiteral(source: string, index: number): boolean {
    return /^\s*(?:[,:}\])]|$)/.test(source.slice(index, index + 64));
}

function readString(source: string, start: number, quote: Quote): Literal | null {
    const isCurly = source[start] !== quote;
    let text: string = quote;
    let previous = '';
    for (let i = start + 1; i < source.length; i++) {
        const character = source[i];
        if (character === '\\' && i + 1 < source.length) {
            i++;
            text += straightQuote(source[i]) ? unicodeEscape(source[i]) : `\\${source[i]}`;
            previous = '';
            continue;
        }
        const isEnd = isCurly
            ? straightQuote(character) === quote && endsLiteral(source, i + 1)
            : character === quote;
        if (isEnd) return {text: text + quote, end: i + 1};
        const isCurlyQuote = straightQuote(character) !== null && !/['"]/.test(character);
        text +=
            isCurlyQuote || character === quote || isFragileSpace(character, previous)
                ? unicodeEscape(character)
                : character;
        previous = character;
    }
    return null;
}

/** The `x` option: `x` ignores whitespace outside classes, `xx` also spaces and tabs inside. */
type Extended = '' | 'x' | 'xx';

/** The `x` option inside a group such as `(?x)`, `(?-x:…)` or `(?^:…)`, and after it. */
function groupOptions(group: string, extended: Extended) {
    const match = /^\(\?(\^?)([a-zA-Z]*)(?:-([a-zA-Z]*))?([:)])/.exec(group);
    if (!match) return {inside: extended, after: extended};
    const [, reset, on, off = '', closer] = match;
    let inside = reset ? '' : extended;
    if (on.includes('x')) inside = on.includes('xx') ? 'xx' : 'x';
    if (off.includes('x')) inside = '';
    return {inside, after: closer === ')' ? inside : extended};
}

/** The source of a regex (PCRE syntax) with its quotes and fragile whitespace escaped. */
function escapeRegexBody(source: string, extendedByFlag: Extended): string {
    let extended = extendedByFlag;
    const extendedAfterGroup: Extended[] = [];
    // Between `\Q` and `\E` everything is literal, escapes included, so an escape goes outside.
    let isQuoted = false;
    // In a `(?#…)` comment `\Q` and escapes mean nothing.
    let inComment = false;
    let inClass = false;
    // Index of the `]` that belongs to the class instead of closing it: `[]a]`, `[[:alpha:]]`.
    let memberBracket = -1;
    let text = '';
    let previous = '';
    for (let i = 0; i < source.length; i++) {
        const isEscaped = source[i] === '\\' && !inComment && (!isQuoted || source[i + 1] === 'E');
        if (isEscaped) i++;
        let character = source[i];
        const isSyntax = !isEscaped && !isQuoted && !inComment;
        if (isSyntax && !inClass && extended && character === '#') {
            // Without its line break this comment would hide the rest: a space stands for it.
            const lineEnd = source.indexOf('\n', i);
            i = lineEnd === -1 ? source.length : lineEnd;
            character = ' ';
        }
        // Whitespace the `x` option ignores must not become a literal one.
        const isIgnored =
            isSyntax &&
            (inClass
                ? extended === 'xx' && /[ \t]/.test(character)
                : extended !== '' && /[\t-\r \u2028\u2029]/.test(character));
        // A backslash before a space already keeps it apart from the one before.
        const isFragile = !isIgnored && isFragileSpace(character, isEscaped ? '' : previous);
        if (straightQuote(character) || isFragile) {
            const escape = regexEscape(character);
            text += isQuoted ? `\\E${escape}\\Q` : escape;
        } else text += isEscaped ? `\\${character}` : character;
        previous = character;

        if (inComment) {
            inComment = character !== ')';
        } else if (isEscaped) {
            if (character === 'Q' || character === 'E') isQuoted = character === 'Q';
        } else if (isQuoted) {
            continue;
        } else if (inClass) {
            const posixName = /^\[:\^?[a-z]+:\]/.exec(source.slice(i, i + 16));
            if (posixName) memberBracket = i + posixName[0].length - 1;
            else if (character === ']' && i !== memberBracket) inClass = false;
        } else if (character === '[') {
            inClass = true;
            memberBracket = source[i + 1] === '^' ? i + 2 : i + 1;
        } else if (source.startsWith('(?#', i)) {
            inComment = true;
        } else if (character === '(') {
            const {inside, after} = groupOptions(source.slice(i, i + 32), extended);
            extendedAfterGroup.push(after);
            extended = inside;
        } else if (character === ')') {
            extended = extendedAfterGroup.pop() ?? extended;
        }
    }
    return text;
}

function readRegex(source: string, start: number): Literal | null {
    // A class ends at its first `]` here, even in `[]/]`: the MongoDB plugin looks for the end of
    // the literal in the same way, and both have to stop at the same `/`.
    let inClass = false;
    let end = start + 1;
    for (; end < source.length && (inClass || source[end] !== '/'); end++) {
        if (source[end] === '\\') end++;
        else if (source[end] === '[') inClass = true;
        else if (source[end] === ']') inClass = false;
    }
    if (end >= source.length) return null;
    const isExtended = /^[a-z]*x/.test(source.slice(end + 1));
    const body = escapeRegexBody(source.slice(start + 1, end), isExtended ? 'x' : '');
    return {text: `/${body}/`, end: end + 1};
}

/** Index just after the comment that starts at `start`, or null when none starts there. */
function commentEnd(source: string, start: number): number | null {
    const isLine = source.startsWith('//', start);
    if (!isLine && !source.startsWith('/*', start)) return null;
    const end = source.indexOf(isLine ? '\n' : '*/', start + 2);
    if (end === -1) return source.length;
    return isLine ? end : end + 2;
}

/**
 * The same query document in a form that reaches the driver unchanged. The table query is built
 * as SQL text around it, and there curly quotes become straight ones, runs of whitespace become
 * one space, and an escaped quote would end the string for the SQL scanner. Inside string and
 * regular expression literals all of them are written as escapes, which read back as the same
 * text. Curly quotes that delimit a string (`{ city: “Porto” }`) become straight ones, and
 * comments are dropped, because their line breaks and quotes would not survive.
 */
export function normalizeDocumentText(source: string): string {
    // Mixed or missing delimiters: folding every quote is the best guess left.
    return rewriteDocument(source, (literal) => literal.text) ?? normalizeSmartQuotes(source);
}

/** The query document as typed, without its comments, ready to go inside another document. */
export function stripDocumentComments(source: string): string {
    return rewriteDocument(source, (literal, start) => source.slice(start, literal.end)) ?? source;
}

/** Drops comments and rewrites the literals, or null when a string has no end. */
function rewriteDocument(
    source: string,
    writeLiteral: (literal: Literal, start: number) => string,
): string | null {
    let out = '';
    let i = 0;
    while (i < source.length) {
        const quote = straightQuote(source[i]);
        if (quote) {
            const literal = readString(source, i, quote);
            if (!literal) return null;
            out += writeLiteral(literal, i);
            i = literal.end;
            continue;
        }
        const afterComment = commentEnd(source, i);
        if (afterComment !== null) {
            out += ' ';
            i = afterComment;
            continue;
        }
        // A `/` starts a regular expression where a value can start.
        const regex =
            source[i] === '/' && /[:,[(]\s*$/.test(out.slice(-64)) ? readRegex(source, i) : null;
        out += regex ? writeLiteral(regex, i) : source[i];
        i = regex ? regex.end : i + 1;
    }
    return out;
}

/** A table's filter or sort as typed, ready to go into the table query of the driver. */
export function normalizeClauseQuotes(
    clause: string,
    driver?: string | PluginManifest | DriverCapabilities | null,
): string {
    return usesQueryDocuments(driver)
        ? normalizeDocumentText(clause)
        : normalizeSmartQuotes(clause);
}
