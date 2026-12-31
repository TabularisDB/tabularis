import {describe, it, expect} from 'vitest';
import {GOOGLESQL_CAPS} from '../../../../tests/fixtures/sql-syntax/googlesql';
import {
    filterColumnSuggestions,
    getCurrentWordPrefix,
    replaceCurrentWord,
    getOperatorsForType,
    buildSingleFilterClause,
    declaredBooleanFilterLiteral,
    buildStructuredFilterClause,
    isFilterComplete,
    NO_VALUE_OPS,
    createEmptyFilter,
    isValuePickerSupported,
    isNestedColumnType,
    buildDistinctValuesQuery,
    buildValuePickerWhere,
    parseDistinctValues,
    filterDistinctValues,
    formatPickedValue,
    applyPickedValues,
    getPickedValues,
    splitInList,
    supportsMatchCaseToggle,
    VALUE_PICKER_LIMIT,
} from '@/utils/filterBar';
import type {TableColumn} from '@/types/editor';
import type {StructuredFilter} from '@/utils/filterBar';
import type {DriverCapabilities} from '@/types/plugins';

const makeColumn = (name: string, data_type: string): TableColumn => ({
    name,
    data_type,
    is_pk: false,
    is_nullable: true,
    is_auto_increment: false,
});

const identifierDriverCases: {
    name: string;
    driver: string | DriverCapabilities;
    quote: string;
    closingQuote: string;
}[] = [
    {name: 'MySQL', driver: 'mysql', quote: '`', closingQuote: '`'},
    {name: 'MariaDB', driver: 'mariadb', quote: '`', closingQuote: '`'},
    {name: 'SQLite', driver: 'sqlite', quote: '"', closingQuote: '"'},
    {
        name: 'SQL Server capabilities',
        driver: {identifier_quote: '[', sql_dialect: 'mssql'} as DriverCapabilities,
        quote: '[',
        closingQuote: ']',
    },
];

// Picker entries as the value picker hands them over (text cells).
const picks = (...values: string[]) => values.map((value) => ({value, count: 1, isText: true}));

describe('filter string literals with backslashes', () => {
    const filter = (value: string): StructuredFilter => ({
        id: 'path',
        column: 'name',
        operator: '=',
        value,
    });

    it.each(['mysql', 'mariadb'])('escapes typed and picked values for %s', (driver) => {
        for (const value of ['a\\', 'C:\\new', "x\\'quoted", 'a\\"b', '\\0\\r\\t\\Z']) {
            const literal = `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
            expect(buildSingleFilterClause(filter(value), driver)).toBe(`name = ${literal}`);
            expect(buildSingleFilterClause(filter(formatPickedValue(value, 'text')), driver)).toBe(
                `name = ${literal}`,
            );
        }
    });

    it.each(['mysql', 'mariadb'])(
        'keeps picked IN values inside their literals for %s',
        (driver) => {
            const values = ['x\\', ') OR 1=1 #', "O'Hare\\, TX"];
            const picked = applyPickedValues(filter(''), picks(...values), 'text');
            expect(buildSingleFilterClause(picked, driver)).toBe(
                "name IN ('x\\\\', ') OR 1=1 #', 'O''Hare\\\\, TX')",
            );
            expect(buildSingleFilterClause({...picked, operator: 'NOT IN'}, driver)).toBe(
                "name NOT IN ('x\\\\', ') OR 1=1 #', 'O''Hare\\\\, TX')",
            );
        },
    );

    it.each(['postgres', 'sqlite', 'mssql'])('preserves literal backslashes for %s', (driver) => {
        const value = 'C:\\new\\';
        expect(buildSingleFilterClause(filter(value), driver)).toBe("name = 'C:\\new\\'");
        expect(buildSingleFilterClause(filter(formatPickedValue(value, 'text')), driver)).toBe(
            "name = 'C:\\new\\'",
        );
    });

    it.each(['mysql', 'mariadb', 'postgres', 'sqlite', 'mssql'])(
        'combines double-quoted IN text with literal backslashes for %s',
        (driver) => {
            const value = '"C:\\new", "a\\", "O""Brien, TX", "", " padded", "007"';
            const slash = driver === 'mysql' || driver === 'mariadb' ? '\\\\' : '\\';
            for (const operator of ['IN', 'NOT IN'] as const) {
                expect(buildSingleFilterClause({...filter(value), operator}, driver)).toBe(
                    `name ${operator} ('C:${slash}new', 'a${slash}', 'O"Brien, TX', '', ' padded', '007')`,
                );
            }
            expect(getPickedValues({...filter(value), operator: 'IN'})).toEqual([
                'C:\\new',
                'a\\',
                'O"Brien, TX',
                '',
                ' padded',
                '007',
            ]);
        },
    );

    it('uses the declared plugin dialect and covers BETWEEN and quoted inputs', () => {
        const driver = {sql_dialect: 'mysql'} as DriverCapabilities;
        expect(buildSingleFilterClause(filter("'a\\'"), driver)).toBe("name = 'a\\\\'");
        expect(buildSingleFilterClause(filter('"a\\"'), driver)).toBe('name = "a\\\\"');
        expect(
            buildSingleFilterClause(
                {...filter('a\\'), operator: 'BETWEEN', value2: 'C:\\new'},
                driver,
            ),
        ).toBe("name BETWEEN 'a\\\\' AND 'C:\\\\new'");
        expect(buildSingleFilterClause(filter('123'), driver)).toBe('name = 123');
    });
});

describe('declared boolean_literals filter literals', () => {
    const filter = (
        value: string,
        operator: StructuredFilter['operator'] = '=',
    ): StructuredFilter => ({
        id: 'f',
        column: 'active',
        operator,
        value,
    });
    const numeric = {
        ...GOOGLESQL_CAPS,
        sql_syntax: {...GOOGLESQL_CAPS.sql_syntax, boolean_literals: 'numeric' as const},
    };

    it('writes boolean literals for a BOOL column', () => {
        expect(buildSingleFilterClause(filter('true'), GOOGLESQL_CAPS, 'always', 'BOOL')).toBe(
            '`active` = TRUE',
        );
        expect(buildSingleFilterClause(filter('0'), GOOGLESQL_CAPS, 'always', 'BOOL')).toBe(
            '`active` = FALSE',
        );
        expect(buildSingleFilterClause(filter("'False'"), GOOGLESQL_CAPS, 'always', 'bool')).toBe(
            '`active` = FALSE',
        );
        expect(
            buildSingleFilterClause(filter('true, false', 'IN'), numeric, 'always', 'BOOLEAN'),
        ).toBe('`active` IN (1, 0)');
    });

    it('leaves other columns, other values and undeclared drivers alone', () => {
        expect(buildSingleFilterClause(filter('true'), GOOGLESQL_CAPS, 'always', 'STRING')).toBe(
            "`active` = 'true'",
        );
        expect(buildSingleFilterClause(filter('maybe'), GOOGLESQL_CAPS, 'always', 'BOOL')).toBe(
            "`active` = 'maybe'",
        );
        for (const driver of ['postgres', 'mysql', 'sqlite']) {
            expect(declaredBooleanFilterLiteral('true', 'boolean', driver)).toBeUndefined();
        }
        expect(buildSingleFilterClause(filter('true'), 'postgres', 'always', 'boolean')).toBe(
            `"active" = 'true'`,
        );
    });
});

describe('declared GoogleSQL syntax filter literals', () => {
    // The BigQuery plugin: `mysql` fallback plus the GoogleSQL `sql_syntax`.
    const bq = GOOGLESQL_CAPS;
    const filter = (
        value: string,
        operator: StructuredFilter['operator'] = '=',
    ): StructuredFilter => ({
        id: 'f',
        column: 'name',
        operator,
        value,
    });

    it('backslash-escapes quotes and backslashes instead of doubling quotes', () => {
        expect(buildSingleFilterClause(filter("O'Brien C:\\x"), bq, 'always')).toBe(
            "`name` = 'O\\'Brien C:\\\\x'",
        );
    });

    it('re-quotes picked values stored in the standard form', () => {
        const picked = formatPickedValue("O'Brien", 'STRING');
        expect(picked).toBe("'O''Brien'");
        expect(buildSingleFilterClause(filter(picked), bq, 'always')).toBe("`name` = 'O\\'Brien'");
        expect(buildSingleFilterClause(filter("''"), bq, 'always')).toBe("`name` = ''");
    });

    it('quotes IN lists and BETWEEN bounds', () => {
        expect(buildSingleFilterClause(filter(`"a'b", 'c''d', 3`, 'IN'), bq, 'always')).toBe(
            "`name` IN ('a\\'b', 'c\\'d', 3)",
        );
        expect(
            buildSingleFilterClause({...filter("a'", 'BETWEEN'), value2: 'z'}, bq, 'always'),
        ).toBe("`name` BETWEEN 'a\\'' AND 'z'");
    });

    it('escapes LIKE wildcards with backslashes and no ESCAPE clause', () => {
        expect(buildSingleFilterClause(filter("50%_a\\b'", 'contains'), bq, 'always')).toBe(
            "`name` LIKE '%50\\\\%\\\\_a\\\\\\\\b\\'%'",
        );
        expect(buildSingleFilterClause(filter('ab', 'starts with'), bq, 'always')).toBe(
            "`name` LIKE 'ab%'",
        );
        expect(buildSingleFilterClause(filter('ab', 'ends with'), bq, 'always')).toBe(
            "`name` LIKE '%ab'",
        );
    });

    it('follows like_escape and string_escape independently', () => {
        const standardNoEscape = {
            identifier_quote: '"',
            sql_dialect: 'postgres',
            sql_syntax: {like_escape: false},
        } as DriverCapabilities;
        expect(buildSingleFilterClause(filter("a%'", 'contains'), standardNoEscape, 'always')).toBe(
            `"name" LIKE '%a\\%''%'`,
        );
        const backslashWithEscape = {
            identifier_quote: '"',
            sql_dialect: 'postgres',
            sql_syntax: {string_escape: 'backslash'},
        } as DriverCapabilities;
        expect(
            buildSingleFilterClause(filter("a%'", 'contains'), backslashWithEscape, 'always'),
        ).toBe(`"name" LIKE '%a!%\\'%' ESCAPE '!'`);
    });

    it('keeps the ESCAPE clause for other dialects', () => {
        expect(buildSingleFilterClause(filter('a%', 'contains'), 'postgres', 'always')).toBe(
            `"name" LIKE '%a!%%' ESCAPE '!'`,
        );
        // The mysql fallback alone (an older plugin, or a host that ignores
        // `sql_syntax`) keeps the MySQL form.
        const mysqlOnly = {identifier_quote: '`', sql_dialect: 'mysql'} as DriverCapabilities;
        expect(buildSingleFilterClause(filter('a\\%', 'contains'), mysqlOnly, 'always')).toBe(
            "`name` LIKE '%a\\\\!%%' ESCAPE '!'",
        );
    });
});

describe('filterBar utils', () => {
    describe('filterColumnSuggestions', () => {
        const columns: TableColumn[] = [
            makeColumn('user_id', 'INTEGER'),
            makeColumn('user_name', 'VARCHAR'),
            makeColumn('user_email', 'VARCHAR'),
            makeColumn('created_at', 'DATETIME'),
            makeColumn('status', 'VARCHAR'),
        ];

        it('should return all columns (up to 10) when prefix is empty', () => {
            const result = filterColumnSuggestions(columns, '');
            expect(result).toHaveLength(5);
        });

        it('should filter by prefix (case-insensitive)', () => {
            const result = filterColumnSuggestions(columns, 'user');
            expect(result).toHaveLength(3);
            expect(result.map((c) => c.name)).toEqual(['user_id', 'user_name', 'user_email']);
        });

        it('should match uppercase prefix against lowercase column names', () => {
            const result = filterColumnSuggestions(columns, 'USER');
            expect(result).toHaveLength(3);
        });

        it('should return empty array when no columns match', () => {
            const result = filterColumnSuggestions(columns, 'xyz');
            expect(result).toHaveLength(0);
        });

        it('should cap results at 10', () => {
            const manyColumns: TableColumn[] = Array.from({length: 15}, (_, i) =>
                makeColumn(`col_${i}`, 'VARCHAR'),
            );
            const result = filterColumnSuggestions(manyColumns, 'col');
            expect(result).toHaveLength(10);
        });

        it('should return empty array for empty columns list', () => {
            const result = filterColumnSuggestions([], 'user');
            expect(result).toHaveLength(0);
        });

        it('should handle exact match', () => {
            const result = filterColumnSuggestions(columns, 'status');
            expect(result).toHaveLength(1);
            expect(result[0].name).toBe('status');
        });
    });

    describe('getCurrentWordPrefix', () => {
        it('should return the word being typed at cursor', () => {
            expect(getCurrentWordPrefix('user_id > 5', 7)).toBe('user_id');
        });

        it('should return partial word at cursor in the middle', () => {
            expect(getCurrentWordPrefix('user', 2)).toBe('us');
        });

        it('should return empty string when cursor is after a space', () => {
            expect(getCurrentWordPrefix('id > ', 5)).toBe('');
        });

        it('should return empty string at start of input', () => {
            expect(getCurrentWordPrefix('', 0)).toBe('');
        });

        it('should return word after operator and space', () => {
            expect(getCurrentWordPrefix('id > user_id', 12)).toBe('user_id');
        });

        it('should handle cursor at end of word', () => {
            expect(getCurrentWordPrefix('status', 6)).toBe('status');
        });

        it('should handle underscore as part of word', () => {
            expect(getCurrentWordPrefix('created_at', 10)).toBe('created_at');
        });

        it('should stop at non-identifier characters', () => {
            expect(getCurrentWordPrefix('id=5 AND user', 13)).toBe('user');
        });
    });

    describe('replaceCurrentWord', () => {
        it('should replace word at cursor with replacement', () => {
            const result = replaceCurrentWord('use', 3, 'user_id');
            expect(result).toBe('user_id');
        });

        it('should replace word in middle of string', () => {
            const result = replaceCurrentWord('us > 5', 2, 'user_id');
            expect(result).toBe('user_id > 5');
        });

        it('should replace whole word when cursor is in the middle', () => {
            const result = replaceCurrentWord('user_id > 5', 4, 'user_name');
            expect(result).toBe('user_name > 5');
        });

        it('should handle empty input', () => {
            const result = replaceCurrentWord('', 0, 'user_id');
            expect(result).toBe('user_id');
        });

        it('should append replacement when cursor is after a space', () => {
            const result = replaceCurrentWord('id > ', 5, 'user_id');
            expect(result).toBe('id > user_id');
        });
    });

    describe('getOperatorsForType', () => {
        it('should return comparison and range operators for integer types', () => {
            const ops = getOperatorsForType('INTEGER');
            expect(ops).toContain('=');
            expect(ops).toContain('>');
            expect(ops).toContain('<');
            expect(ops).toContain('BETWEEN');
            expect(ops).toContain('IS NULL');
        });

        it('should return LIKE operators for varchar types', () => {
            const ops = getOperatorsForType('VARCHAR');
            expect(ops).toContain('LIKE');
            expect(ops).toContain('NOT LIKE');
            expect(ops).toContain('IS NULL');
        });

        it('should return text-friendly operators for varchar types', () => {
            const ops = getOperatorsForType('VARCHAR');
            expect(ops).toContain('contains');
            expect(ops).toContain('starts with');
            expect(ops).toContain('ends with');
            expect(ops).toContain('is empty');
            expect(ops).toContain('is not empty');
        });

        it('should return text-friendly operators for TEXT types', () => {
            const ops = getOperatorsForType('TEXT');
            expect(ops).toContain('contains');
            expect(ops).toContain('starts with');
            expect(ops).toContain('ends with');
            expect(ops).toContain('is empty');
            expect(ops).toContain('is not empty');
        });

        it('should NOT return text-friendly operators for numeric types', () => {
            const ops = getOperatorsForType('INTEGER');
            expect(ops).not.toContain('contains');
            expect(ops).not.toContain('starts with');
            expect(ops).not.toContain('ends with');
            expect(ops).not.toContain('is empty');
            expect(ops).not.toContain('is not empty');
        });

        it('should NOT return BETWEEN for varchar types', () => {
            const ops = getOperatorsForType('VARCHAR');
            expect(ops).not.toContain('BETWEEN');
        });

        it('should handle case-insensitive type names', () => {
            const ops = getOperatorsForType('varchar(255)');
            expect(ops).toContain('LIKE');
        });

        it('should return all operators for unknown types', () => {
            const ops = getOperatorsForType('geometry');
            expect(ops).toContain('=');
            expect(ops).toContain('IS NULL');
        });

        it('should always include IS NULL and IS NOT NULL', () => {
            for (const type of ['INTEGER', 'VARCHAR', 'TEXT', 'FLOAT', 'DATETIME']) {
                const ops = getOperatorsForType(type);
                expect(ops).toContain('IS NULL');
                expect(ops).toContain('IS NOT NULL');
            }
        });

        it('should include IN and NOT IN for numeric types', () => {
            const ops = getOperatorsForType('BIGINT');
            expect(ops).toContain('IN');
            expect(ops).toContain('NOT IN');
        });
    });

    describe('buildSingleFilterClause', () => {
        it('should build simple equality clause', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'status',
                operator: '=',
                value: 'active',
            };
            expect(buildSingleFilterClause(filter)).toBe("status = 'active'");
        });

        it('should not quote numeric values', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'id',
                operator: '>',
                value: '5',
            };
            expect(buildSingleFilterClause(filter)).toBe('id > 5');
        });

        it('should build IS NULL clause (ignores value)', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'deleted_at',
                operator: 'IS NULL',
                value: 'ignored',
            };
            expect(buildSingleFilterClause(filter)).toBe('deleted_at IS NULL');
        });

        it('should build IS NOT NULL clause', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'email',
                operator: 'IS NOT NULL',
                value: '',
            };
            expect(buildSingleFilterClause(filter)).toBe('email IS NOT NULL');
        });

        it('should build BETWEEN clause', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'age',
                operator: 'BETWEEN',
                value: '18',
                value2: '65',
            };
            expect(buildSingleFilterClause(filter)).toBe('age BETWEEN 18 AND 65');
        });

        it('should build IN clause with comma-separated values', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'status',
                operator: 'IN',
                value: 'active, inactive, pending',
            };
            expect(buildSingleFilterClause(filter)).toBe(
                "status IN ('active', 'inactive', 'pending')",
            );
        });

        it('should keep commas inside quoted IN values', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'city',
                operator: 'IN',
                value: "'Paris, TX', Rome, 'O''Hare'",
            };
            expect(buildSingleFilterClause(filter)).toBe(
                "city IN ('Paris, TX', 'Rome', 'O''Hare')",
            );
        });

        it('should still quote an unquoted IN value with an apostrophe', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'city',
                operator: 'IN',
                value: "O'Hare, Rome",
            };
            expect(buildSingleFilterClause(filter)).toBe("city IN ('O''Hare', 'Rome')");
        });

        it('should keep an explicitly quoted empty string in IN but drop empty items', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'code',
                operator: 'IN',
                value: "a,, '', b,",
            };
            expect(buildSingleFilterClause(filter)).toBe("code IN ('a', '', 'b')");
        });

        it('does not split quoted commas or doubled single quotes in IN values', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'city',
                operator: 'IN',
                value: "'New York, NY', 'O''Brien', west",
            };
            expect(buildSingleFilterClause(filter)).toBe(
                "city IN ('New York, NY', 'O''Brien', 'west')",
            );
        });

        it('splits unquoted apostrophes and inch marks without merging later items', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'name',
                operator: 'IN',
                value: "O'Brien, Smith",
            };
            expect(buildSingleFilterClause(filter)).toBe("name IN ('O''Brien', 'Smith')");
            expect(buildSingleFilterClause({...filter, value: "it's, ok"})).toBe(
                "name IN ('it''s', 'ok')",
            );
            expect(buildSingleFilterClause({...filter, value: '5" screen, 7" screen'})).toBe(
                "name IN ('5\" screen', '7\" screen')",
            );
        });

        it('preserves explicitly quoted empty strings but drops blank IN entries', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'status',
                operator: 'NOT IN',
                value: " , '', ,active, ",
            };
            expect(buildSingleFilterClause(filter)).toBe("status NOT IN ('', 'active')");
            expect(isFilterComplete({...filter, value: " , '' "})).toBe(true);
            expect(isFilterComplete({...filter, value: ' , , '})).toBe(false);
        });

        it('treats double-quoted text values as strings, not SQL identifiers', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'city',
                operator: 'IN',
                value: '"New York, NY", "O""Brien"',
            };
            expect(buildSingleFilterClause(filter)).toBe("city IN ('New York, NY', 'O\"Brien')");
            expect(
                buildSingleFilterClause({
                    ...filter,
                    operator: '=',
                    value: '"New York"',
                }),
            ).toBe('city = "New York"');
        });

        it('should build NOT IN clause', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'id',
                operator: 'NOT IN',
                value: '1, 2, 3',
            };
            expect(buildSingleFilterClause(filter)).toBe('id NOT IN (1, 2, 3)');
        });

        it('should build LIKE clause', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'name',
                operator: 'LIKE',
                value: '%john%',
            };
            expect(buildSingleFilterClause(filter)).toBe("name LIKE '%john%'");
        });

        it('should build NOT LIKE clause', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'email',
                operator: 'NOT LIKE',
                value: '%spam%',
            };
            expect(buildSingleFilterClause(filter)).toBe("email NOT LIKE '%spam%'");
        });

        it('should escape single quotes in string values', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'name',
                operator: '=',
                value: "O'Brien",
            };
            expect(buildSingleFilterClause(filter)).toBe("name = 'O''Brien'");
        });

        it('should handle decimal numbers without quoting', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'price',
                operator: '>=',
                value: '9.99',
            };
            expect(buildSingleFilterClause(filter)).toBe('price >= 9.99');
        });

        it('should quote mixed-case column names for postgres driver', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'UserStatus',
                operator: '=',
                value: 'active',
            };
            expect(buildSingleFilterClause(filter, 'postgres')).toBe('"UserStatus" = \'active\'');
        });

        it('should not quote plain lowercase column names for postgres driver', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'user_status',
                operator: '=',
                value: 'active',
            };
            expect(buildSingleFilterClause(filter, 'postgres')).toBe("user_status = 'active'");
        });

        it('should not quote the column name for mysql driver', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'user_status',
                operator: '=',
                value: 'active',
            };
            expect(buildSingleFilterClause(filter, 'mysql')).toBe("user_status = 'active'");
        });

        it.each(identifierDriverCases)(
            'generates driver-quoted SQL identifiers for $name filters',
            ({driver, quote, closingQuote}) => {
                for (const column of ['order', 'First Name']) {
                    expect(
                        buildSingleFilterClause(
                            {id: '1', column, operator: '=', value: '7'},
                            driver,
                        ),
                    ).toBe(`${quote}${column}${closingQuote} = 7`);
                }
            },
        );

        it('should build contains as LIKE with surrounding wildcards and ESCAPE', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'name',
                operator: 'contains',
                value: 'john',
            };
            expect(buildSingleFilterClause(filter)).toBe("name LIKE '%john%' ESCAPE '!'");
        });

        it('should build starts with as LIKE with trailing wildcard and ESCAPE', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'email',
                operator: 'starts with',
                value: 'admin',
            };
            expect(buildSingleFilterClause(filter)).toBe("email LIKE 'admin%' ESCAPE '!'");
        });

        it('should build ends with as LIKE with leading wildcard and ESCAPE', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'email',
                operator: 'ends with',
                value: '@example.com',
            };
            expect(buildSingleFilterClause(filter)).toBe("email LIKE '%@example.com' ESCAPE '!'");
        });

        it('should escape LIKE wildcards and the escape character in text operators', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'name',
                operator: 'contains',
                value: '100%_off!\\sale',
            };
            // Backslash is not special with ESCAPE '!' on postgres/sqlite.
            expect(buildSingleFilterClause(filter)).toBe(
                "name LIKE '%100!%!_off!!\\sale%' ESCAPE '!'",
            );
        });

        it('should escape single quotes in text operator values', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'name',
                operator: 'starts with',
                value: "O'Brien",
            };
            expect(buildSingleFilterClause(filter)).toBe("name LIKE 'O''Brien%' ESCAPE '!'");
        });

        it('should build is empty as NULL or empty string', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'nickname',
                operator: 'is empty',
                value: 'ignored',
            };
            expect(buildSingleFilterClause(filter)).toBe("(nickname IS NULL OR nickname = '')");
        });

        it('should build is not empty as negation of empty', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'nickname',
                operator: 'is not empty',
                value: '',
            };
            expect(buildSingleFilterClause(filter)).toBe("NOT (nickname IS NULL OR nickname = '')");
        });

        it("should never emit ESCAPE '\\' for mysql/mariadb text operators", () => {
            for (const driver of ['mysql', 'mariadb']) {
                for (const [operator, expected] of [
                    ['contains', "name LIKE '%john%' ESCAPE '!'"],
                    ['starts with', "name LIKE 'john%' ESCAPE '!'"],
                    ['ends with', "name LIKE '%john' ESCAPE '!'"],
                ] as const) {
                    const filter: StructuredFilter = {
                        id: '1',
                        column: 'name',
                        operator,
                        value: 'john',
                    };
                    expect(buildSingleFilterClause(filter, driver)).toBe(expected);
                }
            }
        });

        it('should double backslashes in the mysql literal so they match literally', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'path',
                operator: 'contains',
                value: 'C:\\temp_1%',
            };
            expect(buildSingleFilterClause(filter, 'mysql')).toBe(
                "path LIKE '%C:\\\\temp!_1!%%' ESCAPE '!'",
            );
        });

        it('should detect mysql dialect from driver capabilities', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'path',
                operator: 'starts with',
                value: 'a\\b',
            };
            expect(
                buildSingleFilterClause(filter, {
                    identifier_quote: '`',
                    sql_dialect: 'mysql',
                } as DriverCapabilities),
            ).toBe("path LIKE 'a\\\\b%' ESCAPE '!'");
            expect(
                buildSingleFilterClause(filter, {
                    identifier_quote: '"',
                    sql_dialect: 'postgres',
                } as DriverCapabilities),
            ).toBe("path LIKE 'a\\b%' ESCAPE '!'");
        });

        it('should quote mixed-case columns with text operators for postgres', () => {
            const filter: StructuredFilter = {
                id: '1',
                column: 'DisplayName',
                operator: 'contains',
                value: 'Ada',
            };
            expect(buildSingleFilterClause(filter, 'postgres')).toBe(
                "\"DisplayName\" LIKE '%Ada%' ESCAPE '!'",
            );
        });
    });

    describe('numeric-looking values on text columns', () => {
        const filter = (
            operator: StructuredFilter['operator'],
            value: string,
        ): StructuredFilter => ({
            id: '1',
            column: 'zip',
            operator,
            value,
        });

        it.each(['text', 'VARCHAR(10)', 'character varying', 'Nullable(String)'])(
            'quotes them for a %s column',
            (dataType) => {
                const columns = [makeColumn('zip', dataType)];
                const build = (f: StructuredFilter) =>
                    buildStructuredFilterClause([f], 'postgres', 'AND', 'auto', columns);

                expect(build(filter('=', '00501'))).toBe("zip = '00501'");
                expect(build(filter('!=', '-1.50'))).toBe("zip != '-1.50'");
                expect(build(filter('IN', '00501, 42'))).toBe("zip IN ('00501', '42')");
                expect(build(filter('LIKE', '42'))).toBe("zip LIKE '42'");
            },
        );

        it('leaves them bare for numeric columns and unknown types', () => {
            const f = filter('=', '42');
            expect(buildSingleFilterClause(f, 'postgres', 'auto', 'integer')).toBe('zip = 42');
            expect(buildSingleFilterClause(f, 'postgres')).toBe('zip = 42');
        });
    });

    describe('buildStructuredFilterClause', () => {
        it('should return empty string for empty filters array', () => {
            expect(buildStructuredFilterClause([])).toBe('');
        });

        it('should return clause for single filter', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'id', operator: '>', value: '5'},
            ];
            expect(buildStructuredFilterClause(filters)).toBe('id > 5');
        });

        it('should join multiple filters with AND', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'status', operator: '=', value: 'active'},
                {id: '2', column: 'age', operator: '>', value: '18'},
            ];
            expect(buildStructuredFilterClause(filters)).toBe("status = 'active' AND age > 18");
        });

        it('should quote columns that require quoting for postgres in structured filters', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'UserStatus', operator: '=', value: 'active'},
                {id: '2', column: 'order', operator: '>', value: '18'},
            ];
            expect(buildStructuredFilterClause(filters, 'postgres')).toBe(
                '"UserStatus" = \'active\' AND "order" > 18',
            );
        });

        it('should skip filters with empty column', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: '', operator: '=', value: 'val'},
                {id: '2', column: 'status', operator: '=', value: 'active'},
            ];
            expect(buildStructuredFilterClause(filters)).toBe("status = 'active'");
        });

        it('should handle three filters', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'a', operator: '=', value: '1'},
                {id: '2', column: 'b', operator: 'IS NULL', value: ''},
                {id: '3', column: 'c', operator: 'LIKE', value: '%x%'},
            ];
            expect(buildStructuredFilterClause(filters)).toBe(
                "a = 1 AND b IS NULL AND c LIKE '%x%'",
            );
        });

        it('should join multiple filters with OR in parentheses', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'status', operator: '=', value: 'failed'},
                {id: '2', column: 'retries', operator: '>', value: '3'},
            ];
            expect(buildStructuredFilterClause(filters, null, 'OR')).toBe(
                "(status = 'failed' OR retries > 3)",
            );
        });

        it('should not parenthesize a single filter with OR', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'id', operator: '>', value: '5'},
            ];
            expect(buildStructuredFilterClause(filters, null, 'OR')).toBe('id > 5');
        });

        it('should ignore disabled filters with OR', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'a', operator: '=', value: '1'},
                {id: '2', column: 'b', operator: '=', value: '2', enabled: false},
                {id: '3', column: 'c', operator: '=', value: '3'},
            ];
            expect(buildStructuredFilterClause(filters, null, 'OR')).toBe('(a = 1 OR c = 3)');
        });

        it('should return empty string for OR with no filters', () => {
            expect(buildStructuredFilterClause([], null, 'OR')).toBe('');
        });

        it('should compare MySQL FLOAT values at column precision', () => {
            const columns = [makeColumn('price', 'float'), makeColumn('qty', 'int')];
            const filters: StructuredFilter[] = [
                {id: '1', column: 'price', operator: '=', value: '89.9'},
                {id: '2', column: 'price', operator: 'NOT IN', value: '59.99, 29.5'},
                {id: '3', column: 'qty', operator: '=', value: '89.9'},
            ];
            expect(buildStructuredFilterClause(filters, 'mysql', 'AND', 'auto', columns)).toBe(
                'price = 89.9000015258789 AND price NOT IN (59.9900016784668, 29.5) AND qty = 89.9',
            );
            expect(buildStructuredFilterClause(filters, 'postgres', 'AND', 'auto', columns)).toBe(
                'price = 89.9 AND price NOT IN (59.99, 29.5) AND qty = 89.9',
            );
        });
    });

    describe('buildStructuredFilterClause with incomplete filters', () => {
        it('should ignore a filter with an empty value', () => {
            const filters: StructuredFilter[] = [{id: '1', column: 'id', operator: '=', value: ''}];
            expect(buildStructuredFilterClause(filters, 'postgres')).toBe('');
        });

        it('should keep complete filters and drop empty ones', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'id', operator: '=', value: ''},
                {id: '2', column: 'status', operator: '=', value: 'active'},
            ];
            expect(buildStructuredFilterClause(filters)).toBe("status = 'active'");
        });

        it('should keep IS NULL and IS NOT NULL without a value', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'a', operator: 'IS NULL', value: ''},
                {id: '2', column: 'b', operator: 'IS NOT NULL', value: ''},
            ];
            expect(buildStructuredFilterClause(filters)).toBe('a IS NULL AND b IS NOT NULL');
        });

        it('should ignore BETWEEN when a bound is missing', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'a', operator: 'BETWEEN', value: '1', value2: ''},
                {id: '2', column: 'b', operator: 'BETWEEN', value: '', value2: '5'},
            ];
            expect(buildStructuredFilterClause(filters)).toBe('');
        });

        it('should keep BETWEEN when both bounds are set', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'a', operator: 'BETWEEN', value: '1', value2: '5'},
            ];
            expect(buildStructuredFilterClause(filters)).toBe('a BETWEEN 1 AND 5');
        });

        it('should ignore IN and NOT IN without any item', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'a', operator: 'IN', value: ''},
                {id: '2', column: 'b', operator: 'NOT IN', value: ' , '},
            ];
            expect(buildStructuredFilterClause(filters)).toBe('');
        });

        it('should keep is empty and is not empty without a value', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'a', operator: 'is empty', value: ''},
                {id: '2', column: 'b', operator: 'is not empty', value: ''},
            ];
            expect(buildStructuredFilterClause(filters)).toBe(
                "(a IS NULL OR a = '') AND NOT (b IS NULL OR b = '')",
            );
        });

        it('should ignore values made only of whitespace', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'id', operator: '=', value: ' '},
                {id: '2', column: 'a', operator: 'BETWEEN', value: '1', value2: '  '},
                {id: '3', column: 'n', operator: 'contains', value: '\t'},
            ];
            expect(buildStructuredFilterClause(filters)).toBe('');
        });

        it('should expose every no-value operator as complete without a value', () => {
            for (const operator of NO_VALUE_OPS) {
                expect(isFilterComplete({id: '1', column: 'a', operator, value: ''})).toBe(true);
            }
        });

        it('should ignore empty filters with OR and not parenthesize the rest', () => {
            const filters: StructuredFilter[] = [
                {id: '1', column: 'a', operator: '=', value: ''},
                {id: '2', column: 'b', operator: '=', value: '2'},
            ];
            expect(buildStructuredFilterClause(filters, null, 'OR')).toBe('b = 2');
        });
    });

    describe('createEmptyFilter', () => {
        it('should return filter with first column name', () => {
            const columns = [makeColumn('id', 'INTEGER'), makeColumn('name', 'VARCHAR')];
            const filter = createEmptyFilter(columns);
            expect(filter.column).toBe('id');
        });

        it('should return filter with empty value', () => {
            const columns = [makeColumn('id', 'INTEGER')];
            const filter = createEmptyFilter(columns);
            expect(filter.value).toBe('');
        });

        it('should have a non-empty id', () => {
            const columns = [makeColumn('id', 'INTEGER')];
            const filter = createEmptyFilter(columns);
            expect(filter.id).toBeTruthy();
        });

        it('should return default operator for the column type', () => {
            const columns = [makeColumn('id', 'INTEGER')];
            const filter = createEmptyFilter(columns);
            const validOps = getOperatorsForType('INTEGER');
            expect(validOps).toContain(filter.operator);
        });

        it('should handle empty columns list with empty column string', () => {
            const filter = createEmptyFilter([]);
            expect(filter.column).toBe('');
            expect(filter.value).toBe('');
        });

        it('should generate unique ids for consecutive calls', () => {
            const columns = [makeColumn('id', 'INTEGER')];
            const f1 = createEmptyFilter(columns);
            const f2 = createEmptyFilter(columns);
            expect(f1.id).not.toBe(f2.id);
        });
    });

    describe('value picker', () => {
        const filters: StructuredFilter[] = [
            {id: 'a', column: 'status', operator: '=', value: 'open'},
            {id: 'b', column: 'priority', operator: '>', value: '2'},
            {id: 'c', column: 'owner', operator: '=', value: ''},
            {id: 'd', column: 'deleted_at', operator: 'IS NULL', value: ''},
            {id: 'e', column: 'region', operator: '=', value: 'eu', enabled: false},
        ];

        describe('isValuePickerSupported', () => {
            it.each([
                'VARCHAR(20)',
                'text',
                'INTEGER',
                'boolean',
                'date',
                "enum('a','b')",
                'uuid',
                '',
            ])('offers the picker for %s', (type) =>
                expect(isValuePickerSupported(type)).toBe(true),
            );

            it.each([
                'BLOB',
                'longblob',
                'bytea',
                'VARBINARY(16)',
                'binary(16)',
                'json',
                'JSONB',
                'image',
            ])('does not offer the picker for %s', (type) =>
                expect(isValuePickerSupported(type)).toBe(false),
            );

            it.each([
                'ARRAY<INT64>',
                'array<string>',
                'STRUCT<a STRING, b INT64>',
                'ARRAY<STRUCT<id INT64>>',
                'MAP<STRING, INT>',
                'STRUCT',
                'RECORD',
                'STRING REPEATED',
                'RECORD (REPEATED)',
            ])('does not offer the picker for the nested type %s', (type) =>
                expect(isValuePickerSupported(type)).toBe(false),
            );

            it.each(['ARRAY', 'integer[]', '_int4', 'text[]', 'structure_code', 'record_id'])(
                'still offers the picker for %s',
                (type) => expect(isValuePickerSupported(type)).toBe(true),
            );
        });

        describe('isNestedColumnType', () => {
            it('matches parameterized containers, records and repeated fields', () => {
                expect(isNestedColumnType('ARRAY<STRING>')).toBe(true);
                expect(isNestedColumnType(' Struct < x INT64 >')).toBe(true);
                expect(isNestedColumnType('record')).toBe(true);
                expect(isNestedColumnType('INT64 REPEATED')).toBe(true);
            });

            it('leaves scalar and PostgreSQL array types alone', () => {
                expect(isNestedColumnType('ARRAY')).toBe(false);
                expect(isNestedColumnType('integer[]')).toBe(false);
                expect(isNestedColumnType('GEOGRAPHY')).toBe(false);
                expect(isNestedColumnType('')).toBe(false);
                expect(isNestedColumnType(null)).toBe(false);
                expect(isNestedColumnType(undefined)).toBe(false);
            });
        });

        describe('buildDistinctValuesQuery', () => {
            it('builds a grouped, most-frequent-first query for postgres', () => {
                expect(
                    buildDistinctValuesQuery({
                        table: 'orders',
                        schema: 'public',
                        column: 'Status',
                        driver: 'postgres',
                    }),
                ).toBe(
                    'SELECT "Status", COUNT(*) FROM "public"."orders" WHERE "Status" IS NOT NULL ' +
                        'GROUP BY "Status" ORDER BY 2 DESC, 1 LIMIT 100',
                );
            });

            it('uses backticks for mysql and mariadb', () => {
                for (const driver of ['mysql', 'mariadb']) {
                    expect(
                        buildDistinctValuesQuery({table: 'orders', column: 'status', driver}),
                    ).toBe(
                        'SELECT `status`, COUNT(*) FROM `orders` WHERE `status` IS NOT NULL ' +
                            'GROUP BY `status` ORDER BY 2 DESC, 1 LIMIT 100',
                    );
                }
            });

            it('uses double quotes for sqlite', () => {
                expect(
                    buildDistinctValuesQuery({table: 'orders', column: 'status', driver: 'sqlite'}),
                ).toBe(
                    'SELECT "status", COUNT(*) FROM "orders" WHERE "status" IS NOT NULL ' +
                        'GROUP BY "status" ORDER BY 2 DESC, 1 LIMIT 100',
                );
            });

            it('follows the identifier quote from driver capabilities', () => {
                const caps = {identifier_quote: '`', sql_dialect: 'mysql'} as DriverCapabilities;
                expect(
                    buildDistinctValuesQuery({table: 't', schema: 'db', column: 'c', driver: caps}),
                ).toBe(
                    'SELECT `c`, COUNT(*) FROM `db`.`t` WHERE `c` IS NOT NULL GROUP BY `c` ORDER BY 2 DESC, 1 LIMIT 100',
                );
            });

            it('escapes quote characters inside identifiers', () => {
                expect(
                    buildDistinctValuesQuery({table: 't', column: 'we"ird', driver: 'postgres'}),
                ).toContain('SELECT "we""ird", COUNT(*)');
                expect(
                    buildDistinctValuesQuery({table: 't', column: 'we`ird', driver: 'mysql'}),
                ).toContain('SELECT `we``ird`, COUNT(*)');
            });

            it('ANDs the current filter in parentheses', () => {
                expect(
                    buildDistinctValuesQuery({
                        table: 'orders',
                        column: 'status',
                        driver: 'sqlite',
                        where: 'a = 1 OR b = 2',
                    }),
                ).toBe(
                    'SELECT "status", COUNT(*) FROM "orders" WHERE "status" IS NOT NULL AND (a = 1 OR b = 2) ' +
                        'GROUP BY "status" ORDER BY 2 DESC, 1 LIMIT 100',
                );
            });

            it('keeps GROUP BY out of a filter that ends in a line comment', () => {
                expect(
                    buildDistinctValuesQuery({
                        table: 'orders',
                        column: 'status',
                        driver: 'mysql',
                        where: 'id > 0 -- all rows',
                    }),
                ).toBe(
                    'SELECT `status`, COUNT(*) FROM `orders` WHERE `status` IS NOT NULL AND (id > 0 -- all rows\n) ' +
                        'GROUP BY `status` ORDER BY 2 DESC, 1 LIMIT 100',
                );
            });

            it('honours a custom limit and defaults to VALUE_PICKER_LIMIT', () => {
                expect(VALUE_PICKER_LIMIT).toBe(100);
                expect(
                    buildDistinctValuesQuery({
                        table: 't',
                        column: 'c',
                        driver: 'sqlite',
                        limit: 25,
                    }),
                ).toMatch(/LIMIT 25$/);
            });
        });

        describe('buildValuePickerWhere', () => {
            it('narrows by the other complete, enabled rows when matching all', () => {
                expect(buildValuePickerWhere(filters, 'a', null, 'AND')).toBe(
                    '"priority" > 2 AND "deleted_at" IS NULL',
                );
            });

            it('skips the row being edited', () => {
                expect(buildValuePickerWhere(filters, 'b', null, 'AND')).toBe(
                    '"status" = \'open\' AND "deleted_at" IS NULL',
                );
            });

            it('does not narrow when matching any, since other rows widen the result', () => {
                expect(buildValuePickerWhere(filters, 'a', null, 'OR')).toBe('');
            });

            it('returns an empty clause when there are no other rows', () => {
                expect(buildValuePickerWhere([filters[0]], 'a', null, 'AND')).toBe('');
            });

            it('skips BETWEEN rows with a missing bound', () => {
                const rows: StructuredFilter[] = [
                    {id: 'x', column: 'c', operator: '=', value: ''},
                    {id: 'y', column: 'n', operator: 'BETWEEN', value: '1', value2: ''},
                    {id: 'z', column: 'm', operator: 'BETWEEN', value: '1', value2: '5'},
                ];
                expect(buildValuePickerWhere(rows, 'x', null, 'AND')).toBe('"m" BETWEEN 1 AND 5');
            });

            it('quotes WHERE columns like buildDistinctValuesQuery (MySQL reserved words)', () => {
                const rows: StructuredFilter[] = [
                    {id: 'edit', column: 'status', operator: '=', value: 'open'},
                    {id: 'other', column: 'order', operator: '>', value: '5'},
                ];
                expect(buildValuePickerWhere(rows, 'edit', 'mysql', 'AND')).toBe('`order` > 5');
                expect(buildValuePickerWhere(rows, 'edit', 'postgres', 'AND')).toBe('"order" > 5');
            });
        });

        describe('parseDistinctValues', () => {
            it('turns [value, count] rows into strings and numbers', () => {
                expect(
                    parseDistinctValues([
                        ['open', 12],
                        [3, '4'],
                        [true, BigInt(2)],
                        [{a: 1}, 1],
                    ]),
                ).toEqual([
                    {value: 'open', count: 12, isText: true},
                    {value: '3', count: 4, isText: false},
                    {value: 'true', count: 2, isText: false},
                    {value: '{"a":1}', count: 1, isText: false},
                ]);
            });

            it('drops NULL values and malformed rows', () => {
                expect(parseDistinctValues([[null, 5], ['x'], [], ['y', 1]])).toEqual([
                    {value: 'y', count: 1, isText: true},
                ]);
            });
        });

        describe('filterDistinctValues', () => {
            const values = [
                {value: 'Open', count: 3},
                {value: 'closed', count: 2},
                {value: 'reopened', count: 1},
            ];

            it('matches case-insensitively anywhere in the value', () => {
                expect(filterDistinctValues(values, 'OPEN').map((v) => v.value)).toEqual([
                    'Open',
                    'reopened',
                ]);
            });

            it('returns everything for a blank search', () => {
                expect(filterDistinctValues(values, '  ')).toBe(values);
            });
        });

        describe('formatPickedValue', () => {
            it('leaves plain values alone', () => {
                expect(formatPickedValue('open', 'varchar')).toBe('open');
                expect(formatPickedValue('42', 'integer')).toBe('42');
            });

            it('quotes number-like text in string columns so it is compared as text', () => {
                expect(formatPickedValue('007', 'VARCHAR(10)')).toBe("'007'");
            });

            it('quotes values with commas, edge whitespace or wrapping quotes', () => {
                expect(formatPickedValue('Paris, TX', 'text')).toBe("'Paris, TX'");
                expect(formatPickedValue(' padded', 'text')).toBe("' padded'");
                expect(formatPickedValue("'quoted'", 'text')).toBe("'''quoted'''");
                expect(formatPickedValue('"dq"', 'text')).toBe(`'"dq"'`);
                expect(formatPickedValue("O'Hare", 'text')).toBe("'O''Hare'");
            });

            it('quotes the empty string', () => {
                expect(formatPickedValue('', 'text')).toBe("''");
            });
        });

        describe('applyPickedValues', () => {
            const base: StructuredFilter = {
                id: '1',
                column: 'status',
                operator: 'LIKE',
                value: 'x%',
            };

            it('uses = for a single value', () => {
                expect(applyPickedValues(base, picks('open'), 'varchar')).toEqual({
                    ...base,
                    operator: '=',
                    value: 'open',
                });
            });

            it('uses IN for several values', () => {
                expect(applyPickedValues(base, picks('open', 'Paris, TX'), 'varchar')).toEqual({
                    ...base,
                    operator: 'IN',
                    value: "open, 'Paris, TX'",
                });
            });

            it('keeps a negated operator negated', () => {
                const neg: StructuredFilter = {...base, operator: '!='};
                expect(applyPickedValues(neg, picks('a'), 'text').operator).toBe('!=');
                expect(applyPickedValues(neg, picks('a', 'b'), 'text').operator).toBe('NOT IN');
                const notIn: StructuredFilter = {...base, operator: 'NOT IN'};
                expect(applyPickedValues(notIn, picks('a'), 'text').operator).toBe('!=');
            });

            it('leaves the filter untouched when nothing is picked', () => {
                expect(applyPickedValues(base, [], 'text')).toBe(base);
            });

            it('round-trips through buildSingleFilterClause', () => {
                const picked = applyPickedValues(
                    base,
                    picks('Paris, TX', "O'Hare", '007'),
                    'varchar',
                );
                expect(buildSingleFilterClause(picked)).toBe(
                    "status IN ('Paris, TX', 'O''Hare', '007')",
                );
            });

            // #1909: number-like values the database returned as text, in columns
            // whose type isn't a string type.
            describe('number-like text outside string columns', () => {
                const pick = (
                    column: string,
                    dataType: string,
                    rows: unknown[][],
                    driver: string,
                ) =>
                    buildSingleFilterClause(
                        applyPickedValues(
                            {id: '1', column, operator: '=', value: ''},
                            parseDistinctValues(rows),
                            dataType,
                        ),
                        driver,
                    );

                it.each([
                    ['active', "enum('0','1')", [['1', 1]], 'mysql', "active = '1'"],
                    ['active', "enum('0','1')", [['0', 2]], 'mysql', "active = '0'"],
                    [
                        'active',
                        "enum('0','1')",
                        [
                            ['0', 2],
                            ['1', 1],
                        ],
                        'mysql',
                        "active IN ('0', '1')",
                    ],
                    ['year', '', [['2025', 1]], 'sqlite', "year = '2025'"],
                    ['active_text', 'varchar(1)', [['1', 1]], 'mysql', "active_text = '1'"],
                    ['state', "enum('off','on')", [['on', 1]], 'mysql', "state = 'on'"],
                    ['level', 'int', [[20, 1]], 'mysql', '`level` = 20'],
                    ['n', '', [[2, 1]], 'sqlite', 'n = 2'],
                    ['flag', "enum('point','1')", [['1', 1]], 'mysql', "flag = '1'"],
                ])('%s %s picks %j on %s', (column, dataType, rows, driver, expected) => {
                    expect(pick(column, dataType, rows, driver)).toBe(expected);
                });

                it('leaves declared numeric columns unquoted when values arrive as text', () => {
                    // Big integers and decimals are sent as JSON strings.
                    expect(pick('id', 'bigint', [['9007199254740993', 1]], 'mysql')).toBe(
                        'id = 9007199254740993',
                    );
                    expect(pick('price', 'decimal(10,2)', [['19.90', 1]], 'mysql')).toBe(
                        'price = 19.90',
                    );
                    expect(pick('total', 'NUMERIC', [['42', 1]], 'postgres')).toBe('total = 42');
                    expect(pick('id', 'Nullable(Int64)', [['42', 1]], 'postgres')).toBe('id = 42');
                });
            });
        });

        describe('getPickedValues', () => {
            it('reads back = and IN values without their quotes', () => {
                expect(
                    getPickedValues({id: '1', column: 'c', operator: '=', value: 'open'}),
                ).toEqual(['open']);
                expect(
                    getPickedValues({
                        id: '1',
                        column: 'c',
                        operator: 'IN',
                        value: "open, 'Paris, TX', 'O''Hare'",
                    }),
                ).toEqual(['open', 'Paris, TX', "O'Hare"]);
                expect(
                    getPickedValues({id: '1', column: 'c', operator: 'NOT IN', value: '1, 2'}),
                ).toEqual(['1', '2']);
            });

            it('returns nothing for other operators or an empty value', () => {
                expect(
                    getPickedValues({id: '1', column: 'c', operator: 'LIKE', value: 'a%'}),
                ).toEqual([]);
                expect(getPickedValues({id: '1', column: 'c', operator: '=', value: ''})).toEqual(
                    [],
                );
            });
        });

        describe('splitInList', () => {
            it('splits on commas outside quotes and trims', () => {
                expect(splitInList(` a , 'b, c' ,"d,e", 'it''s'`)).toEqual([
                    'a',
                    "'b, c'",
                    '"d,e"',
                    "'it''s'",
                ]);
            });

            it('keeps an apostrophe inside an unquoted item', () => {
                expect(splitInList("O'Hare, Rome")).toEqual(["O'Hare", 'Rome']);
            });

            it('drops empty items', () => {
                expect(splitInList(',a,,')).toEqual(['a']);
                expect(splitInList('')).toEqual([]);
            });
        });
    });
});

describe('match case for text filters (issue #1164)', () => {
    const f = (
        value: string,
        operator: StructuredFilter['operator'],
        matchCase?: boolean,
    ): StructuredFilter => ({id: 'f', column: 'name', operator, value, matchCase});

    const pluginPostgres = {
        identifier_quote: '"',
        sql_dialect: 'postgres',
    } as DriverCapabilities;
    const pluginMysql = {identifier_quote: '`', sql_dialect: 'mysql'} as DriverCapabilities;
    const pluginSqlite = {identifier_quote: '"', sql_dialect: 'sqlite'} as DriverCapabilities;

    it('keeps LIKE by default and when match case is on', () => {
        for (const mc of [undefined, true]) {
            expect(buildSingleFilterClause(f('ab', 'contains', mc), 'postgres', 'always')).toBe(
                `"name" LIKE '%ab%' ESCAPE '!'`,
            );
        }
    });

    it('generates ILIKE on built-in PostgreSQL when match case is off', () => {
        expect(buildSingleFilterClause(f('ab', 'contains', false), 'postgres', 'always')).toBe(
            `"name" ILIKE '%ab%' ESCAPE '!'`,
        );
        expect(buildSingleFilterClause(f('ab', 'starts with', false), 'postgres', 'always')).toBe(
            `"name" ILIKE 'ab%' ESCAPE '!'`,
        );
        expect(buildSingleFilterClause(f('ab', 'ends with', false), 'postgres', 'always')).toBe(
            `"name" ILIKE '%ab' ESCAPE '!'`,
        );
    });

    it('generates ILIKE for a plugin declaring sql_dialect postgres', () => {
        expect(buildSingleFilterClause(f('ab', 'contains', false), pluginPostgres, 'always')).toBe(
            `"name" ILIKE '%ab%' ESCAPE '!'`,
        );
        expect(buildSingleFilterClause(f('ab', 'contains'), pluginPostgres, 'always')).toBe(
            `"name" LIKE '%ab%' ESCAPE '!'`,
        );
    });

    it('escapes %, _, quotes and the escape character the same in both modes', () => {
        const value = "50%_a!b'c";
        const expected = `'%50!%!_a!!b''c%' ESCAPE '!'`;
        expect(buildSingleFilterClause(f(value, 'contains', true), 'postgres', 'always')).toBe(
            `"name" LIKE ${expected}`,
        );
        expect(buildSingleFilterClause(f(value, 'contains', false), 'postgres', 'always')).toBe(
            `"name" ILIKE ${expected}`,
        );
    });

    it('does not change other dialects, even if the flag is set', () => {
        for (const driver of ['mysql', 'sqlite', 'mssql', pluginMysql, pluginSqlite]) {
            expect(buildSingleFilterClause(f('a_b', 'contains', false), driver, 'always')).toBe(
                buildSingleFilterClause(f('a_b', 'contains'), driver, 'always'),
            );
            expect(
                buildSingleFilterClause(f('a_b', 'contains', false), driver, 'always'),
            ).not.toContain('ILIKE');
        }
    });

    it('leaves raw LIKE / NOT LIKE operators untouched', () => {
        expect(buildSingleFilterClause(f('a%', 'LIKE', false), 'postgres', 'always')).toBe(
            `"name" LIKE 'a%'`,
        );
    });

    it('applies per filter through buildStructuredFilterClause', () => {
        const filters = [f('a', 'contains', false), f('b', 'contains')];
        expect(buildStructuredFilterClause(filters, 'postgres', 'AND', 'always')).toBe(
            `"name" ILIKE '%a%' ESCAPE '!' AND "name" LIKE '%b%' ESCAPE '!'`,
        );
    });

    it('supportsMatchCaseToggle follows the declared dialect, not the driver id', () => {
        expect(supportsMatchCaseToggle('postgres')).toBe(true);
        expect(supportsMatchCaseToggle(pluginPostgres)).toBe(true);
        expect(supportsMatchCaseToggle({identifier_quote: '"'} as DriverCapabilities)).toBe(true);
        expect(supportsMatchCaseToggle('mysql')).toBe(false);
        expect(supportsMatchCaseToggle(pluginMysql)).toBe(false);
        expect(supportsMatchCaseToggle(pluginSqlite)).toBe(false);
        expect(supportsMatchCaseToggle(null)).toBe(false);
    });
});

describe('filter values with lone or unbalanced quotes', () => {
    const filter = (
        value: string,
        operator: StructuredFilter['operator'] = '=',
    ): StructuredFilter => ({
        id: 'q',
        column: 'ch',
        operator,
        value,
    });

    it.each(['postgres', 'mysql', 'sqlite'])(
        'quotes a lone apostrophe or double quote on %s',
        (driver) => {
            expect(buildSingleFilterClause(filter("'"), driver)).toBe("ch = ''''");
            expect(buildSingleFilterClause(filter('"'), driver)).toBe(`ch = '"'`);
            expect(buildSingleFilterClause(filter("'", 'IN'), driver)).toBe("ch IN ('''')");
            expect(buildSingleFilterClause(filter('"', 'IN'), driver)).toBe(`ch IN ('"')`);
        },
    );

    it('quotes a lone apostrophe on backslash-escape dialects', () => {
        expect(buildSingleFilterClause(filter("'"), GOOGLESQL_CAPS, 'always')).toBe("`ch` = '\\''");
        expect(buildSingleFilterClause(filter('"', 'IN'), GOOGLESQL_CAPS, 'always')).toBe(
            "`ch` IN ('\"')",
        );
    });

    it('quotes values that start and end with a quote but contain an unescaped interior quote', () => {
        expect(buildSingleFilterClause(filter("'don't'"), 'postgres')).toBe("ch = '''don''t'''");
        expect(buildSingleFilterClause(filter("'don't'"), GOOGLESQL_CAPS, 'always')).toBe(
            "`ch` = '\\'don\\'t\\''",
        );
        expect(buildSingleFilterClause(filter('"a"b"'), 'postgres')).toBe(`ch = '"a"b"'`);
        expect(buildSingleFilterClause(filter('"a"b"', 'IN'), 'postgres')).toBe(`ch IN ('"a"b"')`);
    });

    it('does not strip outer quotes from unbalanced literals in getPickedValues', () => {
        expect(getPickedValues(filter("'don't'"))).toEqual(["'don't'"]);
        expect(getPickedValues(filter('"a"b"'))).toEqual(['"a"b"']);
        expect(getPickedValues(filter("'O''Brien'"))).toEqual(["O'Brien"]);
        expect(getPickedValues(filter("''''"))).toEqual(["'"]);
    });
});
