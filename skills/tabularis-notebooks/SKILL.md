---
name: tabularis-notebooks
description: >-
  Use when creating, editing, reviewing, or validating portable
  .tabularis-notebook JSON files (SQL and Markdown cells, typed or raw
  parameters, aliases, charts, KPI cards, and row-count checks) without
  requiring live database or MCP access.
---

# Tabularis SQL notebooks

Create and edit portable `.tabularis-notebook` JSON files directly on disk.
This workflow is independent of live database access and works with MCP
disconnected.

Creating, editing, or opening a notebook **never** implies permission to run
its SQL. Do not execute queries or invoke MCP tools unless the user explicitly
asks for live database work — for explicitly requested live queries or schema
inspection, use the `tabularis-database` skill and Tabularis's MCP approvals.

Never embed credentials, connection strings, tokens, `result` payloads,
`history`, or private/production data in a notebook file. Omit machine-specific
`connectionId` and local cell `id` fields in portable notebooks.

## File format (`.tabularis-notebook`)

Top-level JSON object:

- `version`: integer — write `2` for new files (current Tabularis writes `2`
  and reads `1` and `2`; the importer accepts any numeric `version` without
  warning, so treat `version > 2` as an agent safeguard rather than an app
  rejection).
- `title`: string — notebook title.
- `createdAt`: ISO-8601 UTC timestamp string (e.g. `"2026-01-15T00:00:00.000Z"`).
- `cells`: ordered array of cell objects (`type`: `"markdown"` | `"sql"`,
  `content`: string).
- `params` *(optional)*: array of parameter objects (omit when empty).
- `stopOnError` *(optional)*: `true` to halt `Run All` on first error (omit
  when false).

Optional cell fields:

- Common: `name` (display title in header/outline), `isCollapsed` (`true`),
  `includeInReport` (`false` to omit from Report view).
- SQL-only:
  - `alias`: unique result identifier (`^[A-Za-z_][A-Za-z0-9_]*$`, max 63 chars,
    case-insensitively unique, never `cell_<N>`). Invalid or duplicate aliases
    cause Tabularis to reject the entire file on import.
  - `schema`: per-cell database/schema override string.
  - `chartConfig`:
    `{ "type": "bar" | "line" | "pie", "labelColumn": "<col>", "valueColumns": ["<col>", ...] }`
    (`valueColumns` must be non-empty strings); paired with optional
    `isChartVisible` boolean.
  - `kpiConfig`:
    `{ "column": "<col>", "label"?: "<text>", "decimals"?: 0..20, "prefix"?: "<text>", "suffix"?: "<text>" }`;
    paired with optional `isKpiVisible` boolean.
  - `rowCountCheck`: `{ "kind": "zero" }` | `{ "kind": "atLeastOne" }` |
    `{ "kind": "exactly", "count": <non-negative integer> }`.
  - Execution/layout flags: `isParallel`, `isDisabled`, `isQueryCollapsed`,
    `isResultCollapsed`, `isQueryPlanVisible`.

## Parameters and cell references

- Every parameter needs `name` (`^\w+$`) and **`value` as a string** (even for
  numbers and booleans). On import, a non-string `value`, non-boolean
  `isNull`/`required`, or non-string-array `options` drops the **entire
  parameter entry**, not just that field.
- **Raw parameter** (omit `type`): `value` is pasted verbatim into SQL.
- **Typed parameter** (`type`: `"text"` | `"number"` | `"boolean"` | `"date"` |
  `"select"`):
  - `number`: canonical digits matching `^-?\d+(\.\d+)?$` (no `+`, exponents,
    or commas).
  - `date`: valid calendar `YYYY-MM-DD` (rendered as a SQL quoted string; use
    range filters against timestamp columns).
  - `boolean`: `"true"` or `"false"`.
  - `select`: requires non-empty `options` string array; `value` must be one of
    `options` (unless `isNull: true` and not required).
  - Optional booleans: `required: true` (rejects empty string and `isNull`),
    `isNull: true`. For an optional `number`, `date`, or `select` parameter
    with no value, set `isNull: true` — leaving `value: ""` without `isNull`
    blocks execution (`emptyNeedsNull`) even when not required.
  - Typed parameters work on PostgreSQL, MySQL/MariaDB, and SQLite dialects;
    other drivers support raw parameters only.
- **Referencing parameters in SQL:** write `@name` or `${name}` directly in SQL
  code (`@@name` is ignored as a server variable). Never wrap a typed `${name}`
  inside quotes (`'${start_date}'` fails at run time — write `>= @start_date`).
- **Referencing cell results:**
  - In SQL, use `{{alias}}` on drivers with a declared SQL dialect (preferred
    because it survives cell reordering), or 1-based `{{cell_N}}` (which also
    works on plugins without a declared dialect; 1-based indices count **all**
    cells, Markdown included).
  - In Markdown, write `{{value:<cell name>.column}}` or 1-based
    `{{value:cell_N.column}}` **outside inline code and code blocks** (text
    inside backticks renders literally). The target SQL cell must return
    **exactly one row** (such as an aggregate query — zero or multiple rows
    render a placeholder), and name uniqueness counts **all** cells, Markdown
    included (matching `name`, not `alias`; quote names containing `.`, e.g.
    `{{value:"Revenue.2026".total}}`). Use positional
    `{{value:cell_N.column}}` for names containing backslashes, quotes, or
    Markdown formatting characters (`*`, `_`, etc.), and for names matching
    `cell_N` (which always resolve positionally even when quoted).

## Minimal importable example

PostgreSQL / MySQL example (on SQLite, use `date(created_at)` instead of
`CAST(created_at AS DATE)`):

```json
{
  "version": 2,
  "title": "Daily Order Count",
  "createdAt": "2026-01-15T00:00:00.000Z",
  "params": [
    {
      "name": "start_date",
      "value": "2026-01-01",
      "type": "date",
      "required": true
    }
  ],
  "cells": [
    {
      "type": "markdown",
      "name": "Overview",
      "content": "# Daily Order Count\n\nCounts orders placed on or after `@start_date`. Review the SQL and set `start_date` in the Parameters panel before running."
    },
    {
      "type": "sql",
      "name": "Orders by Day",
      "alias": "daily_orders",
      "content": "SELECT CAST(created_at AS DATE) AS order_day, COUNT(*) AS order_count\nFROM orders\nWHERE created_at >= @start_date\nGROUP BY CAST(created_at AS DATE)\nORDER BY order_day;"
    },
    {
      "type": "markdown",
      "name": "How to Interpret",
      "content": "## Interpreting Results\n\n- Compare `order_count` across consecutive days to spot spikes or missing days.\n- Dates with zero orders do not appear unless joined to a calendar series."
    }
  ]
}
```

## Editing an existing notebook safely

1. **Inspect before writing:** parse the existing JSON and verify `version` is
   a number (flagging `version > 2` as potentially newer), `title` is a string,
   `cells` is an array of valid `sql`/`markdown` entries with string `content`,
   and SQL `alias` values are valid and case-insensitively unique.
2. **Warn before overwriting on risky input:** if JSON parsing fails, required
   fields are invalid, `version > 2` (agent precaution — Tabularis's importer
   accepts any numeric `version`, so overwriting could still drop newer
   unrecognized fields), or aliases collide, **stop and warn the user** before
   overwriting the file.
3. **Preserve unrelated state:** keep every untouched cell in order along with
   its `name`, `alias`, `schema`, `chartConfig`, `isChartVisible`, `kpiConfig`,
   `isKpiVisible`, `rowCountCheck`, collapse/parallel/disabled/report flags,
   top-level `stopOnError`, and all unrelated `params` (including unknown
   non-empty `params[].type` or `chartConfig.type` strings that a newer build
   may have written — preserve them verbatim and flag them to the user).
4. **Watch positional references:** because 1-based `{{cell_N}}` and
   `{{value:cell_N.col}}` indices count **all** cells (Markdown included),
   inserting, removing, or reordering any cell shifts later indices. Update
   affected positional references (including any cell whose name matches
   `cell_N`, which always resolves positionally even when quoted; otherwise
   prefer `alias` in SQL on dialect-declared drivers and a unique plain `name`
   in Markdown).

### Targeted edit example

Adding a single-row totals SQL cell and a summary Markdown cell after an
existing charted SQL cell preserves `params`, `stopOnError`, `alias`,
`chartConfig`, and `rowCountCheck` untouched, and uses an unquoted Markdown
scalar reference outside backticks:

```json
{
  "version": 2,
  "title": "Sales Snapshot",
  "createdAt": "2026-01-15T00:00:00.000Z",
  "stopOnError": true,
  "params": [
    { "name": "min_total", "value": "100", "type": "number", "required": true }
  ],
  "cells": [
    {
      "type": "sql",
      "name": "Revenue by Category",
      "alias": "category_revenue",
      "content": "SELECT category, SUM(total) AS revenue FROM orders WHERE total >= @min_total GROUP BY category ORDER BY revenue DESC;",
      "chartConfig": {
        "type": "bar",
        "labelColumn": "category",
        "valueColumns": ["revenue"]
      },
      "rowCountCheck": { "kind": "atLeastOne" }
    },
    {
      "type": "sql",
      "name": "Totals",
      "content": "SELECT SUM(revenue) AS total_revenue FROM {{category_revenue}};"
    },
    {
      "type": "markdown",
      "name": "Takeaways",
      "content": "Combined qualifying revenue: {{value:Totals.total_revenue}}. Run cells in Tabularis to populate the bar chart and headline total."
    }
  ]
}
```

## Verify before finishing

- Validate the output JSON parses cleanly and satisfies every structural,
  parameter-string, and unique-alias rule above.
- Confirm no credentials, secrets, `connectionId`, or private result sets were
  embedded.
- Remind the user they can import the `.tabularis-notebook` file in Tabularis,
  inspect the cells and parameters, and run it manually when ready (or export
  and reopen a copy to verify round-trip fidelity).
- Reference documentation:
  [tabularis.dev/wiki/notebooks](https://tabularis.dev/wiki/notebooks)
