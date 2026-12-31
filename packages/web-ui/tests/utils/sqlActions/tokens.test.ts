import {describe, expect, it} from 'vitest';
import {
    findClosingParen,
    isSymbol,
    isWord,
    tokenizeScript,
    tokenizeSql,
    tokenName,
} from '@/utils/sqlActions/tokens';
import {buildProtectedSpans, effectiveIdentifierQuoteRules} from '@/utils/sqlFormatStyles';

function tokenize(sql: string, dialect: string) {
    const rules = effectiveIdentifierQuoteRules(dialect);
    return {
        tokens: tokenizeSql(sql, 0, sql.length, buildProtectedSpans(sql, dialect, rules), rules),
        rules,
    };
}

describe('tokens', () => {
    describe('tokenizeSql', () => {
        it('drops comments, keeps strings opaque and tracks parenthesis depth', () => {
            const {tokens} = tokenize("SELECT f('a*b') -- *\nFROM t", 'postgres');
            expect(tokens.map((t) => [t.kind, t.text, t.depth])).toEqual([
                ['word', 'SELECT', 0],
                ['word', 'f', 0],
                ['symbol', '(', 0],
                ['literal', "'a*b'", 1],
                ['symbol', ')', 0],
                ['word', 'FROM', 0],
                ['word', 't', 0],
            ]);
        });

        it('reads quoted identifiers per dialect', () => {
            expect(tokenize('`a b`', 'mysql').tokens[0].kind).toBe('ident');
            expect(tokenize('"a b"', 'mysql').tokens[0].kind).toBe('literal');
            expect(tokenize('"a b"', 'sqlite').tokens[0].kind).toBe('ident');
        });
    });

    describe('tokenizeScript', () => {
        it('tokenizes each statement with the dialect quote rules', () => {
            const sql = 'SELECT `a;b` FROM t;\nDELETE FROM u';
            const {statements} = tokenizeScript(sql, 'mysql');
            expect(statements.map(({tokens}) => tokens.map((t) => t.text))).toEqual([
                ['SELECT', '`a;b`', 'FROM', 't'],
                ['DELETE', 'FROM', 'u'],
            ]);
            expect(sql.slice(statements[1].range.start, statements[1].range.end)).toBe(
                'DELETE FROM u',
            );
        });
    });

    describe('tokenName', () => {
        it('unquotes quoted identifiers', () => {
            const {tokens, rules} = tokenize('"My ""T""" plain', 'postgres');
            expect(tokenName(tokens[0], rules)).toBe('My "T"');
            expect(tokenName(tokens[1], rules)).toBe('plain');
        });
    });

    describe('isWord / isSymbol', () => {
        it('matches words case-insensitively and symbols exactly', () => {
            const {tokens} = tokenize('select ,', 'postgres');
            expect(isWord(tokens[0], 'SELECT')).toBe(true);
            expect(isWord(tokens[0], 'FROM')).toBe(false);
            expect(isWord(tokens[0])).toBe(true);
            expect(isSymbol(tokens[1], ',')).toBe(true);
            expect(isWord(undefined)).toBe(false);
        });
    });

    describe('findClosingParen', () => {
        it('skips nested parentheses and reports an unclosed one', () => {
            const {tokens} = tokenize('(a (b) c) (d', 'postgres');
            expect(findClosingParen(tokens, 0)).toBe(6);
            expect(findClosingParen(tokens, 7)).toBe(tokens.length);
        });
    });
});
