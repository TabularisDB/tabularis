# Tabularis Plugin Registry

This directory contains the official plugin registry and documentation for the Tabularis external plugin system.

> 📚 The canonical, browsable plugin documentation lives on the website: [tabularis.dev/wiki/plugins](https://tabularis.dev/wiki/plugins) (protocol reference) and [tabularis.dev/wiki/building-plugins](https://tabularis.dev/wiki/building-plugins) (walkthrough). Registry and manifest docs live at [docs.tabularium.wiki](https://docs.tabularium.wiki) (`/manifest/`, `/publishing/`, `/consuming/`). The files here are the in-repo working copies.

## Quick start — build a plugin

**First time?** Read [`PLUGIN_TUTORIAL.md`](./PLUGIN_TUTORIAL.md) — a 20-minute walkthrough that ends with a working Google Sheets driver in your local Tabularis.

**Already know the system?**

```bash
npm create @tabularis/plugin@latest my-driver
cd my-driver
just dev-install
```

Your driver appears in the Tabularis connection picker immediately. Fill in the handlers as you go — full reference in [`PLUGIN_GUIDE.md`](./PLUGIN_GUIDE.md). Scaffolder source and options: [`packages/create-plugin/`](../packages/create-plugin/).

### Coding-agent skill for external driver repos

Install [`skills/tabularis-plugin-development/SKILL.md`](../skills/tabularis-plugin-development/SKILL.md) selectively into a standalone driver repository (without installing this repository's internal GitNexus or PR review skills):

```bash
npx skills add TabularisDB/tabularis --skill tabularis-plugin-development
```

- **When to use `tabularis-plugin-development`:** in an external driver repository without a checkout of `TabularisDB/tabularis`. It covers scaffolding, `.tabularium` validation, JSON-RPC over stdio, dialect/write capabilities, diagnostic separation, secret handling, and local testing using public documentation links.
- **When to use `.claude/skills/tabularis-plugin-driver`:** inside a checkout of `TabularisDB/tabularis` when working on host plugin contracts, schemas, or repo rules (`.rules/plugins.md`, `AGENTS.md`, `src-tauri/src/plugins/`, `packages/web-ui/src/types/plugins.ts`).
- **Keeping both aligned:** when changing `.tabularium` fields, capability flags, JSON-RPC contracts, or scaffolder behavior in `PLUGIN_GUIDE.md`, `manifest.schema.json`, `packages/create-plugin/`, or `.rules/plugins.md`, update both skills together while keeping repo-local paths and internal contributor checks out of `skills/tabularis-plugin-development/SKILL.md`.

## Directory Contents

```
plugins/
├── registry.json     # Official plugin registry (fetched by the app at runtime)
├── README.md         # This file
└── PLUGIN_GUIDE.md   # Developer guide for building a plugin
```

## Plugin System Overview

Tabularis supports extending its database support via an **external plugin system**. Plugins are standalone executables that communicate with the app through **JSON-RPC 2.0 over stdin/stdout**. They can be written in any programming language and distributed independently of the main application.

Tabularis includes two built-in drivers, MySQL/MariaDB and SQLite. PostgreSQL uses the [official PostgreSQL plugin](https://github.com/TabularisDB/tabularis-postgresql-plugin). The [driver catalog](https://tabularis.dev/plugins/drivers) lists installable drivers for other databases, including DuckDB and MongoDB.

### How It Works

1. At startup, Tabularis scans the user's plugins directory for subdirectories containing a `.tabularium` manifest (or a legacy `manifest.json`).
2. For each valid plugin, it creates an RPC bridge to the plugin executable and registers it as a driver.
3. When the user connects to a database using a plugin driver, Tabularis spawns the executable and routes all requests through JSON-RPC.
4. Plugins can be installed, updated, and uninstalled from **Settings → Available Plugins** without restarting the app.

### Plugin Installation Directory

| OS      | Path |
|---------|------|
| Linux   | `~/.local/share/tabularis/plugins/` |
| macOS   | `~/Library/Application Support/tabularis/plugins/` |
| Windows | `%APPDATA%\tabularis\plugins\` |

Every install/update writes under its mapped manifest kind (`driver` when absent): `theme` → `themes`, `driver` → `drivers`, otherwise the kind unchanged.

```
plugins/
├── drivers/
│   └── duckdb/
│       ├── .tabularium  (or legacy manifest.json)
│       └── duckdb-plugin-executable
└── themes/
    └── ember-theme/
        ├── .tabularium
        └── themes/
```

Flat `plugins/<name>/` bundles remain a discovery fallback. Kind-scoped copies take precedence; themes never enter driver activation.

---

## `registry.json` Format

The registry file is fetched from this repository by the app to display available plugins in the Settings UI.

```json
{
  "schema_version": 1,
  "plugins": [
    {
      "id": "duckdb",
      "name": "DuckDB",
      "description": "DuckDB local analytical database",
      "author": "Author Name <https://github.com/author>",
      "homepage": "https://github.com/author/repo",
      "latest_version": "1.1.0",
      "releases": [
        {
          "version": "1.0.0",
          "min_tabularis_version": "0.8.15",
          "assets": {
            "linux-x64": "https://example.com/plugin-linux-x64-1.0.0.zip",
            "darwin-arm64": "https://example.com/plugin-darwin-arm64-1.0.0.zip",
            "darwin-x64": "https://example.com/plugin-darwin-x64-1.0.0.zip",
            "win-x64": "https://example.com/plugin-win-x64-1.0.0.zip"
          }
        },
        {
          "version": "1.1.0",
          "min_tabularis_version": "0.9.0",
          "assets": {
            "linux-x64": "https://example.com/plugin-linux-x64-1.1.0.zip",
            "darwin-arm64": "https://example.com/plugin-darwin-arm64-1.1.0.zip",
            "darwin-x64": "https://example.com/plugin-darwin-x64-1.1.0.zip",
            "win-x64": "https://example.com/plugin-win-x64-1.1.0.zip"
          }
        }
      ]
    }
  ]
}
```

### Fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique driver identifier, must match the plugin's manifest identity (`name` in a `.tabularium`, `id` in a legacy `manifest.json`) |
| `name` | string | Display name shown in the UI |
| `description` | string | Short description shown in the plugins list |
| `author` | string | Author name and URL in the format `"Name <https://url>"` |
| `homepage` | string | URL to the plugin repository or documentation |
| `latest_version` | string | Latest released version (semver) |
| `releases[].version` | string | Version string for this release |
| `releases[].min_tabularis_version` | string | Minimum app version required for this specific release |
| `releases[].assets` | object | Map of platform key → ZIP download URL |

### Platform Keys

| Key | Platform |
|-----|----------|
| `linux-x64` | Linux x86-64 |
| `darwin-arm64` | macOS Apple Silicon |
| `darwin-x64` | macOS Intel |
| `win-x64` | Windows x86-64 |

Omit a platform key if your plugin does not support that platform. The app will show a "not supported" message for that platform.

---

## Publishing a Plugin

To add your plugin to the official registry:

1. Build and release your plugin as a `.zip` file for each supported platform. The ZIP must extract to a directory containing the `.tabularium` manifest and the executable.
2. Host the release assets (e.g., GitHub Releases) and upload `.tabularium` as a **standalone release asset** too — GitHub renames the dotfile to `default.tabularium`; the registry accepts both.
3. Submit at [registry.tabularis.dev/submit](https://registry.tabularis.dev/submit). Manifest validation is enforced: a manifest that fails the schema is rejected with **HTTP 422**. Format reference: [PLUGIN_GUIDE.md](./PLUGIN_GUIDE.md) and [docs.tabularium.wiki/manifest](https://docs.tabularium.wiki/manifest/).
4. Legacy path: a pull request adding your plugin entry to `registry.json` still works during the transition, but new plugins should use the hosted registry.

---

## Available Plugins

There are 30 shipped driver plugins, 6 themes, the [Neon cloud integration](https://registry.tabularis.dev/plugins/neon) and the [Google Gemini AI assistant](https://registry.tabularis.dev/plugins/gemini). Browse the current catalog on [tabularis.dev/plugins](https://tabularis.dev/plugins), backed by the [Tabularium registry](https://registry.tabularis.dev). The app also loads the legacy entries in [`registry.json`](./registry.json).

---

## UI Extensions (Phase 2)

Starting with v0.9.15, plugins can also inject custom UI components into the Tabularis interface through a slot-based extension system. Plugins declare a `ui_extensions` array in their manifest, targeting predefined insertion points (slots) such as the toolbar, context menu, row editor, sidebar, and plugin settings page.

This is entirely optional — plugins without `ui_extensions` continue to work identically.

For details, see:
- [Plugin UI Extensions Spec](https://tabularis.dev/docs/plugin-ui-extensions-spec.md) — Full specification
- [PLUGIN_GUIDE.md](./PLUGIN_GUIDE.md) § 3b — Quick-start guide for UI extensions

---

## Development Resources

- [PLUGIN_GUIDE.md](./PLUGIN_GUIDE.md) — Complete guide for implementing a plugin executable
- [Plugin UI Extensions Spec](https://tabularis.dev/docs/plugin-ui-extensions-spec.md) — UI extension system specification
- [Driver Trait](../src-tauri/src/drivers/driver_trait.rs) — Rust trait all drivers implement
- [RPC Protocol](../src-tauri/src/plugins/rpc.rs) — JSON-RPC types used for communication
