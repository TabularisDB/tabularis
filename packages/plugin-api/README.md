# @tabularis/plugin-api

Public API surface for [Tabularis](https://github.com/TabularisDB/tabularis) plugin UI extensions.

Plugin bundles import hooks, the `defineSlot` helper, and shared types from this package. The Tabularis host injects the actual runtime implementation — the published package ships as thin stubs, so your bundle stays small and the host remains the single source of truth.

> API `0.4.1` adds sandboxed provider account, connection-service and workspace hooks, plus native editor/grid projections. Calls are bound to the owning plugin and saved connection; credentials remain in the host. Rebuild provider bundles for `0.4.1`. Prototype `0.2.7` bundles remain incompatible and are skipped by the compatibility gate.

## Install

```bash
npm install --save-dev @tabularis/plugin-api
# or: pnpm add -D @tabularis/plugin-api
```

Treat `@tabularis/plugin-api` and `react` as Vite externals when building your IIFE bundle — the host provides both at runtime.

## Quick start — a typed slot component

```tsx
import { defineSlot, usePluginConnection } from "@tabularis/plugin-api";

const MySlot = defineSlot(
  "row-editor-sidebar.field.after",
  ({ context }) => {
    const { driver } = usePluginConnection();
    // context.columnName is `string` (not `string | undefined`) because the
    // chosen slot always provides it.
    return <div>{driver} · {context.columnName}</div>;
  },
);

export default MySlot.component;
```

## Hooks

| Hook | Returns | Purpose |
|------|---------|---------|
| `usePluginQuery()` | `{ executeQuery, loading, error }` | Execute classified read-only SQL on supported built-in drivers; unsupported drivers reject the call |
| `usePluginConnection()` | `{ connectionId, driver, schema }` | Active connection metadata |
| `usePluginToast()` | `{ showInfo, showError, showWarning }` | System notifications |
| `usePluginModal()` | `{ openModal, closeModal }` | Modal with custom React content rendered inside the plugin iframe |
| `usePluginSetting(pluginId)` | `{ getSetting, setSetting, setSettings }` | Read/write the plugin's own settings |
| `usePluginTheme()` | `{ themeId, themeName, isDark, colors }` | Current theme tokens |
| `usePluginTranslation(pluginId)` | `t(key)` | Plugin-scoped i18next translator |
| `openUrl(url)` | `Promise<void>` | Open a URL in the system browser |
| `exchangeGoogleOAuthToken(request)` | `Promise<GoogleOAuthTokenResponse>` | Exchange or refresh Google OAuth tokens through the fixed Google token endpoint |

Plugin UI runs in a sandboxed iframe and has no direct Tauri `invoke` access.
The host exposes only the operations represented by these APIs. The guest CSP
blocks plugin `fetch`/XHR connections; it does not prevent the iframe from
navigating itself. Google OAuth is proxied to one fixed endpoint, with an
allow-list of form fields. Modal content stays inside the plugin iframe, and
the host expands that iframe to a full-viewport overlay while the modal is open.
Setting writes are asynchronous; await `setSetting` or `setSettings` when
subsequent work depends on persistence.

`usePluginQuery` rejects statement types that the host classifier recognizes as
writes. The host repeats this check with its Rust classifier and runs the query
in a database-enforced read-only context for built-in SQLite, PostgreSQL, and
MySQL drivers. Drivers that do not support this mode reject the call. Use
read-only database credentials as an additional safeguard, especially when
the database exposes custom side-effecting functions. The API returns all rows
provided by the driver; it does not silently cap results at 100 rows. Add a
`LIMIT` clause when a plugin only needs a bounded result set.

For a Google OAuth token exchange, import `exchangeGoogleOAuthToken` and pass
the form fields needed for an `authorization_code` or `refresh_token` grant.
The host fixes the destination to `https://oauth2.googleapis.com/token`; plugins
cannot choose a URL or HTTP method. Replace direct `fetch` token exchanges with
this API when migrating an OAuth UI extension.

All hooks must run inside a React component loaded by Tabularis. Calling them outside the host throws a clear error instead of failing silently.

## Provider account connections

`connection-modal.setup` lets a driver own login and import inside Add Connection
(runtime API `0.4.1`). Its manifest declaration hides generic SQL fields even
when the UI cannot load. It receives `{driver, connectionId, isEditing,
onConnectionCreated, onClose}`; refresh after import with `onConnectionCreated`,
then close with `onClose`. Editing keeps host metadata controls and Save.

`connection-modal.actions` adds an optional action to the selected driver’s standard creation form. It receives the driver ID, the current connection name, and an `onConnectionCreated()` callback that refreshes the list and closes the wizard after a successful import.

`connections.actions` mounts provider-owned actions beside Add Connection and supplies
`onConnectionCreated()`. Use `usePluginAccount(pluginId)` there to store account
credentials in the host secret store, list safe account metadata, and import a
connection without returning SQL passwords or service secrets to UI code. A single
account bundle is stored per provider. All account operations require `local-admin`
authorization in the web host.

`connect(secrets)` replaces the provider's account bundle, `secretFields()` returns
names only, and `disconnect()` removes it. `call(method, args)` sends a trusted
plugin process an account-scoped extension envelope. `importConnection(args)` calls
its `account_import` method and lets the host save the returned connection and
service credentials, returning only `{id, name, warnings}`. The hook refreshes shared
connection state after import, including when launched from Settings. The optional
`onConnectionCreated()` callback lets an entry point refresh additional local state. Disconnecting an
account does not revoke remote credentials or remove previously imported connections.

API `0.4.1` adds `prepare(method, args)` for prerequisite detection and interactive
sign-in setup before account credentials exist. It requires local-admin access
and forwards an empty secret object with `context.scope: "account-setup"` to the
enabled owning plugin. Plugins must allowlist setup methods and return only safe
metadata; the secret-bearing `account_import` method stays reserved for the host.
`copyText(text)` uses the host clipboard for installation commands or diagnostics.

`saveFile({data, suggestedName, mimeType?})` (API `0.4.2`) lets the user save
data the plugin holds, such as a BLOB it displays, as a file. `data` is a `Blob`,
`ArrayBuffer` or typed array of at most 64 MiB. The desktop app opens its save
dialog; the browser host first asks the user to confirm the file name and size
in its own dialog, then starts a download. The plugin frame keeps its
`allow-scripts`-only sandbox: the host writes the file. Call it from a click
handler, because the host refuses a save without a recent user interaction in
the plugin frame, and only one save per frame can be open at a time. The host
keeps only the base name of `suggestedName`, without folders or control
characters, shortened to 255 UTF-8 bytes. The promise resolves
to `true` when the desktop save dialog saved the file or the browser started the
download, and `false` when the user cancelled the host's confirmation or the
desktop save dialog. The browser host can't tell whether the browser kept the
download.

```tsx
import { saveFile } from "@tabularis/plugin-api";

<button onClick={() => saveFile({ data: bytes, suggestedName: "photo.jpg", mimeType: "image/jpeg" })}>
  Save image
</button>
```

## Connection-scoped plugin services

`usePluginRpc` uses the active saved connection unless an explicit connection ID is supplied. The host checks that the enabled external plugin owns that connection and sends its resolved saved parameters and stored secrets only to that plugin process. The UI cannot supply connection credentials in the envelope or read stored secret values.

```tsx
const services = usePluginRpc("my-plugin");
await services.saveSecrets({ API_TOKEN: token });
const configuredFields = await services.secretFields(); // ["API_TOKEN"], never values
const result = await services.call<{ ready: boolean }>("service_status");
await services.deleteSecrets();
```

The driver receives JSON-RPC method `extension` with `{ method, args, params, secrets, context: { plugin_id, connection_id } }`. Extension methods must be namespaced identifiers, and arguments must be an object of at most 1 MiB. Secret bundles contain 1–64 nonempty string fields, totaling at most 64 KiB. Saving replaces the complete bundle.

In the web host, extension calls and secret writes/deletion require `local-admin` authorization because opaque plugin methods may mutate resources. Listing configured field names requires `database` authorization. Both desktop and browser UI use the same typed host client.

## Compatibility

The package exports `API_VERSION` and `MIN_HOST_VERSION`. Declare `API_VERSION` as `api_version` on each manifest `ui_extensions` entry so the host can reject incompatible bundles before executing them. Plugin authors can also opt in to a fail-fast compatibility check at component entry:

```ts
import { assertHostCompat } from "@tabularis/plugin-api";
assertHostCompat(); // throws if the running Tabularis is older than MIN_HOST_VERSION
```

| Package version | Minimum host API | Notes |
|-----------------|-------------------|-------|
| `0.1.0`         | `0.1.0` | Initial release |
| `0.1.1`         | `0.1.0` | Typed slots and automatic manifest compatibility gate |
| Prototype snapshot (unreleased) | `0.2.7` | Provider hooks and native resources; awaiting sandbox migration |
| `0.3.0`         | `0.3.0` | Sandboxed UI API and callback RPC |
| `0.4.0`         | `0.4.0` | Secret-field slot callback and fixed Google OAuth exchange |
| `0.4.1`         | `0.4.1` | Scoped provider accounts, service RPCs, workspaces and native component bridge |
| `0.4.2`         | `0.4.2` | `saveFile` through the host save dialog or download |
| `0.4.3`         | `0.4.3` | Declarative `defineDecoration` extension point (`explorer.table.decoration`) |
| `0.4.4`         | `0.4.4` | Column & grid header decorations (`explorer.column.decoration`, `data-grid.column-header.decoration`) |

## Slot reference

Use `explorer.view.context-menu.items` and `explorer.table.context-menu.items` for
actions on the clicked Explorer object. Each typed context includes `connectionId`,
`driver`, `schema`, `database`, `objectName`, `objectType` and `onClose()`.

See the full slot list and context contracts in [`plugins/PLUGIN_GUIDE.md` § 3b](https://github.com/TabularisDB/tabularis/blob/main/plugins/PLUGIN_GUIDE.md) and the typed `SlotContextMap` in `src/slots.ts`.

## License

Apache-2.0, same as Tabularis.

## Provider workspaces

In the sandbox, `openWorkspace` returns a stable local reservation while the host
opens or reactivates the matching tab. Async host failures appear as plugin error
toasts; the reservation is not a host tab ID. Background workspace tabs retain
their iframe state and cannot open visible overlays.

Use `publishPluginEvent(pluginId, name, detail)` and
`usePluginEvent(pluginId, name, listener)` to invalidate sibling plugin views.
Events stay within the same plugin and carry bounded JSON data (64 KiB), not
React elements or credentials. Include resource identifiers in the payload and
filter them in the listener. Each frame has its own `window`; ordinary DOM events
do not reach sibling frames.

Register an `editor.workspace.content` slot and open it from a connection action:

```tsx
const {openWorkspace} = usePluginWorkspace("my-plugin");
openWorkspace({id: "services", title: "My provider", connectionId: context.connectionId});
```

Only the owning plugin's contributions render. The same workspace and connection
focus the existing tab; other connections are isolated. `connectionId` must match
the active slot and editor connection; the hook throws on a mismatch. IDs and tab
metadata are persisted, never React content or runtime service state. Avoid secrets
in IDs and titles. Background workspaces stay mounted. Content unmounts when its
tab closes or the plugin is disabled or removed; effect cleanup must cancel
polling, subscriptions and pending requests. Use
`usePluginRpc(pluginId, context.connectionId)` for stable service binding.

Use `PluginExplorerSection` in `explorer.services` with `pluginId`, `providerName`,
optional `connectionId`/`icon`/`disabled`, and `items: [{id, label, icon?}]`. Each
service opens a separate native main tab titled `Provider · Service`; repeated
clicks focus it. Supported icons: `overview`, `branches`, `database`, `users`, `storage`,
`functions`, `ai`, `realtime`, `settings`, `documents`, `security` (unknown: document).

`PluginWorkspaceShell` renders a compact native header and full-width scrolling
content. Pass a title, optional subtitle/icon/actions, and children. Internal tabs
are optional; existing `tabs`, `activeTab`, `onTabChange` callers remain supported.
Optional `brandColor` only affects their navigation indicator.

`PluginDataGrid` uses the actual host read-only grid with `columns: string[]`,
`rows: unknown[][]`, optional `connectionId: string | null`, and optional `label`.
It provides native copy settings and column resizing in a bounded view, without
mutation callbacks or SQL generation. `PluginConnectionAction` remains supported.

`PluginResourceList` provides ordinary host navigation for `{id,title,subtitle?,status?}`
items and an `onOpen(id)` callback. `PluginCodeEditor` provides controlled non-SQL
Monaco editing through `value`, `onChange`, `language`, `readOnly` and `label`; its
parent supplies the height. Both require runtime API 0.4.1 and share host theme
and accessibility behavior. API 0.4.1 adds `typescript`, an optional `fileName`
(display name, with an isolated host model), and `onDiagnostics(items)` where
items contain `severity`, `message`, `line` and `column`. JS/TS syntax, completion,
and type checking use the bundled Monaco worker and local Node.js declarations;
no CDN or automatic npm package/type downloads are needed. Models are disposed
when the editor closes or changes language.


### Provider connection navigation (API 0.4.1)

`usePluginAccount(pluginId)` exposes `connections: [{id, name}]` for that driver's
saved connections, `callConnection<T>(id, method, args?)` for the existing scoped
extension transport, and `openConnection(id, sourceConnectionId?)`. Activation
validates driver ownership and optionally rejects stale actions if the selected
source connection changed while loading. It reuses open connection state or uses
the ordinary connect/rollback lifecycle, then navigates to the connection's own
editor URL. It never changes another connection's target, credentials or SQL tabs.
Use provider-owned metadata methods to match exact project/environment/database/
role identities before reusing an existing connection.

### Provider form selection (API 0.4.1)

`PluginSelect` provides a searchable, themed combobox and popup. Pass controlled
`value`, `onChange(value)` and `options: [{value, label, description?}]`; empty-string
values are supported. `placeholder` is separate from the selectable options.
Associate a visible label through `id`, or provide `ariaLabel`. Optional `disabled`
and `ariaDescribedBy` expose prerequisites and field instructions. `loading` blocks
selection, displays a spinner and announces the translated `loadingLabel`.

Typing filters labels and descriptions. Arrow keys, Home/End and Enter navigate
and select. Escape closes the popup before its containing dialog, and Tab moves
normally to the next field. The host owns theme colors, fonts, radii, popup
positioning and viewport bounds; plugins supply values and translated labels.
