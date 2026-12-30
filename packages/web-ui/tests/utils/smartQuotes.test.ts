import {describe, expect, it} from 'vitest';
import {normalizeDocumentText, normalizeSmartQuotes} from '@/utils/smartQuotes';

describe('smartQuotes', () => {
    it('folds curly quotes for SQL', () => {
        expect(normalizeSmartQuotes('a = ‘x’ AND “b” = 1')).toBe(`a = 'x' AND "b" = 1`);
    });

    describe('normalizeDocumentText', () => {
        it.each([
            "{ status: 'active', age: { $gte: 18 } }",
            '{ _id: ObjectId("65f0c0ffee0123456789abcd") }',
            String.raw`{ a: "\\", b: 'tab\tnew\nline', c: "\u2019" }`,
            '{ name: /^a.*z$/i, n: 6/2 }',
            `{ a: "it's", b: 'say "hi"' }`,
            '',
        ])('leaves %s as it is', (text) => {
            expect(normalizeDocumentText(text)).toBe(text);
        });

        it.each([
            // Curly quotes that delimit a string become straight ones.
            ['{ city: “Porto” }', '{ city: "Porto" }'],
            ['{ city: { $in: [‘Porto’, ‘Lisboa’] } }', "{ city: { $in: ['Porto', 'Lisboa'] } }"],
            ['{ “city” : 1 }', '{ "city" : 1 }'],
            ['ObjectId(“abc”)', 'ObjectId("abc")'],
            // Curly quotes inside a string are its text.
            ['{ a: "O’Brien" }', String.raw`{ a: "O\u2019Brien" }`],
            ['{ a: ‘O’Brien’ }', String.raw`{ a: 'O\u2019Brien' }`],
            ['{ a: ‘the dogs’ bowl’ }', String.raw`{ a: 'the dogs\u2019 bowl' }`],
            ['{ a: “say "hi"” }', String.raw`{ a: "say \u0022hi\u0022" }`],
            // Escaped quotes and runs of whitespace.
            [String.raw`{ a: 'it\'s' }`, String.raw`{ a: 'it\u0027s' }`],
            [String.raw`{ a: "\’" }`, String.raw`{ a: "\u2019" }`],
            ['{ a: "x   y\tz" }', String.raw`{ a: "x \u0020\u0020y\u0009z" }`],
            // Regular expressions.
            ["{ a: /it's “x”/i }", String.raw`{ a: /it\x{27}s \x{201c}x\x{201d}/i }`],
            [String.raw`{ a: /a\’  [/"]/ }`, String.raw`{ a: /a\x{2019} \x{20}[/\x{22}]/ }`],
            ['{ a: /a  b/x }', '{ a: /a  b/x }'],
            // An escape between \Q and \E would be literal text.
            [
                String.raw`{ a: /\Qit's\E 'x'/ }`,
                String.raw`{ a: /\Qit\E\x{27}\Qs\E \x{27}x\x{27}/ }`,
            ],
            [String.raw`{ a: /\Qa  b\E  c/x }`, String.raw`{ a: /\Qa \E\x{20}\Qb\E  c/x }`],
            [String.raw`{ a: /\Qa\'b/ }`, String.raw`{ a: /\Qa\\E\x{27}\Qb/ }`],
            [String.raw`{ a: /\\Qit's/ }`, String.raw`{ a: /\\Qit\x{27}s/ }`],
            // In a comment, or after an escaped backslash, \Q quotes nothing.
            [String.raw`{ a: /(?#\Q)^it's$/ }`, String.raw`{ a: /(?#\Q)^it\x{27}s$/ }`],
            [String.raw`{ a: /(?#\)\Qit's/ }`, String.raw`{ a: /(?#\)\Qit\E\x{27}\Qs/ }`],
            // Without its line break a `#` comment would hide the rest: a space stands for it.
            ["{ a: /a # \\Q\n'/x }", '{ a: /a  \\x{27}/x }'],
            ["{ a: /(?x)a # it's\n b # c/ }", '{ a: /(?x)a   b  / }'],
            [String.raw`{ a: /# \Q'/ }`, String.raw`{ a: /# \Q\E\x{27}\Q/ }`],
            [String.raw`{ a: /[#(?#]\Q'/x }`, String.raw`{ a: /[#(?#]\Q\E\x{27}\Q/x }`],
            // A `]` that belongs to the class does not close it.
            [String.raw`{ a: /[]#]\Qit's\E/x }`, String.raw`{ a: /[]#]\Qit\E\x{27}\Qs\E/x }`],
            [String.raw`{ a: /[^]#]\Q'/x }`, String.raw`{ a: /[^]#]\Q\E\x{27}\Q/x }`],
            [String.raw`{ a: /[[:alpha:]#]\Q'/x }`, String.raw`{ a: /[[:alpha:]#]\Q\E\x{27}\Q/x }`],
            // The `x` option of a group counts only where it applies.
            [String.raw`{ a: /(?-x:#\Qit's\E)/x }`, String.raw`{ a: /(?-x:#\Qit\E\x{27}\Qs\E)/x }`],
            [String.raw`{ a: /(?-x:a)#\Q'/x }`, '{ a: /(?-x:a) /x }'],
            [String.raw`{ a: /(?x)a  #\Q'/ }`, '{ a: /(?x)a   / }'],
            // It ignores whitespace, but not in a class or after a backslash.
            ['{ a: /(?x)^[a\tb]$\t/ }', '{ a: /(?x)^[a\\x{9}b]$\t/ }'],
            ['{ a: /a\\\t b\\ \\ c/x }', '{ a: /a\\x{9} b\\ \\ c/x }'],
            ['{ a: /[a  b](?xx)[a  b]/ }', '{ a: /[a \\x{20}b](?xx)[a  b]/ }'],
            ['{ a: /a\u00a0b/x }', '{ a: /a\\x{a0}b/x }'],
            [String.raw`{ a: /((?x)a)  b/ }`, String.raw`{ a: /((?x)a) \x{20}b/ }`],
            // Comments.
            ["{ a: 1, // it's\n b: 2 }", '{ a: 1,  \n b: 2 }'],
            ['{ a: 1 /* “x */ }', '{ a: 1   }'],
            ['{ a: "http://x" }', '{ a: "http://x" }'],
        ])('writes %s as %s', (text, expected) => {
            expect(normalizeDocumentText(text)).toBe(expected);
            // The result goes through again when it is saved as a filter.
            expect(normalizeDocumentText(expected)).toBe(expected);
        });

        it('folds every quote when the delimiters do not match', () => {
            expect(normalizeDocumentText('{ a: "Bob” }')).toBe('{ a: "Bob" }');
            expect(normalizeDocumentText('{ a: "Bob”, b: "x" }')).toBe('{ a: "Bob", b: "x" }');
        });
    });
});
