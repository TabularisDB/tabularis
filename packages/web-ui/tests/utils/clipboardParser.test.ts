import {describe, it, expect} from 'vitest';
import {rowsToMarkdown} from '@/utils/clipboard';
import {parseClipboardText, reParseWithHeaderOption} from '@/utils/clipboardParser';

describe('detectFormat', () => {
    it('detects TSV from tab-separated content', () => {
        const result = parseClipboardText('name\tage\tCity\nAlice\t30\tRome\nBob\t25\tMilan');
        expect(result.format).toBe('tsv');
    });

    it('detects JSON array', () => {
        const result = parseClipboardText('[{"name":"Alice","age":30},{"name":"Bob","age":25}]');
        expect(result.format).toBe('json-array');
    });

    it('detects CSV', () => {
        const result = parseClipboardText('name,age,city\nAlice,30,Rome\nBob,25,Milan');
        expect(result.format).toBe('csv');
    });

    it.each([',', ';'])('keeps tabs inside quoted fields from masking CSV with %s', (delimiter) => {
        const text = `id${delimiter}note\r\n1${delimiter}"a\tb"\r\n2${delimiter}"c\r\n\t""d"""`;
        const result = parseClipboardText(text);
        expect(result.format).toBe('csv');
        expect(result.headers).toEqual(['id', 'note']);
        expect(result.rows).toEqual([
            ['1', 'a\tb'],
            ['2', 'c\r\n\t"d"'],
        ]);
        expect(reParseWithHeaderOption(text, false, result).rows).toEqual([
            ['id', 'note'],
            ...result.rows,
        ]);
    });

    it('keeps real TSV with a leading empty field and commas in cells', () => {
        const text = '\tname\tnote\n1\tAlice\t"a, b\tc"\n2\tBob\tplain, text';
        const result = parseClipboardText(text);
        expect(result.format).toBe('tsv');
        expect(result.headers).toEqual(['col_1', 'name', 'note']);
        expect(result.rows).toEqual([
            ['1', 'Alice', 'a, b\tc'],
            ['2', 'Bob', 'plain, text'],
        ]);
    });

    it('keeps an unmatched leading quote as text in pasted TSV', () => {
        const text = '"Bob\t30\nAlice\t25';
        const result = parseClipboardText(text);
        expect(result.format).toBe('tsv');
        expect(result.rows).toEqual([
            ['"Bob', '30'],
            ['Alice', '25'],
        ]);
    });

    it('preserves a single quoted TSV column with tabs and line breaks', () => {
        // A comma in a quoted value must not make a single-column paste into CSV.
        const text = 'note\n"a, b\tc\nd"\n"e\tf"';
        const result = parseClipboardText(text);
        expect(result.format).toBe('tsv');
        expect(result.rows).toEqual([['a, b\tc\nd'], ['e\tf']]);
        expect(reParseWithHeaderOption(text, false, result).rows).toEqual([
            ['note'],
            ...result.rows,
        ]);
    });

    it('keeps an unquoted comma in a single-column TSV with a quoted tab', () => {
        const text = 'note\n"Smith\tJohn"\nDoe,Jane';
        const result = parseClipboardText(text);
        expect(result.format).toBe('tsv');
        expect(result.headers).toEqual(['note']);
        expect(result.rows).toEqual([['Smith\tJohn'], ['Doe,Jane']]);
    });

    it('keeps ragged TSV records with more commas than matching tab counts', () => {
        const result = parseClipboardText('id\tnote\tcountry\n1\tx,a\n2\ty,b\n3\tz,c\tFR');
        expect(result.format).toBe('tsv');
        expect(result.rows).toEqual([
            ['1', 'x,a', ''],
            ['2', 'y,b', ''],
            ['3', 'z,c', 'FR'],
        ]);
    });

    it('keeps a semicolon CSV whose header has a comma and whose cell has a quoted tab', () => {
        // The comma in `destination,city` ties the first-record counts; the
        // consistent semicolons must still win and keep the quoted tab as data.
        const text = 'destination,city;"part,number";notes\nRome;501;"bay\tA"\nParis;502;ready';
        const result = parseClipboardText(text);
        expect(result.format).toBe('csv');
        expect(result.headers).toEqual(['destination_city', 'part_number', 'notes']);
        expect(result.rows).toEqual([
            ['Rome', '501', 'bay\tA'],
            ['Paris', '502', 'ready'],
        ]);
        const noHeader = reParseWithHeaderOption(text, false, result);
        expect(noHeader.rows).toEqual([
            ['destination,city', 'part,number', 'notes'],
            ...result.rows,
        ]);
        expect(reParseWithHeaderOption(text, true, noHeader).rows).toEqual(result.rows);
    });

    it('keeps semicolon evidence when quoted commas tie the first-record counts', () => {
        const result = parseClipboardText('a,b;"c,d";note\n1;2;"x\ty"\n3;4;plain');
        expect(result.format).toBe('csv');
        expect(result.rows).toEqual([
            ['1', '2', 'x\ty'],
            ['3', '4', 'plain'],
        ]);
    });

    it.each(['bay\tA', 'bay A'])(
        'uses the consistent semicolon separator when the first record ties (%j)',
        (note) => {
            const text = `destination,city;notes\nRome;"${note}"\n\nParis;ready`;
            const result = parseClipboardText(text);
            expect(result.format).toBe('csv');
            expect(result.headers).toEqual(['destination_city', 'notes']);
            expect(result.rows).toEqual([
                ['Rome', note],
                ['Paris', 'ready'],
            ]);
            const noHeader = reParseWithHeaderOption(text, false, result);
            expect(noHeader.rows).toEqual([['destination,city', 'notes'], ...result.rows]);
            expect(reParseWithHeaderOption(text, true, noHeader).headers).toEqual(result.headers);
            expect(reParseWithHeaderOption(text, true, noHeader).rows).toEqual(result.rows);
        },
    );

    it('prefers consistent record widths over a stray unquoted tab', () => {
        const result = parseClipboardText('id,note\n1,a\tb\n2,plain');
        expect(result.format).toBe('csv');
        expect(result.rows[0]).toEqual(['1', 'a\tb']);
    });

    it('detects Markdown table', () => {
        const md = '| name | age |\n|------|-----|\n| Alice | 30 |\n| Bob | 25 |';
        const result = parseClipboardText(md);
        expect(result.format).toBe('markdown-table');
    });
});

describe('TSV parsing', () => {
    it('extracts headers and rows correctly', () => {
        const result = parseClipboardText('name\tage\nAlice\t30\nBob\t25');
        expect(result.headers).toEqual(['name', 'age']);
        expect(result.rows).toHaveLength(2);
        expect(result.rows[0]).toEqual(['Alice', '30']);
        expect(result.rowCount).toBe(2);
        expect(result.hasHeaderRow).toBe(true);
    });

    it('sanitizes column names with special chars', () => {
        const result = parseClipboardText('First Name\tDate of Birth\nAlice\t1990-01-01');
        expect(result.headers[0]).toBe('first_name');
        expect(result.headers[1]).toBe('date_of_birth');
    });

    it('keeps column names in other scripts', () => {
        const text =
            'Прізвище\tЦіна, USD\tМісто 2\t都道府県\tनाम\tGröße\t***\nШевченко\t5\tКиїв\t東京\tराम\t1\tx';
        const names = ['прізвище', 'ціна_usd', 'місто_2', '都道府県', 'नाम', 'größe', 'col_7'];
        const result = parseClipboardText(text);
        expect(result.headers).toEqual(names);
        expect(reParseWithHeaderOption(text, true, result).headers).toEqual(names);
    });

    it('deduplicates column names', () => {
        const result = parseClipboardText('id\tid\tid\n1\t2\t3');
        expect(result.headers).toEqual(['id', 'id_1', 'id_2']);
    });
});

describe('JSON parsing', () => {
    it('extracts keys as headers', () => {
        const json = '[{"id":1,"email":"a@b.com"},{"id":2,"email":"c@d.com"}]';
        const result = parseClipboardText(json);
        expect(result.headers).toEqual(['id', 'email']);
        expect(result.rows).toHaveLength(2);
        expect(result.hasHeaderRow).toBe(false);
    });

    it('takes headers from every object, not only the first', () => {
        // A key missing from the first object (often a null left out by the
        // export) used to drop that column for every row.
        const json = '[{"id":1},{"id":2,"email":"c@d.com"},{"note":"x","id":3}]';
        const result = parseClipboardText(json);
        expect(result.headers).toEqual(['id', 'email', 'note']);
        expect(result.rows).toEqual([
            ['1', '', ''],
            ['2', 'c@d.com', ''],
            ['3', '', 'x'],
        ]);
        expect(reParseWithHeaderOption(json, true, result).headers).toEqual([
            'id',
            'email',
            'note',
        ]);
    });

    it('leaves a cell empty when an object lacks a key named like an Object method', () => {
        const result = parseClipboardText('[{"id":1},{"id":2,"constructor":"A","toString":"B"}]');
        expect(result.headers).toEqual(['id', 'constructor', 'tostring']);
        expect(result.rows).toEqual([
            ['1', '', ''],
            ['2', 'A', 'B'],
        ]);
    });

    it('keeps numeric cell text exact across the safe-integer boundary', () => {
        const text = `[
            {"id":9007199254740991,"amount":1.25},
            {"id":9007199254740993,"amount":1.0000000000000001},
            {"id":-9223372036854775808,"amount":null},
            {"id":"9007199254740993","amount":0.5}
        ]`;
        const result = parseClipboardText(text);
        expect(result.rows).toEqual([
            ['9007199254740991', '1.25'],
            ['9007199254740993', '1.0000000000000001'],
            ['-9223372036854775808', ''],
            ['9007199254740993', '0.5'],
        ]);
        expect(result.inferredColumns[0].sqlType).toBe('INTEGER');
        expect(reParseWithHeaderOption(text, true, result).rows).toEqual(result.rows);
    });

    it('uses integer-compatible text for integral JSON numbers but not for quoted strings', () => {
        const text =
            '[{"id":1.0,"price":1.25e1,"label":"1.0"},{"id":1e3,"price":1.2e-5,"label":"1e3"}]';
        const result = parseClipboardText(text);
        expect(result.rows).toEqual([
            ['1', '1.25e1', '1.0'],
            ['1000', '1.2e-5', '1e3'],
        ]);
        expect(result.inferredColumns.map(({sqlType}) => sqlType)).toEqual([
            'INTEGER',
            'REAL',
            'REAL',
        ]);
    });

    it('keeps an exact exponent integer as INTEGER when it fits', () => {
        const result = parseClipboardText('[{"id":9007199254740993e0}]');
        expect(result.rows).toEqual([['9007199254740993']]);
        expect(result.inferredColumns[0].sqlType).toBe('INTEGER');
    });

    it('uses TEXT when a large integer appears after the sample in a decimal column', () => {
        const text = `[${Array<string>(50).fill('{"amount":1.25}').join(',')},{"amount":9007199254740993}]`;
        const result = parseClipboardText(text);
        expect(result.rows.at(-1)).toEqual(['9007199254740993']);
        expect(result.inferredColumns[0].sqlType).toBe('TEXT');
        expect(reParseWithHeaderOption(text, false, result).inferredColumns[0].sqlType).toBe(
            'TEXT',
        );
    });

    it('uses TEXT for JSON integers beyond the signed 64-bit range', () => {
        const result = parseClipboardText('[{"amount":9223372036854775808}]');
        expect(result.rows).toEqual([['9223372036854775808']]);
        expect(result.inferredColumns[0].sqlType).toBe('TEXT');
    });

    it('does not round numbers nested inside object and array cells', () => {
        const text = `{"meta":{"id":9007199254740993}, "ids":[-9007199254740993, true]}`;
        expect(parseClipboardText(text, 'json-array').rows).toEqual([
            ['{"id":9007199254740993}', '[-9007199254740993, true]'],
        ]);
    });

    it('does not accept comments or trailing commas in a JSON file', () => {
        expect(parseClipboardText('[{"id":1,}]', 'json-array').rows).toEqual([]);
        expect(parseClipboardText('[/* comment */{"id":1}]', 'json-array').rows).toEqual([]);
    });

    it('handles single JSON object', () => {
        const result = parseClipboardText('{"name":"Alice","age":30}');
        expect(result.headers).toEqual(['name', 'age']);
        expect(result.rows).toHaveLength(1);
    });

    it('serializes nested objects to JSON string', () => {
        const result = parseClipboardText('[{"id":1,"meta":{"key":"val"}}]');
        expect(result.rows[0][1]).toBe('{"key":"val"}');
    });
});

describe('CSV parsing', () => {
    it.each([
        ['id,id,id_1', ['id', 'id_2', 'id_1']],
        ['id_1,id,id', ['id_1', 'id', 'id_2']],
        ['First Name,first-name,first_name_1', ['first_name', 'first_name_2', 'first_name_1']],
        [',col_1,col_1_1', ['col_1', 'col_1_2', 'col_1_1']],
    ])('makes every header unique for %s, including after a header toggle', (header, expected) => {
        const text = `${header}\n1,2,3`;
        const parsed = parseClipboardText(text, 'csv');
        expect(parsed.headers).toEqual(expected);
        expect(parsed.rows).toEqual([['1', '2', '3']]);

        const noHeader = reParseWithHeaderOption(text, false, parsed);
        expect(reParseWithHeaderOption(text, true, noHeader).headers).toEqual(expected);
    });

    it.each([',', ';'])('keeps multiline quoted fields with separator %s', (separator) => {
        const text = `id${separator}note\n1${separator}"first\nsecond"\n2${separator}plain`;
        const result = parseClipboardText(text);
        expect(result.rows).toEqual([
            ['1', 'first\nsecond'],
            ['2', 'plain'],
        ]);
        expect(result.rowCount).toBe(2);
        expect(reParseWithHeaderOption(text, false, result).rows).toEqual([
            ['id', 'note'],
            ['1', 'first\nsecond'],
            ['2', 'plain'],
        ]);
    });

    it.each([',', ';'])('preserves whitespace inside CSV quotes with %s', (sep) => {
        const text = `id${sep}note\n1${sep}  "  A  "  \n2${sep}"   "\n3${sep}"\r\nx""y\n"`;
        const rows = [
            ['1', '  A  '],
            ['2', '   '],
            ['3', '\r\nx"y\n'],
        ];
        const parsed = parseClipboardText(text);
        expect(parsed.rows).toEqual(rows);
        expect(parseClipboardText(text, 'csv').rows).toEqual(rows);
        expect(reParseWithHeaderOption(text, true, parsed).rows).toEqual(rows);
    });

    it('keeps CSV records made entirely of quoted spaces but skips blank lines', () => {
        const text = 'id,note\n1, first \n  ,  \n"  "," "';
        const parsed = parseClipboardText(text, 'csv');
        const rows = [
            ['1', 'first'],
            ['  ', ' '],
        ];
        expect(parsed.rows).toEqual(rows);
        expect(reParseWithHeaderOption(text, true, parsed).rows).toEqual(rows);
    });

    it('keeps escaped quotes and CRLF inside quoted cells', () => {
        const result = parseClipboardText('id,note\r\n1,"first ""quoted""\r\nsecond"\r\n2,end\r\n');
        expect(result.rows).toEqual([
            ['1', 'first "quoted"\r\nsecond'],
            ['2', 'end'],
        ]);
    });

    it('retains empty trailing cells after multiline fields', () => {
        const result = parseClipboardText('id,note,extra\n1,"first\nsecond",');
        expect(result.rows).toEqual([['1', 'first\nsecond', '']]);
    });

    it('parses comma-separated values', () => {
        const result = parseClipboardText('name,age\nAlice,30\nBob,25');
        expect(result.headers).toEqual(['name', 'age']);
        expect(result.rows).toHaveLength(2);
    });

    it('keeps a quote inside a field as text', () => {
        // Only a quote at the start of a field opens a quoted field. One in the
        // middle used to swallow the separators and line breaks after it.
        expect(parseClipboardText('name,size\nTV,55" screen\nPhone,6"', 'csv').rows).toEqual([
            ['TV', '55" screen'],
            ['Phone', '6"'],
        ]);
        expect(parseClipboardText('id;note\n1;say "hi" now\n2;x', 'csv').rows).toEqual([
            ['1', 'say "hi" now'],
            ['2', 'x'],
        ]);
    });

    it('reads a quoted first field after a UTF-8 BOM', () => {
        const text = '\uFEFF"Last, first, middle";id\n"Brown, Alice, M";4';
        const result = parseClipboardText(text, 'csv');
        expect(result.headers).toHaveLength(2);
        expect(result.rows).toEqual([['Brown, Alice, M', '4']]);
        expect(parseClipboardText(text).rows).toEqual([['Brown, Alice, M', '4']]);
    });

    it('still opens a quoted field after blanks', () => {
        expect(parseClipboardText('id,place\n1, "Rome, Italy"', 'csv').rows).toEqual([
            ['1', 'Rome, Italy'],
        ]);
    });

    it('chooses the delimiter past a quote inside a header field', () => {
        expect(parseClipboardText('size 5";note,x;y\n1;a,b;c', 'csv').rows).toEqual([
            ['1', 'a,b', 'c'],
        ]);
    });

    it('handles quoted fields with commas', () => {
        const result = parseClipboardText('name,address\nAlice,"Rome, Italy"\nBob,"Milan, Italy"');
        expect(result.rows[0][1]).toBe('Rome, Italy');
    });

    it('handles semicolon separator', () => {
        const result = parseClipboardText('name;age\nAlice;30\nBob;25');
        expect(result.headers).toEqual(['name', 'age']);
        expect(result.rows[0]).toEqual(['Alice', '30']);
    });
});

describe('Markdown table parsing', () => {
    it('keeps placeholder rows that look like the table separator', () => {
        const md = '| item | status |\n|:---|---:|\n| a | ready |\n| - | -- |\n| --- | --- |';
        const result = parseClipboardText(md);
        expect(result.rows).toEqual([
            ['a', 'ready'],
            ['-', '--'],
            ['---', '---'],
        ]);
        expect(reParseWithHeaderOption(md, false, result).rows).toEqual([
            ['item', 'status'],
            ...result.rows,
        ]);
    });

    it('parses header and data rows, skipping separator', () => {
        const md = '| id | name | city |\n|---|---|---|\n| 1 | Alice | Rome |\n| 2 | Bob | Milan |';
        const result = parseClipboardText(md);
        expect(result.headers).toEqual(['id', 'name', 'city']);
        expect(result.rows).toHaveLength(2);
        expect(result.rows[0]).toEqual(['1', 'Alice', 'Rome']);
    });

    it('keeps an escaped pipe inside its cell, as Copy as Markdown writes it', () => {
        const md = rowsToMarkdown(
            [
                ['a|b', 'x'],
                ['|', 'y'],
            ],
            ['col1', 'col2'],
        );
        const result = parseClipboardText(md);
        expect(result.headers).toEqual(['col1', 'col2']);
        expect(result.rows).toEqual([
            ['a|b', 'x'],
            ['|', 'y'],
        ]);
    });

    it('splits at a pipe that follows an escaped backslash', () => {
        const result = parseClipboardText('| a | b |\n|---|---|\n| x\\\\| y |');
        expect(result.rows).toEqual([['x\\', 'y']]);
    });

    it('reads back backslashes that Copy as Markdown escaped', () => {
        const rows = [
            [
                'a\\|b',
                '^\\d+\\.\\d+$',
                '\\\\server\\_share\\',
                '`C:\\new`',
                '^\\*.+\\*$',
                '\\\\*_a\\![b](c)',
            ],
        ];
        const result = parseClipboardText(rowsToMarkdown(rows, ['a', 'b', 'c', 'd', 'e', 'f']));
        expect(result.rows).toEqual(rows);
    });

    it('keeps a single backslash before other characters', () => {
        const result = parseClipboardText('| a | b |\n|---|---|\n| C:\\new | C:\\_tmp |');
        expect(result.rows).toEqual([['C:\\new', 'C:\\_tmp']]);
    });
});

describe('Type inference', () => {
    it('infers INTEGER for integer columns', () => {
        const result = parseClipboardText('id\tcount\n1\t100\n2\t200');
        const idCol = result.inferredColumns.find((c) => c.name === 'id');
        expect(idCol?.sqlType).toBe('INTEGER');
        expect(idCol?.confidence).toBe('high');
    });

    it('infers REAL for decimal columns', () => {
        const result = parseClipboardText('price\n1.99\n29.99\n0.50');
        expect(result.inferredColumns[0].sqlType).toBe('REAL');
    });

    it('infers BOOLEAN for boolean columns', () => {
        const result = parseClipboardText('active\ntrue\nfalse\ntrue');
        expect(result.inferredColumns[0].sqlType).toBe('BOOLEAN');
    });

    it('infers DATE for date columns', () => {
        const result = parseClipboardText('created_at\n2024-01-01\n2024-06-15\n2024-12-31');
        expect(result.inferredColumns[0].sqlType).toBe('DATE');
    });

    it('keeps text that only starts with a date and time as TEXT', () => {
        const result = parseClipboardText(
            'entry\n2024-01-01 10:00 Server started\n2024-01-01 10:05:12 Server stopped',
        );
        expect(result.headers).toEqual(['entry']);
        expect(result.inferredColumns[0].sqlType).toBe('TEXT');
    });

    it('does not take the first line of a pasted log for a header', () => {
        const result = parseClipboardText(
            '2024-01-01 10:00 Server started\n2024-01-01 10:05 Server stopped',
        );
        expect(result.hasHeaderRow).toBe(false);
        expect(result.rowCount).toBe(2);
        expect(result.inferredColumns[0].sqlType).toBe('TEXT');
    });

    it.each([
        '2024-01-01 10:00',
        '2024-01-01 10:00:00.123456',
        '2024-01-01T10:00:00Z',
        '2024-01-01 10:00:00+00',
        '2024-01-01T10:00:00.5-05:30',
        '2024-01-01 10:00:00 UTC',
        '2024-01-01 10:00:00 PM',
    ])('infers DATETIME for %s', (value) => {
        const result = parseClipboardText(`created_at\n${value}\n${value}`);
        expect(result.inferredColumns[0].sqlType).toBe('DATETIME');
    });

    it('infers DATETIME for datetime columns', () => {
        const result = parseClipboardText('created_at\n2024-01-01T10:00:00\n2024-06-15 12:30:00');
        expect(result.inferredColumns[0].sqlType).toBe('DATETIME');
    });

    it('defaults to TEXT for mixed types with low confidence', () => {
        const result = parseClipboardText('value\n123\nhello\n456');
        const col = result.inferredColumns[0];
        expect(col.sqlType).toBe('TEXT');
        expect(col.confidence).toBe('low');
    });

    it('promotes INTEGER+REAL mix to REAL', () => {
        const result = parseClipboardText('amount\n100\n29.99\n50');
        expect(result.inferredColumns[0].sqlType).toBe('REAL');
        expect(result.inferredColumns[0].confidence).toBe('high');
    });

    it('marks column as nullable when many empty values', () => {
        const result = parseClipboardText('name\toptional\nAlice\t\nBob\t\nCarol\t');
        const optCol = result.inferredColumns.find((c) => c.name === 'optional');
        expect(optCol?.nullable).toBe(true);
    });

    it('marks a column as nullable when a single cell is empty', () => {
        const text = 'name\tcity\nAda\tRome\nBob\tOslo\nCy\t\nDee\tLima\nEve\tBonn\nFay\tKyiv';
        const parsed = parseClipboardText(text);
        const nullable = (columns: typeof parsed.inferredColumns) =>
            columns.map((c) => [c.name, c.nullable]);
        const expected = [
            ['name', false],
            ['city', true],
        ];
        expect(nullable(parsed.inferredColumns)).toEqual(expected);
        expect(nullable(reParseWithHeaderOption(text, true, parsed).inferredColumns)).toEqual(
            expected,
        );
    });

    it('marks a column as nullable when its first empty cell is after the sampled rows', () => {
        const rows = Array.from({length: 60}, (_, i) => `${i}\t${i === 59 ? '' : 'x'}`);
        const result = parseClipboardText(['id\tnote', ...rows].join('\n'));
        expect(result.inferredColumns.map((c) => c.nullable)).toEqual([false, true]);
    });
});

describe('Header detection heuristic', () => {
    it('treats first row as header when values differ from data types', () => {
        const result = parseClipboardText('id\tname\tage\n1\tAlice\t30\n2\tBob\t25');
        expect(result.hasHeaderRow).toBe(true);
    });

    it('treats first row as data when all values match data type', () => {
        const result = parseClipboardText('1\t100\t200\n2\t300\t400\n3\t500\t600');
        expect(result.hasHeaderRow).toBe(false);
    });
});

describe('reParseWithHeaderOption', () => {
    it('keeps only the skipped row warning when all rows are empty', () => {
        const text = ' , \n , ';
        const original = parseClipboardText(text, 'csv');
        expect(reParseWithHeaderOption(text, false, original).warnings).toEqual([
            '2 empty rows skipped',
        ]);
    });

    it('uses the current column name for mixed types across repeated header changes', () => {
        const text = 'item,qty\nABC,7\nDEF,n/a';
        const original = parseClipboardText(text);
        expect(original.warnings).toEqual(['Column "qty" has mixed types, defaulted to TEXT']);

        const withoutHeader = reParseWithHeaderOption(text, false, original);
        expect(withoutHeader.warnings).toEqual([
            'Column "col_2" has mixed types, defaulted to TEXT',
        ]);
        expect(reParseWithHeaderOption(text, true, withoutHeader).warnings).toEqual(
            original.warnings,
        );
    });

    it('adds and removes type warnings while keeping the skipped row count', () => {
        const text = 'name\tage\nAlice\t30\n\nBob\t45';
        const original = parseClipboardText(text);
        expect(original.warnings).toEqual(['1 empty rows skipped']);

        const withoutHeader = reParseWithHeaderOption(text, false, original);
        expect(withoutHeader.warnings).toEqual([
            '1 empty rows skipped',
            'Column "col_2" has mixed types, defaulted to TEXT',
        ]);
        expect(reParseWithHeaderOption(text, true, withoutHeader).warnings).toEqual(
            original.warnings,
        );
    });

    it('clears a mixed-type warning when the first row becomes a header', () => {
        const text = '1\tname\n2\t3\n3\t4';
        const original = parseClipboardText(text);
        expect(original.warnings).toHaveLength(1);
        expect(reParseWithHeaderOption(text, true, original).warnings).toEqual([]);
    });

    it('re-extracts headers when toggling hasHeaderRow on', () => {
        const original = parseClipboardText('1\t2\n3\t4');
        const reparsed = reParseWithHeaderOption('1\t2\n3\t4', true, original);
        expect(reparsed.headers).toEqual(['1', '2']);
        expect(reparsed.rows).toHaveLength(1);
        expect(reparsed.hasHeaderRow).toBe(true);
    });

    it('generates col_N headers when toggling hasHeaderRow off', () => {
        const original = parseClipboardText('name\tage\nAlice\t30');
        const reparsed = reParseWithHeaderOption('name\tage\nAlice\t30', false, original);
        expect(reparsed.headers).toEqual(['col_1', 'col_2']);
        expect(reparsed.rows).toHaveLength(2);
    });
});

describe('edge cases', () => {
    it('returns empty structure for empty input', () => {
        const result = parseClipboardText('   \n\n  ');
        expect(result.rowCount).toBe(0);
        expect(result.headers).toHaveLength(0);
    });

    it('skips empty rows and adds warning', () => {
        const result = parseClipboardText('name\tage\nAlice\t30\n\n\nBob\t25');
        expect(result.rowCount).toBe(2);
        expect(result.warnings.some((w) => w.includes('empty rows'))).toBe(true);
    });

    it('pads short rows with empty strings', () => {
        const result = parseClipboardText('a\tb\tc\n1\t2');
        expect(result.rows[0]).toHaveLength(3);
        expect(result.rows[0][2]).toBe('');
    });
});

describe('file format hints', () => {
    it('keeps a quoted tab in a CSV cell', () => {
        expect(parseClipboardText('id,note\n1,"left\tright"', 'csv').rows).toEqual([
            ['1', 'left\tright'],
        ]);
    });
    it('ignores separators inside quoted headers when choosing CSV delimiter', () => {
        const result = parseClipboardText('"comma,header";note\n1;value', 'csv');
        expect(result.rows).toEqual([['1', 'value']]);
    });
    it('normalizes a large row count without exceeding the argument limit', () => {
        const result = parseClipboardText('id,value\n' + '1,a\n'.repeat(150000), 'csv');
        expect(result.rowCount).toBe(150000);
        expect(result.rows[149999]).toEqual(['1', 'a']);
    });
});

describe('cells copied from a spreadsheet', () => {
    it('preserves quoted TSV whitespace at tabs, line breaks and EOF', () => {
        const text =
            'id\tnote\ttag\n1\t"  red  "\t  plain  \n2\t"   "\t"\nblue\n"\n3\tx\t"\r\ny\r\n"';
        const expected = [
            ['1', '  red  ', 'plain'],
            ['2', '   ', '\nblue\n'],
            ['3', 'x', '\r\ny\r\n'],
        ];
        const result = parseClipboardText(text);
        expect(result.rows).toEqual(expected);
        expect(parseClipboardText(text, 'tsv').rows).toEqual(expected);
        const withoutHeaders = reParseWithHeaderOption(text, false, result);
        expect(withoutHeaders.rows.slice(1)).toEqual(expected);
        expect(reParseWithHeaderOption(text, true, withoutHeaders).rows).toEqual(expected);
    });

    it('keeps TSV records of quoted spaces but skips blank and unquoted whitespace rows', () => {
        const text = 'a\tb\n1\tx\n\n   \t  \n"  "\t" "';
        const result = parseClipboardText(text, 'tsv');
        expect(result.rows).toEqual([
            ['1', 'x'],
            ['  ', ' '],
        ]);
        expect(reParseWithHeaderOption(text, true, result).rows).toEqual(result.rows);
    });

    it('keeps a quoted cell with a line break in one cell', () => {
        const result = parseClipboardText('name\tnote\nAlice\t"line 1\nline 2"\nBob\tok');
        expect(result.rows).toEqual([
            ['Alice', 'line 1\nline 2'],
            ['Bob', 'ok'],
        ]);
    });

    it('reads doubled quotes and tabs inside a quoted cell', () => {
        const result = parseClipboardText('a\tb\n"say ""hi""\tthere"\tx');
        expect(result.rows).toEqual([['say "hi"\tthere', 'x']]);
    });

    it('keeps CRLF line breaks inside and between quoted cells', () => {
        const result = parseClipboardText('a\tb\r\n"one\r\ntwo"\tx\r\ny\tz');
        expect(result.rows).toEqual([
            ['one\r\ntwo', 'x'],
            ['y', 'z'],
        ]);
    });

    it('keeps an empty first cell so the first row stays aligned', () => {
        const text = '\tname\tage\n1\tAlice\t30\n2\tBob\t41';
        const result = parseClipboardText(text);
        expect(result.headers.slice(1)).toEqual(['name', 'age']);
        expect(result.rows).toEqual([
            ['1', 'Alice', '30'],
            ['2', 'Bob', '41'],
        ]);

        const reparsed = reParseWithHeaderOption(text, false, result);
        expect(reparsed.rows[0]).toEqual(['', 'name', 'age']);
    });

    it('still ignores line breaks around the copied range', () => {
        const result = parseClipboardText('\r\nname\tage\r\nAlice\t30\r\n');
        expect(result.headers).toEqual(['name', 'age']);
        expect(result.rows).toEqual([['Alice', '30']]);
    });

    it('treats a quote that does not wrap the whole cell as text', () => {
        const result = parseClipboardText('size\tlabel\n5"\t"quoted" text\n6"\tplain');
        expect(result.rows).toEqual([
            ['5"', '"quoted" text'],
            ['6"', 'plain'],
        ]);
    });
});

describe('values the database reads as written', () => {
    const typeOf = (text: string) => parseClipboardText(text, 'tsv').inferredColumns[0].sqlType;

    it('keeps decimal commas as TEXT, since `1,234` may be a thousands separator', () => {
        expect(typeOf('price\n1,5\n29,99')).toBe('TEXT');
        expect(typeOf('total\n1,234\n5,678')).toBe('TEXT');
        expect(typeOf('price\n1.5\n29.99')).toBe('REAL');
        expect(typeOf('n\n1e3\n-2.5E-2')).toBe('REAL');
    });

    it('infers DATE only for ISO dates', () => {
        expect(typeOf('day\n31/12/2024\n15/06/2024')).toBe('TEXT');
        expect(typeOf('day\n12/31/2024\n06/15/2024')).toBe('TEXT');
        expect(typeOf('day\n31-12-2024\n15-06-2024')).toBe('TEXT');
        expect(typeOf('day\n2024-12-31\n2024-06-15')).toBe('DATE');
    });

    it('still reads a first row of decimal commas or day/month dates as data', () => {
        for (const text of [
            '1,5\n2,5\n3,5',
            '31/12/2024\n15/06/2024\n01/01/2025',
            'Alice\t31/12/2024\t1,5\nBob\t15/06/2024\t2,5',
        ]) {
            const result = parseClipboardText(text, 'tsv');
            expect(result.hasHeaderRow).toBe(false);
            expect(result.rowCount).toBe(text.split('\n').length);
        }
    });
});

describe('leading zeros', () => {
    it.each([
        ['CSV', 'id,code\n' + '1,123\n'.repeat(50) + '2,"0007"', '0007'],
        ['TSV', 'id\tcode\n' + '1\t1.5\n'.repeat(50) + '2\t00.5', '00.5'],
        ['plain text', 'code\n' + '123\n'.repeat(50) + '-007', '-007'],
        ['Markdown', '|code|\n|---|\n' + '|123|\n'.repeat(50) + '|007|', '007'],
        ['JSON', '[' + '{"code":123},'.repeat(50) + '{"code":"007"}]', '007'],
    ])('keeps a leading-zero code after the sample as TEXT in %s', (_, text, code) => {
        const result = parseClipboardText(text);
        expect(result.rows.at(-1)?.at(-1)).toBe(code);
        expect(result.inferredColumns.at(-1)).toMatchObject({sqlType: 'TEXT', confidence: 'low'});
    });

    it('checks late codes again when the first row is made a header', () => {
        const text = '1\t123\n'.repeat(51) + '0\t0007';
        const parsed = parseClipboardText(text);
        const result = reParseWithHeaderOption(text, true, parsed);
        expect(result.inferredColumns.map((c) => c.sqlType)).toEqual(['INTEGER', 'TEXT']);
    });

    it('infers TEXT for codes with leading zeros, so they are kept', () => {
        const result = parseClipboardText(
            'zip\tphone\tid\n00123\t0612345678\t1\n02134\t0698765432\t2',
        );
        const type = (name: string) => result.inferredColumns.find((c) => c.name === name)?.sqlType;
        expect(type('zip')).toBe('TEXT');
        expect(type('phone')).toBe('TEXT');
        expect(type('id')).toBe('INTEGER');
    });

    it('keeps zero itself and decimals below one numeric', () => {
        const result = parseClipboardText('n\tr\n0\t0.5\n10\t1.25');
        const type = (name: string) => result.inferredColumns.find((c) => c.name === name)?.sqlType;
        expect(type('n')).toBe('INTEGER');
        expect(type('r')).toBe('REAL');
    });
});

describe('Source header names', () => {
    it('keeps each header as the source wrote it next to the sanitized name', () => {
        const result = parseClipboardText('ID\tCustomer Name\n1\tAda\n2\tBob');
        expect(result.headers).toEqual(['id', 'customer_name']);
        expect(result.inferredColumns.map((c) => c.sourceName)).toEqual(['ID', 'Customer Name']);
    });

    it('keeps JSON keys and headers that sanitize to the same name', () => {
        const result = parseClipboardText('[{"ID":42,"id":7,"v":"x"}]');
        expect(result.headers).toEqual(['id', 'id_1', 'v']);
        expect(result.inferredColumns.map((c) => c.sourceName)).toEqual(['ID', 'id', 'v']);
    });

    it('has no source name for generated headers', () => {
        const text = 'Ada\t1\nBob\t2';
        const parsed = parseClipboardText(text);
        const result = reParseWithHeaderOption(text, false, parsed);
        expect(result.headers).toEqual(['col_1', 'col_2']);
        expect(result.inferredColumns.every((c) => c.sourceName === undefined)).toBe(true);
    });

    it('keeps the source names when the header row is turned back on', () => {
        const text = 'ID\tName\n1\tAda';
        const parsed = reParseWithHeaderOption(text, false, parseClipboardText(text));
        const result = reParseWithHeaderOption(text, true, parsed);
        expect(result.inferredColumns.map((c) => c.sourceName)).toEqual(['ID', 'Name']);
    });
});
