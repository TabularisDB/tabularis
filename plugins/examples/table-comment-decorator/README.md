# Table Comment Decorator (Example)

Minimal reference plugin for the `explorer.table.decoration` extension point (API `0.4.3`, issue #1694).

When installed and enabled, it shows each MySQL table's `COMMENT` inline next to the table name in the Explorer tree, while the host handles truncation, theming, caching, and timeouts.

## How it works

1. `manifest.json` registers a `ui_extensions` entry targeting `explorer.table.decoration` with `"driver": "mysql"` and `"api_version": "0.4.3"`.
2. `src/index.ts` exports `defineDecoration('explorer.table.decoration', ({table}) => ...)` returning plain data (`{secondaryText, tooltip}`) or `null`.
3. Tabularis runs the bundle inside a hidden sandboxed iframe (`mode=decoration`), batches tables per list load, caches results, and renders `secondaryText` / `badge` / `tooltip` with native Explorer components.
