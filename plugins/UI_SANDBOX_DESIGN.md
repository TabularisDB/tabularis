# UI plugin sandbox design

## Boundary

Each UI extension module runs in a sandboxed `tabularis-plugin` iframe with
scripts enabled, same-origin access disabled, and a guest CSP that blocks
plugin `fetch`/XHR connections. CSP does not prevent a plugin from navigating
its own iframe, but the sandbox prevents top-level navigation and grants no
same-origin access. Google OAuth token exchange is the one network operation
proxied by the host to a fixed endpoint and fixed form-field allow-list. The
host and guest communicate over a transferred
`MessagePort`. Host requests are checked against an explicit method allow-list;
there is no generic Tauri command or `invoke` method in the guest API.

In Web mode, the host obtains a read-only asset URL for each plugin through an
authenticated session. Its signed capability is scoped to that plugin and
expires with the session. Opaque iframe requests can use that URL without
cookies; the capability does not authorize RPCs or access to another plugin.

## Exposed capabilities

- Slot context, active connection metadata, theme data, and the plugin's own
  settings and translations.
- SQL on the currently active connection. The host rejects statements the
  Rust classifier does not identify as read-only, and supported built-in
  drivers also run each query inside a database-enforced read-only context.
  Drivers without that capability fail closed. This does not replace
  read-only database credentials against unusual side-effecting functions.
- Writes to the calling plugin's own JSON settings, capped at 64 KiB per value.
- Non-modal info, warning, and error toasts; opening HTTP(S) URLs without URL
  credentials.
- Plugin-authored React modals rendered inside that plugin's iframe. While a
  modal is open, the host promotes that iframe to a full-viewport overlay so
  modal content is not clipped by the inline slot height.

The frame receives no connection credentials, filesystem interface, or generic
backend command proxy. Query results are available to the plugin that requested
them. Host callbacks such as `onDatabaseChange`, `setExtraField`,
`setCredentialFieldsHidden`, and `setSecretField` are represented by plain
context data and slot-specific RPC methods; functions are never sent through
`postMessage`. Secret-field keys and values are validated on the host.

Most RPC requests time out after 30 seconds; plugin SQL queries may take up to
five minutes and `saveFile` up to an hour (the save dialog stays open until the
user closes it) before the guest stops waiting. The host query is not cancelled
when the guest times out. Internal guest resources use reserved
`__runtime__.js` and `__host.css__` paths so plugin files named `runtime.js` or
`host.css` remain addressable.

## Provider bridge (API 0.4.1)

Provider account and connection-service hooks use dedicated, allowlisted
MessagePort methods. The host binds every request to the owning plugin, validates
saved connection ownership and requires the active connection for connection-slot
calls. Account calls retain the backend's LocalAdmin requirement. Credentials
are stored in the host secret store and never included in slot context.

Provider Monaco editors and read-only data grids are native host projections.
Only bounded, validated component props and rectangle data cross the port; the
projection is clipped to its owning frame and supports only explicit change and
diagnostic callbacks. Plugin code and React elements are never evaluated in the
parent window. Other provider UI renders within the plugin iframe.

Workspace opening remains synchronous in the guest: it returns a stable local
reservation identifier while the host opens or reactivates the matching tab.
Asynchronous host failures are reported through the plugin error toast. The
reservation is not a host tab identifier and must not be used to control tabs.

## Saving files (API 0.4.2)

The frame is not given `allow-downloads`, and its opaque origin stops the
webview from saving a blob or data URL it shows. `saveFile` sends the bytes over
the frame's MessagePort instead, and the host passes them to the platform's
`downloadFile`: the native save dialog on desktop, a download in the browser.
The host checks the request before anything is shown: a recent user
interaction with focus in the frame (a click elsewhere in the app also activates
the host window, so activation alone does not say where the user clicked), an
active workspace, no other save open from the same frame, at most 64 MiB of
`Blob`/`ArrayBuffer`/typed-array data, and a file name reduced to its base name
and 255 UTF-8 bytes. The data is copied when it arrives,
so the plugin cannot change what is written.

Focus can reach the frame without an interaction in it, for example when the
host restores focus after its command palette closes, so the checks above don't
prove the user asked for this file. On desktop the native save dialog is that
confirmation. A browser download starts at once, so the web host first shows its
own dialog with the plugin ID, file name and size, and calls `downloadFile` from
the click on its Download button. Cancelling, or the frame unmounting while the
dialog is open, resolves the request with `false`.

## Declarative decorations (API 0.4.3 / 0.4.4)

Decoration providers declared in `manifest.ui_extensions` (`explorer.table.decoration`, `explorer.column.decoration`, `data-grid.column-header.decoration`) load in a hidden sandboxed iframe (`mode=decoration`, `sandbox="allow-scripts"`, no DOM access to the host). The host batches uncached items into a single `decoration.resolve` `MessagePort` call per provider with a 1.5s timeout, caches results by scope and item metadata, sanitizes and bounds plain strings (`secondaryText`, `badge`, `tooltip`), and renders them with host components. Failing or timed-out providers fall back to undecorated items. In the explorer sidebar, a provider `tooltip` replaces the column comment (`decoration.tooltip || column.comment`); in the data grid header, both are shown unless the decoration tooltip matches the column comment.

## Plugin migration

Plugins continue to import hooks from `@tabularis/plugin-api`; rebuild against
API `0.4.1` and require host API `0.4.1`. A restricted `getHost()` shim
remains available to older bundles and returns only the guest API facade.
`setSetting` and `setSettings` now
return promises, so await them when subsequent work depends on persistence.
Modals remain React-based, but render within the plugin iframe rather than the
host React tree. Translation lookup supports dotted keys and `{{name}}`
interpolation; plugins that rely on advanced i18next features need to provide
their own formatting or simplify those entries. `openUrl` accepts only HTTP(S)
URLs and rejects embedded credentials. Replace direct Google token-endpoint
`fetch` calls with `exchangeGoogleOAuthToken`; other guest network requests
remain blocked. `usePluginQuery` uses the Rust query classifier and a
database-enforced read-only execution path for built-in SQLite, PostgreSQL,
and MySQL drivers. Drivers that do not support that mode reject plugin queries.
The Google OAuth exchange is currently restricted to the `google-sheets`
plugin id.

## Related connection-export hardening

This branch also changes connection export: secrets are omitted by default,
and requesting them requires native confirmation. The backup flow uses the
separate internal `export_connections_payload_unconfirmed` path only after its
own explicit backup action. This is related credential-exposure hardening, but
it is separate from the iframe RPC boundary.

Plugins must not import Tauri APIs or use `window.__TAURI__` directly. The host
injects `__TABULARIS_API__` only in the guest frame; `__TABULARIS_EXPLAIN__` is
also available there for EXPLAIN parser bundles.

## Published UI plugin compatibility audit

The published Tabularium catalogue audit covers seven plugins with UI slots or
EXPLAIN parsers:

| Plugin | Existing UI behavior | Sandbox compatibility |
| --- | --- | --- |
| [DynamoDB](https://github.com/TabularisDB/tabularis-dynamodb-plugin) | Extra connection fields via `setExtraField` | Supported through the slot callback RPC. |
| [Elasticsearch](https://github.com/TabularisDB/tabularis-elasticsearch-plugin) | Database field via `onDatabaseChange` | Supported through the slot callback RPC. |
| [Cloudflare D1](https://github.com/josejorge/tabularis_cloudflare_d1_plugin) | Help text, translations, and `openUrl` | Supported by the guest API, including the `defaultValue` translation fallback. |
| [SQL Server](https://github.com/TabularisDB/tabularis-sqlserver-plugin) | Extra field, credential visibility callbacks, and custom EXPLAIN parser | UI callbacks use the slot RPC; the parser loads in the sandbox. |
| [Google Sheets](https://github.com/TabularisDB/tabularis-google-sheets-plugin) | OAuth settings modal and database field | Version 0.3.1 uses `exchangeGoogleOAuthToken` and requires Tabularis 0.32.0. A restricted `getHost()` compatibility shim keeps the released 0.3.0 bundle working during migration. |
| Google BigQuery 0.2.0 | `connection-modal.extra_fields`; hides Password and stores its credential with `setSecretField`; custom EXPLAIN parser | Supported after forwarding `secretFields` and `setSecretField` over validated slot RPC; parser loads in the sandbox. |
| Oracle | Custom EXPLAIN parser | Released parser bundle loads in the sandbox. |

This audit is based on the public registry's plugin manifests and released
bundles for UI extensions and EXPLAIN parsers. The Google Sheets companion
release must ship before this sandbox change so existing installs keep working.

### Theme and modal lifecycle

Guest CSS exposes the host color tokens (`--text-primary`, `--bg-elevated`,
`--accent-primary`, and the other theme colors), font families and corner radii.
Legacy `--color-*` aliases remain available for existing bundles. New plugin UI
should use the canonical theme tokens, including `--text-inverse` over the
primary accent, rather than fixed dark colors.

Settings and theme updates reuse the existing MessagePort. Closing a modal from
its own controls or from the host dismisses the guest dialog and returns its
frame to the slot; frame sizing measures normal content, excluding fixed modals.
