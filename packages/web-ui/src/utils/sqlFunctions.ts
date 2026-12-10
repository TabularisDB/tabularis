import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {isMysqlDialect} from './identifiers';

/** A built-in SQL function offered by autocomplete. */
export interface SqlFunctionInfo {
    /** Canonical uppercase name, as typed before the opening parenthesis. */
    readonly name: string;
    /** Call syntax shown as the completion detail. */
    readonly signature: string;
    /** One-line description shown in the completion documentation. */
    readonly description: string;
}

type DriverRef = string | PluginManifest | DriverCapabilities | null | undefined;

const fn = (name: string, signature: string, description: string): SqlFunctionInfo => ({
    name,
    signature,
    description,
});

/**
 * Built-in MySQL 8 functions (also valid on MariaDB unless noted by the
 * server). Operators (`DIV`, `LIKE`, `MEMBER OF`) and words that are already
 * shared keywords are left to the keyword list.
 */
export const MYSQL_FUNCTIONS: readonly SqlFunctionInfo[] = [
    // Aggregate
    fn('AVG', 'AVG([DISTINCT] expr)', 'Average of the non-NULL values.'),
    fn('BIT_AND', 'BIT_AND(expr)', 'Bitwise AND of all bits in expr.'),
    fn('BIT_OR', 'BIT_OR(expr)', 'Bitwise OR of all bits in expr.'),
    fn('BIT_XOR', 'BIT_XOR(expr)', 'Bitwise XOR of all bits in expr.'),
    fn('COUNT', 'COUNT([DISTINCT] expr | *)', 'Number of rows, or of non-NULL values of expr.'),
    fn(
        'GROUP_CONCAT',
        'GROUP_CONCAT([DISTINCT] expr [ORDER BY col [ASC|DESC]] [SEPARATOR str])',
        "Concatenates the non-NULL values of a group into one string (default separator ','), truncated at group_concat_max_len.",
    ),
    fn(
        'JSON_ARRAYAGG',
        'JSON_ARRAYAGG(col_or_expr)',
        'Aggregates a result set into a single JSON array.',
    ),
    fn(
        'JSON_OBJECTAGG',
        'JSON_OBJECTAGG(key, value)',
        'Aggregates key/value pairs into a single JSON object.',
    ),
    fn('MAX', 'MAX([DISTINCT] expr)', 'Maximum value.'),
    fn('MIN', 'MIN([DISTINCT] expr)', 'Minimum value.'),
    fn('STD', 'STD(expr)', 'Population standard deviation.'),
    fn('STDDEV', 'STDDEV(expr)', 'Population standard deviation.'),
    fn('STDDEV_POP', 'STDDEV_POP(expr)', 'Population standard deviation.'),
    fn('STDDEV_SAMP', 'STDDEV_SAMP(expr)', 'Sample standard deviation.'),
    fn('SUM', 'SUM([DISTINCT] expr)', 'Sum of the values.'),
    fn('VAR_POP', 'VAR_POP(expr)', 'Population variance.'),
    fn('VAR_SAMP', 'VAR_SAMP(expr)', 'Sample variance.'),
    fn('VARIANCE', 'VARIANCE(expr)', 'Population variance.'),

    // Window
    fn(
        'CUME_DIST',
        'CUME_DIST() OVER (...)',
        'Cumulative distribution of a value within its partition.',
    ),
    fn('DENSE_RANK', 'DENSE_RANK() OVER (...)', 'Rank within the partition, without gaps.'),
    fn(
        'FIRST_VALUE',
        'FIRST_VALUE(expr) OVER (...)',
        'Value of expr from the first row of the window frame.',
    ),
    fn(
        'LAG',
        'LAG(expr [, N [, default]]) OVER (...)',
        'Value of expr from the row N rows before the current row.',
    ),
    fn(
        'LAST_VALUE',
        'LAST_VALUE(expr) OVER (...)',
        'Value of expr from the last row of the window frame.',
    ),
    fn(
        'LEAD',
        'LEAD(expr [, N [, default]]) OVER (...)',
        'Value of expr from the row N rows after the current row.',
    ),
    fn(
        'NTH_VALUE',
        'NTH_VALUE(expr, N) OVER (...)',
        'Value of expr from the N-th row of the window frame.',
    ),
    fn('NTILE', 'NTILE(N) OVER (...)', 'Bucket number of the current row within N buckets.'),
    fn('PERCENT_RANK', 'PERCENT_RANK() OVER (...)', 'Percentage rank of the current row.'),
    fn('RANK', 'RANK() OVER (...)', 'Rank within the partition, with gaps.'),
    fn('ROW_NUMBER', 'ROW_NUMBER() OVER (...)', 'Number of the current row within its partition.'),

    // Control flow and NULL handling
    fn('COALESCE', 'COALESCE(value, ...)', 'First non-NULL argument.'),
    fn('IF', 'IF(cond, then_expr, else_expr)', 'then_expr when cond is true, else else_expr.'),
    fn('IFNULL', 'IFNULL(expr1, expr2)', 'expr1 if it is not NULL, else expr2.'),
    fn('NULLIF', 'NULLIF(expr1, expr2)', 'NULL if expr1 = expr2, else expr1.'),
    fn('GREATEST', 'GREATEST(value1, value2, ...)', 'Largest argument.'),
    fn('LEAST', 'LEAST(value1, value2, ...)', 'Smallest argument.'),
    fn('ISNULL', 'ISNULL(expr)', '1 if expr is NULL, else 0.'),

    // String
    fn('ASCII', 'ASCII(str)', 'Numeric code of the leftmost character.'),
    fn('BIN', 'BIN(N)', 'Binary string representation of N.'),
    fn('BIT_LENGTH', 'BIT_LENGTH(str)', 'Length of str in bits.'),
    fn('CHAR', 'CHAR(N, ... [USING charset])', 'Characters for the given integer codes.'),
    fn('CHAR_LENGTH', 'CHAR_LENGTH(str)', 'Length of str in characters.'),
    fn('CONCAT', 'CONCAT(str1, str2, ...)', 'Concatenates strings; NULL if any argument is NULL.'),
    fn(
        'CONCAT_WS',
        'CONCAT_WS(separator, str1, str2, ...)',
        'Concatenates with a separator, skipping NULLs.',
    ),
    fn('ELT', 'ELT(N, str1, str2, ...)', 'The N-th string argument.'),
    fn('FIELD', 'FIELD(str, str1, str2, ...)', 'Index of str in the argument list (0 if absent).'),
    fn('FIND_IN_SET', 'FIND_IN_SET(str, strlist)', 'Position of str in a comma-separated list.'),
    fn('FORMAT', 'FORMAT(X, D [, locale])', 'Formats X with D decimals and thousands separators.'),
    fn('FROM_BASE64', 'FROM_BASE64(str)', 'Decodes a base64 string.'),
    fn('HEX', 'HEX(str_or_N)', 'Hexadecimal representation.'),
    fn('INSTR', 'INSTR(str, substr)', 'Position of the first occurrence of substr.'),
    fn('LCASE', 'LCASE(str)', 'Synonym for LOWER().'),
    fn('LEFT', 'LEFT(str, len)', 'Leftmost len characters.'),
    fn('LENGTH', 'LENGTH(str)', 'Length of str in bytes.'),
    fn('LOCATE', 'LOCATE(substr, str [, pos])', 'Position of substr in str, optionally from pos.'),
    fn('LOWER', 'LOWER(str)', 'Lowercase string.'),
    fn('LPAD', 'LPAD(str, len, padstr)', 'Left-pads str to len characters.'),
    fn('LTRIM', 'LTRIM(str)', 'Removes leading spaces.'),
    fn('MID', 'MID(str, pos [, len])', 'Synonym for SUBSTRING().'),
    fn('OCT', 'OCT(N)', 'Octal string representation of N.'),
    fn('ORD', 'ORD(str)', 'Code of the leftmost (multibyte) character.'),
    fn('QUOTE', 'QUOTE(str)', 'Escapes str for use in an SQL statement.'),
    fn(
        'REGEXP_INSTR',
        'REGEXP_INSTR(expr, pat [, pos [, occurrence [, return_option [, match_type]]]])',
        'Start index of the substring matching the regular expression.',
    ),
    fn(
        'REGEXP_LIKE',
        'REGEXP_LIKE(expr, pat [, match_type])',
        '1 if expr matches the regular expression.',
    ),
    fn(
        'REGEXP_REPLACE',
        'REGEXP_REPLACE(expr, pat, repl [, pos [, occurrence [, match_type]]])',
        'Replaces substrings matching the regular expression.',
    ),
    fn(
        'REGEXP_SUBSTR',
        'REGEXP_SUBSTR(expr, pat [, pos [, occurrence [, match_type]]])',
        'Substring matching the regular expression.',
    ),
    fn('REPEAT', 'REPEAT(str, count)', 'str repeated count times.'),
    fn('REPLACE', 'REPLACE(str, from_str, to_str)', 'Replaces all occurrences of from_str.'),
    fn('REVERSE', 'REVERSE(str)', 'Reversed string.'),
    fn('RIGHT', 'RIGHT(str, len)', 'Rightmost len characters.'),
    fn('RPAD', 'RPAD(str, len, padstr)', 'Right-pads str to len characters.'),
    fn('RTRIM', 'RTRIM(str)', 'Removes trailing spaces.'),
    fn('SOUNDEX', 'SOUNDEX(str)', 'Soundex string.'),
    fn('SPACE', 'SPACE(N)', 'String of N spaces.'),
    fn('STRCMP', 'STRCMP(expr1, expr2)', '0 if equal, -1 if expr1 < expr2, else 1.'),
    fn('SUBSTR', 'SUBSTR(str, pos [, len])', 'Synonym for SUBSTRING().'),
    fn('SUBSTRING', 'SUBSTRING(str, pos [, len])', 'Substring starting at pos (1-based).'),
    fn(
        'SUBSTRING_INDEX',
        'SUBSTRING_INDEX(str, delim, count)',
        'Substring before count occurrences of delim (after them when count is negative).',
    ),
    fn('TO_BASE64', 'TO_BASE64(str)', 'Base64-encodes str.'),
    fn(
        'TRIM',
        'TRIM([{BOTH|LEADING|TRAILING} [remstr] FROM] str)',
        'Removes leading and/or trailing characters.',
    ),
    fn('UCASE', 'UCASE(str)', 'Synonym for UPPER().'),
    fn('UNHEX', 'UNHEX(str)', 'Interprets pairs of hex digits as bytes.'),
    fn('UPPER', 'UPPER(str)', 'Uppercase string.'),

    // Numeric
    fn('ABS', 'ABS(X)', 'Absolute value.'),
    fn('ACOS', 'ACOS(X)', 'Arc cosine.'),
    fn('ASIN', 'ASIN(X)', 'Arc sine.'),
    fn('ATAN', 'ATAN(X) | ATAN(Y, X)', 'Arc tangent.'),
    fn('ATAN2', 'ATAN2(Y, X)', 'Arc tangent of Y/X.'),
    fn('CEIL', 'CEIL(X)', 'Smallest integer not less than X.'),
    fn('CEILING', 'CEILING(X)', 'Smallest integer not less than X.'),
    fn('CONV', 'CONV(N, from_base, to_base)', 'Converts between number bases.'),
    fn('COS', 'COS(X)', 'Cosine.'),
    fn('COT', 'COT(X)', 'Cotangent.'),
    fn('CRC32', 'CRC32(expr)', 'Cyclic redundancy check value.'),
    fn('DEGREES', 'DEGREES(X)', 'Radians to degrees.'),
    fn('EXP', 'EXP(X)', 'e raised to the power X.'),
    fn('FLOOR', 'FLOOR(X)', 'Largest integer not greater than X.'),
    fn('LN', 'LN(X)', 'Natural logarithm.'),
    fn('LOG', 'LOG(X) | LOG(B, X)', 'Natural logarithm, or logarithm of X to base B.'),
    fn('LOG10', 'LOG10(X)', 'Base-10 logarithm.'),
    fn('LOG2', 'LOG2(X)', 'Base-2 logarithm.'),
    fn('MOD', 'MOD(N, M)', 'Remainder of N divided by M.'),
    fn('PI', 'PI()', 'The value of pi.'),
    fn('POW', 'POW(X, Y)', 'X raised to the power Y.'),
    fn('POWER', 'POWER(X, Y)', 'X raised to the power Y.'),
    fn('RADIANS', 'RADIANS(X)', 'Degrees to radians.'),
    fn('RAND', 'RAND([seed])', 'Random float in [0, 1).'),
    fn('ROUND', 'ROUND(X [, D])', 'Rounds X to D decimals (default 0).'),
    fn('SIGN', 'SIGN(X)', '-1, 0 or 1 depending on the sign of X.'),
    fn('SIN', 'SIN(X)', 'Sine.'),
    fn('SQRT', 'SQRT(X)', 'Square root.'),
    fn('TAN', 'TAN(X)', 'Tangent.'),
    fn('TRUNCATE', 'TRUNCATE(X, D)', 'X truncated to D decimals.'),

    // Date and time
    fn('ADDDATE', 'ADDDATE(date, INTERVAL expr unit)', 'Adds an interval to a date.'),
    fn('ADDTIME', 'ADDTIME(expr1, expr2)', 'Adds a time to a time or datetime.'),
    fn('CONVERT_TZ', 'CONVERT_TZ(dt, from_tz, to_tz)', 'Converts a datetime between time zones.'),
    fn('CURDATE', 'CURDATE()', 'Current date.'),
    fn('CURRENT_DATE', 'CURRENT_DATE()', 'Current date.'),
    fn('CURRENT_TIME', 'CURRENT_TIME([fsp])', 'Current time.'),
    fn('CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP([fsp])', 'Current date and time.'),
    fn('CURTIME', 'CURTIME([fsp])', 'Current time.'),
    fn('DATE', 'DATE(expr)', 'Date part of a date or datetime.'),
    fn('DATE_ADD', 'DATE_ADD(date, INTERVAL expr unit)', 'Adds an interval to a date.'),
    fn('DATE_FORMAT', 'DATE_FORMAT(date, format)', "Formats a date, e.g. '%Y-%m-%d %H:%i:%s'."),
    fn('DATE_SUB', 'DATE_SUB(date, INTERVAL expr unit)', 'Subtracts an interval from a date.'),
    fn('DATEDIFF', 'DATEDIFF(expr1, expr2)', 'Days between two dates (expr1 - expr2).'),
    fn('DAY', 'DAY(date)', 'Day of the month (1-31).'),
    fn('DAYNAME', 'DAYNAME(date)', 'Name of the weekday.'),
    fn('DAYOFMONTH', 'DAYOFMONTH(date)', 'Day of the month (1-31).'),
    fn('DAYOFWEEK', 'DAYOFWEEK(date)', 'Weekday index (1 = Sunday).'),
    fn('DAYOFYEAR', 'DAYOFYEAR(date)', 'Day of the year (1-366).'),
    fn('EXTRACT', 'EXTRACT(unit FROM date)', 'Extracts part of a date.'),
    fn('FROM_DAYS', 'FROM_DAYS(N)', 'Date from a day number.'),
    fn(
        'FROM_UNIXTIME',
        'FROM_UNIXTIME(unix_timestamp [, format])',
        'Datetime from a Unix timestamp.',
    ),
    fn('HOUR', 'HOUR(time)', 'Hour part.'),
    fn('LAST_DAY', 'LAST_DAY(date)', 'Last day of the month.'),
    fn('MAKEDATE', 'MAKEDATE(year, dayofyear)', 'Date from a year and day of the year.'),
    fn('MAKETIME', 'MAKETIME(hour, minute, second)', 'Time from its parts.'),
    fn('MICROSECOND', 'MICROSECOND(expr)', 'Microseconds part.'),
    fn('MINUTE', 'MINUTE(time)', 'Minute part.'),
    fn('MONTH', 'MONTH(date)', 'Month (1-12).'),
    fn('MONTHNAME', 'MONTHNAME(date)', 'Name of the month.'),
    fn('NOW', 'NOW([fsp])', 'Current date and time (at statement start).'),
    fn('PERIOD_ADD', 'PERIOD_ADD(P, N)', 'Adds N months to period P (YYMM or YYYYMM).'),
    fn('PERIOD_DIFF', 'PERIOD_DIFF(P1, P2)', 'Months between two periods.'),
    fn('QUARTER', 'QUARTER(date)', 'Quarter (1-4).'),
    fn('SEC_TO_TIME', 'SEC_TO_TIME(seconds)', "Seconds to 'hh:mm:ss'."),
    fn('SECOND', 'SECOND(time)', 'Second part.'),
    fn('STR_TO_DATE', 'STR_TO_DATE(str, format)', 'Parses a string into a date/time using format.'),
    fn('SUBDATE', 'SUBDATE(date, INTERVAL expr unit)', 'Subtracts an interval from a date.'),
    fn('SUBTIME', 'SUBTIME(expr1, expr2)', 'Subtracts a time.'),
    fn('SYSDATE', 'SYSDATE([fsp])', 'Time at which the function executes.'),
    fn('TIME', 'TIME(expr)', 'Time part.'),
    fn('TIME_FORMAT', 'TIME_FORMAT(time, format)', 'Formats a time.'),
    fn('TIME_TO_SEC', 'TIME_TO_SEC(time)', 'Time to seconds.'),
    fn('TIMEDIFF', 'TIMEDIFF(expr1, expr2)', 'expr1 - expr2 as a time value.'),
    fn('TIMESTAMP', 'TIMESTAMP(expr [, expr2])', 'Datetime from expr, optionally plus a time.'),
    fn(
        'TIMESTAMPADD',
        'TIMESTAMPADD(unit, interval, datetime)',
        'Adds an integer interval in unit.',
    ),
    fn('TIMESTAMPDIFF', 'TIMESTAMPDIFF(unit, dt1, dt2)', 'dt2 - dt1 in the given unit.'),
    fn('TO_DAYS', 'TO_DAYS(date)', 'Day number since year 0.'),
    fn('TO_SECONDS', 'TO_SECONDS(expr)', 'Seconds since year 0.'),
    fn('UNIX_TIMESTAMP', 'UNIX_TIMESTAMP([date])', 'Unix timestamp.'),
    fn('UTC_DATE', 'UTC_DATE()', 'Current UTC date.'),
    fn('UTC_TIME', 'UTC_TIME([fsp])', 'Current UTC time.'),
    fn('UTC_TIMESTAMP', 'UTC_TIMESTAMP([fsp])', 'Current UTC date and time.'),
    fn('WEEK', 'WEEK(date [, mode])', 'Week number.'),
    fn('WEEKDAY', 'WEEKDAY(date)', 'Weekday index (0 = Monday).'),
    fn('WEEKOFYEAR', 'WEEKOFYEAR(date)', 'Calendar week (1-53).'),
    fn('YEAR', 'YEAR(date)', 'Year.'),
    fn('YEARWEEK', 'YEARWEEK(date [, mode])', 'Year and week.'),

    // JSON
    fn('JSON_ARRAY', 'JSON_ARRAY(val, ...)', 'Builds a JSON array.'),
    fn(
        'JSON_ARRAY_APPEND',
        'JSON_ARRAY_APPEND(doc, path, val [, path, val] ...)',
        'Appends values to arrays in a JSON document.',
    ),
    fn(
        'JSON_ARRAY_INSERT',
        'JSON_ARRAY_INSERT(doc, path, val [, path, val] ...)',
        'Inserts into arrays in a JSON document.',
    ),
    fn(
        'JSON_CONTAINS',
        'JSON_CONTAINS(target, candidate [, path])',
        '1 if candidate is contained in target.',
    ),
    fn(
        'JSON_CONTAINS_PATH',
        "JSON_CONTAINS_PATH(doc, 'one'|'all', path, ...)",
        '1 if the document contains data at the path(s).',
    ),
    fn('JSON_DEPTH', 'JSON_DEPTH(doc)', 'Maximum depth of a JSON document.'),
    fn(
        'JSON_EXTRACT',
        'JSON_EXTRACT(doc, path [, path] ...)',
        "Data at the path(s); same as col->'$.path'.",
    ),
    fn(
        'JSON_INSERT',
        'JSON_INSERT(doc, path, val [, path, val] ...)',
        'Inserts values without replacing existing ones.',
    ),
    fn('JSON_KEYS', 'JSON_KEYS(doc [, path])', 'Keys of the top-level (or path) object.'),
    fn('JSON_LENGTH', 'JSON_LENGTH(doc [, path])', 'Number of elements.'),
    fn('JSON_MERGE_PATCH', 'JSON_MERGE_PATCH(doc, doc, ...)', 'RFC 7396 merge of JSON documents.'),
    fn(
        'JSON_MERGE_PRESERVE',
        'JSON_MERGE_PRESERVE(doc, doc, ...)',
        'Merges JSON documents, keeping duplicate keys as arrays.',
    ),
    fn('JSON_OBJECT', 'JSON_OBJECT(key, val [, key, val] ...)', 'Builds a JSON object.'),
    fn(
        'JSON_OVERLAPS',
        'JSON_OVERLAPS(doc1, doc2)',
        '1 if the documents share any key/value or array element.',
    ),
    fn('JSON_PRETTY', 'JSON_PRETTY(doc)', 'Pretty-printed JSON.'),
    fn('JSON_QUOTE', 'JSON_QUOTE(str)', 'Quotes a string as a JSON value.'),
    fn('JSON_REMOVE', 'JSON_REMOVE(doc, path [, path] ...)', 'Removes data at the path(s).'),
    fn(
        'JSON_REPLACE',
        'JSON_REPLACE(doc, path, val [, path, val] ...)',
        'Replaces existing values only.',
    ),
    fn(
        'JSON_SEARCH',
        "JSON_SEARCH(doc, 'one'|'all', search_str [, escape [, path] ...])",
        'Path to the matching string.',
    ),
    fn('JSON_SET', 'JSON_SET(doc, path, val [, path, val] ...)', 'Inserts or replaces values.'),
    fn(
        'JSON_TABLE',
        'JSON_TABLE(expr, path COLUMNS (...)) AS alias',
        'Turns JSON data into a relational table.',
    ),
    fn('JSON_TYPE', 'JSON_TYPE(json_val)', 'Type of a JSON value.'),
    fn('JSON_UNQUOTE', 'JSON_UNQUOTE(json_val)', "Unquotes a JSON value; same as col->>'$.path'."),
    fn('JSON_VALID', 'JSON_VALID(val)', '1 if val is valid JSON.'),
    fn('JSON_VALUE', 'JSON_VALUE(doc, path [RETURNING type])', 'Scalar at path, optionally cast.'),

    // Cast and conversion
    fn(
        'CAST',
        'CAST(expr AS type)',
        'Converts expr to type (CHAR, SIGNED, UNSIGNED, DECIMAL, DATE, DATETIME, JSON, ...).',
    ),
    fn(
        'CONVERT',
        'CONVERT(expr, type) | CONVERT(expr USING charset)',
        'Converts a value to a type or character set.',
    ),

    // Information and miscellaneous
    fn('BENCHMARK', 'BENCHMARK(count, expr)', 'Executes expr count times.'),
    fn('BIN_TO_UUID', 'BIN_TO_UUID(bin [, swap_flag])', 'BINARY(16) to UUID string.'),
    fn('CHARSET', 'CHARSET(str)', 'Character set of the argument.'),
    fn('COLLATION', 'COLLATION(str)', 'Collation of the argument.'),
    fn('CONNECTION_ID', 'CONNECTION_ID()', 'Connection (thread) ID.'),
    fn('CURRENT_USER', 'CURRENT_USER()', 'Authenticated user name and host.'),
    fn('DATABASE', 'DATABASE()', 'Default (current) database.'),
    fn('INET_ATON', 'INET_ATON(expr)', 'IPv4 address to integer.'),
    fn('INET_NTOA', 'INET_NTOA(expr)', 'Integer to IPv4 address.'),
    fn('INET6_ATON', 'INET6_ATON(expr)', 'IPv4/IPv6 address to binary.'),
    fn('INET6_NTOA', 'INET6_NTOA(expr)', 'Binary to IPv4/IPv6 address.'),
    fn('IS_UUID', 'IS_UUID(str)', '1 if str is a valid UUID.'),
    fn(
        'LAST_INSERT_ID',
        'LAST_INSERT_ID([expr])',
        'Last AUTO_INCREMENT value generated on this connection.',
    ),
    fn('MD5', 'MD5(str)', 'MD5 checksum.'),
    fn('ROW_COUNT', 'ROW_COUNT()', 'Rows affected by the previous statement.'),
    fn('SHA1', 'SHA1(str)', 'SHA-1 checksum.'),
    fn('SHA2', 'SHA2(str, hash_length)', 'SHA-2 checksum (224, 256, 384 or 512 bits).'),
    fn('SLEEP', 'SLEEP(seconds)', 'Sleeps for the given number of seconds.'),
    fn('USER', 'USER()', 'Client-provided user name and host.'),
    fn('UUID', 'UUID()', 'Generates a UUID.'),
    fn('UUID_SHORT', 'UUID_SHORT()', 'Generates a 64-bit unique integer.'),
    fn('UUID_TO_BIN', 'UUID_TO_BIN(uuid [, swap_flag])', 'UUID string to BINARY(16).'),
    fn('VERSION', 'VERSION()', 'Server version.'),
];

const NO_FUNCTIONS: readonly SqlFunctionInfo[] = [];

/**
 * Built-in functions autocomplete offers for a driver, chosen by its SQL
 * dialect (`sql_dialect` on capabilities or a manifest, or a bare builtin
 * driver id). Only the MySQL dialect has a catalogue for now; other dialects
 * get an empty list and keep their declared `sql_syntax.functions`.
 */
export function dialectFunctions(driver: DriverRef): readonly SqlFunctionInfo[] {
    return isMysqlDialect(driver) ? MYSQL_FUNCTIONS : NO_FUNCTIONS;
}

/**
 * The catalogue entries to render as function completions: those whose name
 * is not already one of `words` (shared or declared keywords), keyed by name.
 * A keyword such as `INSERT` or `IF` keeps its keyword completion so typing
 * it does not insert a call.
 */
export function functionCompletions(
    functions: readonly SqlFunctionInfo[],
    words: readonly string[],
): ReadonlyMap<string, SqlFunctionInfo> {
    const taken = new Set(words);
    const result = new Map<string, SqlFunctionInfo>();
    for (const info of functions) {
        if (!taken.has(info.name)) result.set(info.name, info);
    }
    return result;
}

/**
 * Insert text for a function completion. A function called with parentheses
 * becomes a snippet that leaves the cursor between them; `text` is the
 * displayed name after the keyword-case setting is applied.
 */
export function functionInsertText(
    info: SqlFunctionInfo,
    text: string,
): {insertText: string; asSnippet: boolean} {
    return info.signature.startsWith(`${info.name}(`)
        ? {insertText: `${text}($0)`, asSnippet: true}
        : {insertText: text, asSnippet: false};
}
