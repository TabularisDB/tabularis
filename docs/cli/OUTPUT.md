# CLI output formats and exit codes

The CLI data commands (`connections`, `capabilities` and `query`, tracked in #2054) share one output contract. Scripts can rely on it to tell an empty result from a failed or truncated one.

## Streams

- stdout holds only data.
- Logs, `--debug` output, the table footer and truncation notes go to stderr.
- Tabularis never writes prompts or terminal escape sequences to stdout.

## Formats

Choose a format with `--format table|json|jsonl|csv`.

### `json`

One object. Columns are ordered and rows are arrays, so two columns with the same name keep both values:

```json
{"columns":[{"name":"id"},{"name":"id"}],"rows":[[1,2]],"row_count":1,"limit":100,"truncated":false}
```

- `limit` is the effective row cap, or `null` when there is no cap.
- When rows or values are missing, `truncated` is `true` and `truncated_by` gives the reason:
  - `limit`: the row limit stopped the result.
  - `driver`: the driver returned only part of the result.
  - `value`: a binary value is only its 10 KiB preview.

### `jsonl`

JSON Lines: a header, one array per row, then an end record:

```
{"kind":"header","columns":[{"name":"id"},{"name":"id"}]}
[1,2]
{"kind":"end","row_count":1,"limit":100,"truncated":false}
```

The end record repeats `row_count`, `limit`, `truncated` and `truncated_by`. If it is missing, the output stopped early.

### `csv`

- The header row is always written, also for zero rows. Duplicate names are kept.
- Fields that contain a comma, a quote, CR or LF are quoted as in RFC 4180. Quotes are doubled.
- NULL is an empty field. An empty string is `""`, as in PostgreSQL `COPY`.
- Numbers, booleans, arrays and objects are written as their JSON text.
- Lines end with LF.

### `table`

An aligned text table for terminals. Control characters in values and column names are shown as escapes, such as `\n` or `\u{1b}`. The row count goes to stderr.

## Values

Values are the same as in MCP results:

| Database value | Output |
|---|---|
| NULL | `null` (empty field in CSV, `NULL` in a table) |
| Integer beyond ±(2^53 − 1) | Decimal string, such as `"9007199254740993"` |
| Binary | `BLOB:<size>:<mime>:<base64>` string. Above 10 KiB, only the first 10 KiB are included. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success, including zero rows |
| 1 | Internal error (config, keychain, I/O) |
| 2 | Bad input or usage |
| 3 | Connection not found, or CLI access is off. A hidden connection looks the same as a missing one. |
| 4 | Connection or query failed |
| 5 | Incomplete output: what was written is valid, but rows or values were cut |
| 130 | Interrupted (SIGINT) |
| 141 | The reader closed stdout, for example `\| head -n 1`. Tabularis stops without a message. |

For a truncated result, `json` and `jsonl` set `truncated` and `table` and `csv` write one line to stderr. All formats exit with 5. If you only want a sample, put a `LIMIT` in the SQL.

## For contributors

The format-neutral table and the failure kinds are in `src-tauri/src/application/output.rs`. The renderers, the exit codes and the stdout writer are in `src-tauri/src/transport/cli/`. `src-tauri/tests/cli_output.rs` checks the contract through the binary with a hidden `__output-fixture` command. Only debug builds have this command.
