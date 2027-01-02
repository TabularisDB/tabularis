<br />
<p align="center">
  <img src=".github/assets/banner-light.png#gh-light-mode-only" alt="Tabularis" width="100%">
  <img src=".github/assets/banner-dark.png#gh-dark-mode-only" alt="Tabularis" width="100%">
</p>

# Tabularis

Tabularis is an open-source SQL workspace for MySQL/MariaDB, SQLite and PostgreSQL, with [30+ additional drivers](https://tabularis.dev/plugins/drivers) available through plugins. Its MCP server lets AI agents explore schemas and run queries, with approval required for writes by default.

<p align="center">
  <b><a href="https://tabularis.dev">Website</a></b> ·
  <b><a href="https://tabularis.dev/wiki">Docs</a></b> ·
  <b><a href="https://tabularis.dev/download">Download</a></b> ·
  <b><a href="./CHANGELOG.md">Changelog</a></b>
</p>

<br />

<p align="center">
  <img src="https://img.shields.io/github/release/TabularisDB/tabularis.svg?style=flat" alt="Release" />
  <img src="https://img.shields.io/github/stars/TabularisDB/tabularis?style=flat" alt="Stars" />
  <img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FTabularisDB%2Ftabularis%2Fdownload-stats%2Fdownloads.json&amp;style=flat" alt="Downloads" />
  <img src="https://github.com/TabularisDB/tabularis/workflows/Release/badge.svg" alt="Build & Release" />
  <a href="https://www.blacksmith.sh/?utm_source=tabularis&amp;utm_medium=referral&amp;utm_campaign=sponsor"><img src="https://img.shields.io/badge/CI_powered_by-Blacksmith-0B1015?style=flat" height="20" alt="CI powered by Blacksmith" /></a>
  <a href="https://discord.com/invite/K2hmhfHRSt"><img src="https://img.shields.io/discord/1502944695808950282?color=5865F2&logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://gitster.dev/repo/TabularisDB/tabularis"><img src="https://gitster.dev/api/repositories/badge/cmlko1jr60005ne4yh7i7oy3e" alt="Gitster" /></a>
  <br />
  <a href="https://snapcraft.io/tabularis"><img src="https://img.shields.io/badge/snap-tabularis-blue?logo=snapcraft" alt="Snap Store" /></a>
  <a href="https://flatpark.org/apps/dev.tabularis.Tabularis/"><img src="https://img.shields.io/badge/flatpak-tabularis-4A90D9?logo=flatpak&logoColor=white" alt="Flatpak (Flatpark)" /></a>
  <a href="https://aur.archlinux.org/packages/tabularis-bin"><img src="https://img.shields.io/badge/AUR-tabularis--bin-1793D1?logo=archlinux&logoColor=white" alt="AUR" /></a>
  <a href="https://winstall.app/apps/Debba.Tabularis"><img src="https://img.shields.io/winget/v/Debba.Tabularis?label=WinGet&logo=windows&color=0078D4" alt="WinGet" /></a>
  <a href="https://www.tensorblock.co/mcp/servers/github-tabularisdb-tabularis-9ebf8200"><img src="https://mcp-index.tensorblock.co/v1/servers/github-tabularisdb-tabularis-9ebf8200/badge.svg" alt="Indexed on TensorBlock MCP Index" /></a>
</p>

<p align="center">
  <a href="https://vercel.com/open-source-program"><img alt="Vercel OSS Program" src="https://vercel.com/oss/program-badge-2026.svg" /></a>
</p>

<p align="center">
  <sub>
    <a href="./README.md">English</a> ·
    <a href="./docs/translations/README.it.md">Italiano</a> ·
    <a href="./docs/translations/README.es.md">Español</a> ·
    <a href="./docs/translations/README.zh-CN.md">中文</a> ·
    <a href="./docs/translations/README.fr.md">Français</a> ·
    <a href="./docs/translations/README.de.md">Deutsch</a> ·
    <a href="./docs/translations/README.ja.md">日本語</a> ·
    <a href="./docs/translations/README.ru.md">Русский</a> ·
    <a href="./docs/translations/README.tl.md">Tagalog</a> ·
    <a href="./docs/translations/README.ko.md">한국어</a> ·
    <a href="./docs/translations/README.pt-BR.md">Português (Brasil)</a> ·
    <a href="./docs/translations/README.ar.md" lang="ar">العربية</a>
    <br />
    The app also supports Traditional Chinese, Vietnamese and Indonesian.
  </sub>
</p>

<br />

<div align="center">
  <a href="https://tabularis.dev/overview?mtm_campaign=github-readme-overview-gif&mtm_source=github&mtm_medium=readme&mtm_content=readme-en" title="Watch the Tabularis overview video">
    <img src="https://raw.githubusercontent.com/TabularisDB/website/main/public/img/overview.gif" alt="Tabularis, a desktop SQL workspace, showing its query editor and data grid" />
  </a>
</div>

## Download

```bash
winget install Debba.Tabularis    # Windows
brew install --cask tabularis     # macOS
sudo snap install tabularis       # Linux
```

Or use the [install script](#install-script) for your system:

```bash
curl -fsSL https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.sh | sh    # macOS and Linux
```

```powershell
irm https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.ps1 | iex    # Windows (PowerShell)
```

Or grab an installer directly:

- **Windows:** [![Windows](https://img.shields.io/badge/Windows-Download-blue?logo=windows)](https://github.com/TabularisDB/tabularis/releases/download/v0.39.0/tabularis_0.39.0_x64-setup.exe)

- **macOS:** [![macOS (Apple Silicon)](https://img.shields.io/badge/macOS-Apple%20Silicon-black?logo=apple)](https://github.com/TabularisDB/tabularis/releases/download/v0.39.0/tabularis_0.39.0_aarch64.dmg) [![macOS (Intel)](https://img.shields.io/badge/macOS-Intel-black?logo=apple)](https://github.com/TabularisDB/tabularis/releases/download/v0.39.0/tabularis_0.39.0_x64.dmg)

- **Linux:** [![Linux AppImage](https://img.shields.io/badge/Linux-AppImage-green?logo=linux)](https://github.com/TabularisDB/tabularis/releases/download/v0.39.0/tabularis_0.39.0_amd64.AppImage) [![Linux .deb](https://img.shields.io/badge/Linux-.deb-orange?logo=debian)](https://github.com/TabularisDB/tabularis/releases/download/v0.39.0/tabularis_0.39.0_amd64.deb) [![Linux .rpm](https://img.shields.io/badge/Linux-.rpm-red?logo=redhat)](https://github.com/TabularisDB/tabularis/releases/download/v0.39.0/tabularis-0.39.0-1.x86_64.rpm)

The app UI is available in English, Italian, Spanish, Chinese (Simplified), Chinese (Traditional), French, German, Japanese, Russian, Korean, Tagalog, Portuguese (Brazilian), Vietnamese, Arabic and Indonesian.

> [!TIP]
> **Discord:** [Join our Discord server](https://discord.com/invite/K2hmhfHRSt) to talk with the maintainers, share feedback, and get help from the community.

## Table of Contents

- [Why tabularis?](#why-tabularis)
  - [Database support](#database-support)
- [Installation](#installation)
  - [Install script](#install-script)
  - [Windows](#windows)
  - [macOS](#macos)
  - [Linux (Snap)](#linux-snap)
  - [Linux (Flatpak)](#linux-flatpak)
  - [Linux (AppImage)](#linux-appimage)
  - [Arch Linux (AUR)](#arch-linux-aur)
  - [Solus Linux (eopkg)](#solus-linux-eopkg)
- [Updates](#updates)
- [Discord](#discord)
- [Changelog](#changelog)
- [Features](#features)
  - [Connection Management](#connection-management)
  - [Database Explorer](#database-explorer)
  - [SQL Editor](#sql-editor)
  - [SQL Notebooks](#sql-notebooks)
  - [Keyboard Shortcuts](#keyboard-shortcuts)
  - [Visual Query Builder](#visual-query-builder)
  - [Visual EXPLAIN](#visual-explain)
  - [Data Grid](#data-grid)
  - [Plugin System](#plugin-system)
  - [Logging](#logging)
  - [Configuration Storage](#configuration-storage)
  - [AI Features (Optional)](#ai-features-optional)
  - [MCP Server: AI Agent Integration](#mcp-server-ai-agent-integration)
  - [CLI Output Formats](#cli-output-formats)
- [Tech Stack](#tech-stack)
- [Development](#development)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [Sponsors and supporters](#sponsors-and-supporters)
- [Origin Story](#origin-story)
- [License](#license)

## Why tabularis?

|                                                                    |          **tabularis**           |           DBeaver CE           |     TablePlus      |   Beekeeper Studio    |
| ------------------------------------------------------------------ | :------------------------------: | :----------------------------: | :----------------: | :-------------------: |
| License                                                            |         Apache 2.0, free         | Apache 2.0, free (Pro is paid) |     Commercial     | GPLv3 (paid editions) |
| SQL notebooks (SQL + Markdown cells, cross-cell variables, charts) |                ✅                |               ❌               |         ❌         |          ❌           |
| Built-in MCP server for AI agents                                  |                ✅                |               ❌               |         ❌         |          ❌           |
| Plugins in **any language** (JSON-RPC over stdio)                  |                ✅                |      Java/Eclipse plugins      | JavaScript plugins |          ❌           |
| AI text-to-SQL with **local models** (Ollama)                      |                ✅                |    Cloud-based AI assistant    |         ❌         |          ❌           |
| Visual EXPLAIN with interactive plan graphs                        |                ✅                |               ✅               |         ❌         |          ❌           |
| Database drivers available | MySQL/MariaDB, SQLite, PostgreSQL + [30+ additional drivers](https://tabularis.dev/plugins/drivers) |              100+              |        20+         |          ~10          |

> [!NOTE]
> Comparison as of June 2026; features in other tools may have changed since. If you need dozens of drivers, use DBeaver. Tabularis focuses on doing a few databases well.

### Database support

By default, Tabularis automatically installs the official PostgreSQL plugin. The [driver catalog](https://tabularis.dev/plugins/drivers) shows the current number of installable driver plugins, including PostgreSQL. It combines [Tabularium](https://registry.tabularis.dev) with the [legacy registry](./plugins/registry.json). The table below lists examples.

**Shipped**

| Database                 | Plugin                                                                                          | Database       | Plugin                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------- |
| Google BigQuery          | [tabularis-bigquery-plugin](https://github.com/TabularisDB/tabularis-bigquery-plugin)           | CockroachDB    | [tabularis-cockroachdb-plugin](https://github.com/TabularisDB/tabularis-cockroachdb-plugin)     |
| ClickHouse               | [tabularis-clickhouse-plugin](https://github.com/TabularisDB/tabularis-clickhouse-plugin)       | LibSQL / Turso | [tabularis-libsql-plugin](https://github.com/TabularisDB/tabularis-libsql-plugin)               |
| Cloudflare D1            | [tabularis_cloudflare_d1_plugin](https://github.com/josejorge/tabularis_cloudflare_d1_plugin)   | MongoDB        | [tabularis-mongodb-plugin](https://github.com/danielnuld/tabularis-mongodb-plugin)              |
| Cloudflare D1 (HTTP API) | [cloudflare-tabularis](https://github.com/GabrielMalava/cloudflare-tabularis)                   | MongoDB Atlas  | [tabularis-mongodb-plugin](https://github.com/TabularisDB/tabularis-mongodb-plugin)             |
| DM / Dameng              | [tabularis-dameng-plugin](https://github.com/haos666/tabularis-dameng-plugin)                   | Oracle         | [tabularis-oracle-plugin](https://github.com/TabularisDB/tabularis-oracle-plugin)               |
| DuckDB                   | [tabularis-duckdb-plugin](https://github.com/TabularisDB/tabularis-duckdb-plugin)               | Redis (Go)     | [tabularis-redis-plugin-go](https://github.com/gzamboni/tabularis-redis-plugin-go)              |
| DynamoDB                 | [tabularis-dynamodb-plugin](https://github.com/TabularisDB/tabularis-dynamodb-plugin)           | Redis (Rust)   | [tabularis-redis-plugin](https://github.com/nicholas-papachriston/tabularis-redis-plugin)       |
| Elasticsearch            | [tabularis-elasticsearch-plugin](https://github.com/TabularisDB/tabularis-elasticsearch-plugin) | SQL Server     | [tabularis-sqlserver-plugin](https://github.com/TabularisDB/tabularis-sqlserver-plugin)         |
| Firestore                | [firestore-tabularis](https://codeberg.org/NewtTheWolf/firestore-tabularis)                     | CSV Folder     | [tabularis-csv-plugin](https://github.com/TabularisDB/tabularis-csv-plugin)                     |
| IBM Db2                  | [tabularis-db2-plugin](https://github.com/TabularisDB/tabularis-db2-plugin)                     | Google Sheets  | [tabularis-google-sheets-plugin](https://github.com/TabularisDB/tabularis-google-sheets-plugin) |
| IBM Informix             | [tabularis-informix-plugin](https://github.com/danielnuld/tabularis-informix-plugin)            | HackerNews     | [tabularis-hackernews-plugin](https://github.com/TabularisDB/tabularis-hackernews-plugin)       |
| Cassandra / ScyllaDB     | [tabularis-cassandra-plugin](https://github.com/TabularisDB/tabularis-cassandra-plugin)         | Harper         | [tabularis-harper-plugin](https://github.com/HarperFast/tabularis-harper-plugin)                |
| PostgreSQL               | [tabularis-postgresql-plugin](https://github.com/TabularisDB/tabularis-postgresql-plugin)       | Trino          | [tabularis-trino-plugin](https://github.com/TabularisDB/tabularis-trino-plugin)                 |
| Meilisearch              | [meilisearch-tabularis](https://github.com/NewtTheWolf/meilisearch-tabularis)                   | OpenSearch     | [tabularis-opensearch-plugin-go](https://github.com/Xrondev/tabularis-opensearch-plugin-go)     |
| SurrealDB                | [tabularis-surrealdb-plugin](https://github.com/TabularisDB/tabularis-surrealdb-plugin)         | Firebird       | [tabularis-firebird-plugin](https://github.com/TabularisDB/tabularis-firebird-plugin)           |

**On the bounty board**

| Status      | Databases                                                                    |
| ----------- | ---------------------------------------------------------------------------- |
| In progress    | InfluxDB                     |
| Coming soon    | Snowflake                    |
| Scoped         | TiDB        |
| Open           | Etcd, SQL Anywhere |

> [!NOTE]
> **Shipped** drivers are installable from the [plugin registry](https://tabularis.dev/plugins). Driver requests are on the [bounty board](https://tabularis.dev/plugins/bounties): claim one, sponsor one, or [request a database](https://github.com/TabularisDB/tabularis/discussions).

Tabularium also publishes [7 themes](https://tabularis.dev/plugins/themes), [Neon](https://registry.tabularis.dev/plugins/neon) for cloud database management and [Google Gemini](https://registry.tabularis.dev/plugins/gemini) as an AI assistant.

## Installation

### Install script

One command picks the right package from the [latest release](https://github.com/TabularisDB/tabularis/releases/latest), checks it against the SHA-256 digest GitHub lists for it, and installs it.

**macOS and Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.sh | sh
```

- **macOS** (Apple silicon or Intel): installs `tabularis.app` in `/Applications`, or in `~/Applications` when `/Applications` isn't writable.
- **Linux** (x86_64): installs the `.deb` with apt, or the `.rpm` with dnf, yum or zypper, as root or through sudo. Otherwise (no root or sudo, or none of those package managers) it puts the AppImage in `~/.local/bin/tabularis` with a menu entry. To choose, set `TABULARIS_INSTALL_METHOD` to `deb`, `rpm` or `appimage` on the `sh` side of the pipe:

  ```bash
  curl -fsSL https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.sh | TABULARIS_INSTALL_METHOD=appimage sh
  ```

**Windows** (x64)

```powershell
irm https://raw.githubusercontent.com/TabularisDB/tabularis/main/scripts/install.ps1 | iex
```

Runs the setup.exe silently. It installs for the current user, so no administrator rights are needed.

Read the scripts before running them: [`scripts/install.sh`](scripts/install.sh) and [`scripts/install.ps1`](scripts/install.ps1).

### Windows

**WinGet (Recommended)**

```bash
winget install Debba.Tabularis
```

**Direct Download**

Download the installer from the [Releases page](https://github.com/TabularisDB/tabularis/releases) and run it:

```
tabularis_x.x.x_x64-setup.exe
```

Follow the on-screen instructions to complete the installation.

### macOS

**Homebrew (Recommended)**

```bash
brew install --cask tabularis
```

[![Homebrew](https://img.shields.io/badge/Homebrew-Repository-orange?logo=homebrew)](https://github.com/debba/homebrew-tabularis)

**Direct Download**

Builds from **v0.13.1** onward are signed and notarized by Apple, so they open without any extra steps.

<details>
<summary>Notes for releases before v0.13.1</summary>

<br />

The notes below only apply to **older releases (before v0.13.1)** downloaded directly:

- You need to allow accessibility access (Privacy & Security) to the tabularis app. If you are upgrading and already have tabularis on the allowed list, remove it manually before accessibility access can be granted to the new version.
- You may need to run `xattr -c /Applications/tabularis.app` after copying the app to the Applications directory.

</details>

### Linux (Snap)

```bash
sudo snap install tabularis
sudo snap connect tabularis:password-manager-service   # allow keychain access for saved credentials
```

> [!IMPORTANT]
> The `password-manager-service` interface is not auto-connected by the Snap Store yet. Without it, saving a connection fails with a `Platform secure storage failure` error.

[![Snap Store](https://img.shields.io/badge/snap-tabularis-blue?logo=snapcraft)](https://snapcraft.io/tabularis)

### Linux (Flatpak)

```bash
flatpak remote-add --if-not-exists flatpark https://dl.flatpark.org/flatpark.flatpakrepo
flatpak install flatpark dev.tabularis.Tabularis
```

[![Flatpak (Flatpark)](https://img.shields.io/badge/flatpak-tabularis-4A90D9?logo=flatpak&logoColor=white)](https://flatpark.org/apps/dev.tabularis.Tabularis/)

### Linux (AppImage)

Download the `.AppImage` file from the [Releases page](https://github.com/TabularisDB/tabularis/releases), make it executable and run it:

```bash
chmod +x tabularis_x.x.x_amd64.AppImage
./tabularis_x.x.x_amd64.AppImage
```

### Arch Linux (AUR)

```bash
yay -S tabularis-bin
```

### Solus Linux (eopkg)

```bash
sudo eopkg it tabularis
```

## Updates

Tabularis checks for updates automatically on startup and notifies you when a new version is available. You can also download the latest version directly from the [Releases page](https://github.com/TabularisDB/tabularis/releases).

## Discord

Join our [Discord server](https://discord.com/invite/K2hmhfHRSt) to talk with the maintainers, share feedback, suggest features, or get help from the community.

## Changelog

Every release is documented in [CHANGELOG.md](./CHANGELOG.md).

## Features

### Connection Management

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/connections)</sub>

- Support for **MySQL/MariaDB**, **PostgreSQL** (with multi-schema support) and **SQLite**, with multi-database selection per connection.
- Save, manage, and clone connection profiles, with optional secure password storage in the system **Keychain**.
- **SSH Tunneling** with automatic readiness detection.
- **Docker containers** as a target, on this machine or on the SSH host, even when their port is not published. The container is looked up again when it is recreated.
- **Per-Connection Appearance:** override the icon ([Lucide](https://lucide.dev/icons/), emoji, or custom image) and accent color of each saved connection.

### Database Explorer

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/schema-management)</sub>

- **Tree View:** Browse tables, columns, keys, indexes, views, and stored routines, with inline editing from the sidebar.
- **ER Diagram:** Interactive Entity-Relationship visualization (pan, zoom, layout) with selective table diagram generation.
- **Context Actions:** Show data, count rows, modify schema, duplicate/delete tables.
- **SQL Dump & Import:** Export and restore databases with a single flow.
- **Table Export & Import:** Save one table, its structure and rows, as a SQL file and import it into any connection that uses the same driver, from the sidebar or the command palette.

### SQL Editor

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/editor)</sub>

- **Monaco Editor** with syntax highlighting and auto-completion, in a tabbed interface with isolated connections per tab and resizable **split view**.
- **Multi-Statement Execution:** Run All, Run Selected, or pick individual queries. Results appear in separate tabs with independent pagination.
- **Smart Query Splitting:** Correctly handles stored procedures, functions, and `$$`-delimited blocks.
- **SQL Files:** Open, edit, and save `.sql`, `.psql`, and `.pgsql` files in editor tabs without executing them.
- **Saved Queries** and an **AI assist overlay** directly in the editor.

### SQL Notebooks

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/notebooks)</sub>

- **Multi-Cell Workspace:** Combine SQL and Markdown cells in a single document, with inline results and bar/line/pie charts.
- **Cross-Cell Variables:** Reference another cell's full result as a table with `{{cell_N}}` (expanded to a CTE at run time), plus global `@paramName` parameters.
- **Typed Parameters:** A parameter is raw by default (its value is pasted into the SQL as typed) or opts into a type: text, number, boolean, date or a list of options. Typed values are sent as SQL values, edited as drafts and committed together with **Apply**, on PostgreSQL, MySQL/MariaDB and SQLite dialects.
- **Run All:** Sequential execution with stop-on-error option and completion summary.
- **Persistence & Export:** Auto-saved as `.tabularis-notebook` files; export as HTML, CSV, or JSON.
- Outline panel, drag & drop cell reordering, and AI-generated cell names.

#### Notebooks skill for coding agents

Install the [Tabularis notebooks skill](skills/tabularis-notebooks/SKILL.md) from your project directory for Claude Code, Codex or Cursor. The command installs only this skill, skipping Tabularis's internal contributor skills.

```bash
npx skills add TabularisDB/tabularis --skill tabularis-notebooks
```

The skill guides your agent through creating and editing portable `.tabularis-notebook` files offline, without requiring MCP or database access, and never authorizes executing SQL. For explicitly requested live database work, use the `tabularis-database` skill.

Adapt this example to your schema and reporting task.

> Create a notebook with a Markdown introduction, a required start-date parameter and a daily order count. Add a short note explaining how to interpret the result. Do not execute it.

### Keyboard Shortcuts

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/keyboard-shortcuts)</sub>

- **Built-in shortcuts** for navigation, editor, and data grid actions, platform-aware (`Cmd` on macOS, `Ctrl` on Windows/Linux).
- **Fully customizable:** Remap any non-locked shortcut from **Settings → Keyboard Shortcuts**; overrides persist to `keybindings.json`.
- Hold `Ctrl+Shift` in the sidebar to reveal numbered badges (1–9) for instant connection switching.

### Visual Query Builder

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/visual-query-builder)</sub>

- **Drag-and-Drop:** Build queries visually with ReactFlow.
- **Visual JOINs:** Connect tables to create relationships.
- **Advanced Logic:** WHERE/HAVING filters, aggregates (COUNT, SUM, AVG), sorting, and limits.
- **Real-time SQL:** Instant code generation.

### Visual EXPLAIN

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/visual-explain)</sub>

- **Interactive Plan Graphs:** Inspect execution plans as navigable node graphs instead of raw text.
- **Table, Raw, and AI Views:** Switch between exact node metrics, original database output, and optional AI-assisted analysis.
- **Cross-Database Support:** Works with PostgreSQL, MySQL/MariaDB, and SQLite using the best available `EXPLAIN` format per driver.
- **Faster Optimization Loops:** Spot expensive scans, estimate gaps, join behavior, and optimizer choices without leaving the editor.

#### Query optimization skill for coding agents

Install the [Tabularis query optimization skill](skills/tabularis-query-optimization/SKILL.md) from your project directory for Claude Code, Codex or Cursor. The command installs only this skill, skipping Tabularis's internal contributor skills.

```bash
npx skills add TabularisDB/tabularis --skill tabularis-query-optimization
```

For live schema and index inspection it follows the access rules of the [database skill](skills/tabularis-database/SKILL.md), so you can install both together:

```bash
npx skills add TabularisDB/tabularis --skill tabularis-database tabularis-query-optimization
```

The skill diagnoses slow SQL, interprets supplied or estimated plans and compares rewrites and index trade-offs without running the workload, `EXPLAIN ANALYZE` or DDL.

Adapt this example to your connection and query.

> On Demo Store, review the plan for my monthly orders report. Can a date range replace the function on the timestamp? Compare the two versions without running the report or creating indexes.

### Data Grid

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/data-grid)</sub>

- **Inline & Batch Editing:** Modify cells and commit multiple changes at once; create, delete, and multi-select rows.
- **Export:** Save results as CSV, JSON, NDJSON, Markdown, HTML or Excel (`.xlsx`), or copy selected rows straight to the clipboard. An Excel sheet holds up to 1,048,575 rows below its header; longer results continue on a new sheet that repeats the header.
- **JSON & JSONB Cells:** Syntax-highlighted in the grid, with a dedicated editor window (Tree / Monaco / Raw modes).
- **Spatial Data:** Initial GEOMETRY support for MySQL.

### Plugin System

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/plugins)</sub>

Tabularis is **hackable with an external plugin system**. Plugins are standalone executables that communicate with the app over **JSON-RPC 2.0 via stdin/stdout**, and can be written in any language.

- **Install Plugins:** Browse and install community drivers from **Settings → Available Plugins**, no restart required.
- **Manage Drivers:** View all registered drivers (built-in and plugins) in **Settings → Installed Drivers** and uninstall plugins with one click.
- **Any Database:** Add support for DuckDB, MongoDB, or any other database by writing or installing a plugin.
- **Plugin Registry:** Browse published drivers, themes, cloud integrations and AI assistants in the [Tabularium registry](https://registry.tabularis.dev). The app also loads legacy entries from [`plugins/registry.json`](./plugins/registry.json).
- **Developer Guide:** See [`plugins/PLUGIN_GUIDE.md`](./plugins/PLUGIN_GUIDE.md) to build your own driver in any language.
- **Declarative themes (development):** **Settings → Appearance** supports local packages (**Import theme → Local package**), previews and personal/VS Code imports without executable plugin activation. See the [theme author guide](./packages/create-plugin/THEMES.md) for the separate `tabularis-theme` CLI, packaging and release gates; public runtime/tooling rollout is not implied by this development feature.

#### Plugin development skill for coding agents

Install the [Tabularis plugin development skill](skills/tabularis-plugin-development/SKILL.md) inside your standalone driver repository for Claude Code, Codex or Cursor. The command installs only this skill, skipping Tabularis's internal contributor skills (such as GitNexus and PR review).

```bash
npx skills add TabularisDB/tabularis --skill tabularis-plugin-development
```

Use it when scaffolding, implementing or validating a database driver in its own repository without checking out Tabularis. Contributors modifying the Tabularis app itself should keep using the in-repo contributor skill and `.rules/plugins.md`.

Adapt this example to your target engine or data source.

> Scaffold a read-only driver for a demo data source. Implement table discovery and describe how to test the first query. Advertise only capabilities the driver actually supports.

### Logging

- Real-time log viewer in Settings, with level filtering and export to `.log` files.
- Automatically expand and inspect SQL queries in logs.
- **CLI Debug Mode:** Start with `tabularis --debug` for verbose logging from launch.

### Configuration Storage

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/configuration)</sub>

Configuration is stored in `~/.config/tabularis/` (Linux), `~/Library/Application Support/tabularis/` (macOS), or `%APPDATA%\tabularis\` (Windows): connection profiles, saved queries, app settings (`config.json`), custom themes, and per-connection editor preferences. You can move this folder from **Settings > Storage** (or with the `TABULARIS_DATA_DIR` environment variable), for example to an iCloud Drive or Dropbox folder to sync connections across machines; installed plugins always stay local. Tabs and queries are restored when you reopen a connection. The wiki covers the full file layout and every `config.json` option, including custom AI model overrides.

<details>
<summary>How Follow System works on Linux</summary>

<br />

On Linux, **Follow System** reads the XDG desktop settings portal's `org.freedesktop.appearance/color-scheme` preference and follows its live updates, including GNOME's dark-mode toggle with the standard Adwaita GTK theme. The resolved light/dark theme is applied explicitly to GTK window decorations and the webview. A portal value of `0` (no preference) resolves to light, so switching back to the desktop default cannot reuse the app's previously forced dark theme. If the portal is unavailable or returns an unsupported value, Tabularis falls back to the native window theme, then the browser media query. The default window capability grants `core:window:allow-set-theme` to allow native theme changes. macOS and Windows use native theme notifications. See [the portal specification](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Settings.html).

Portal command reads reuse one cached D-Bus connection, while the live watcher keeps its own connection. Failed reads discard the cached connection so the next request can reconnect; failed connection attempts are not cached. The existing two-second command timeout also bounds concurrent requests waiting for the cache.

</details>

### AI Features (Optional)

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/ai-assistant)</sub>

Optional Text-to-SQL and query explanation powered by **OpenAI**, **Anthropic**, **MiniMax**, **OpenRouter**, **Requesty**, **API Route**, **Ollama** (local models, no API key, full privacy), and any **OpenAI-compatible API** (Groq, Perplexity, Azure OpenAI, LocalAI, ...). Model lists are fetched from your provider and cached locally; custom models can be configured per provider.

To use [API Route](https://www.api-route.com), open **Settings > AI**, enable AI and select **API Route**. Save your API Route key, refresh the model list and choose a default model. Alternatively, set `API_ROUTE_API_KEY` in the environment of the desktop app or web server. The integration uses `https://global.api-route.com/v1/models` and `/chat/completions`; model access and billing depend on your API Route account. The provider's proxy settings apply to both endpoints. Adding API Route does not change existing provider selections.

The existing providers are **built in** and remain available offline. Install
additional providers, including **Google Gemini**, directly from **Settings → AI**
with **Install and use**, or manage external packages in the Plugin Center.
All API-key providers share a declarative HTTP runtime; existing credentials,
models, endpoints and proxy settings are preserved on upgrade. ChatGPT account
login remains built in.

To publish a provider, see the [AI assistant package guide](plugins/ai-assistants/README.md).

### MCP Server: AI Agent Integration

<sub>[Full reference on tabularis.dev →](https://tabularis.dev/wiki/mcp-server)</sub>

Tabularis includes a built-in **MCP (Model Context Protocol) server** that lets AI agents read your database schema and execute queries directly from their chat interface.

```bash
tabularis --mcp
```

**One-click setup** for Claude Desktop, Claude Code, Codex, Grok Build (terminal), Grok Build (formerly Cursor), Devin Desktop (formerly Windsurf) and Antigravity: open **MCP Server → Setup**, click **Install Config** next to your client, and restart it. Manual configuration is covered in the wiki.

Reads run without a prompt by default. Writes, schema changes and unrecognized statements require approval in Tabularis. Enable MCP read-only mode globally or per connection to block them.

#### Database skill for coding agents

Install the [Tabularis database skill](skills/tabularis-database/SKILL.md) from your project directory for Claude Code, Codex or Cursor. The command selects just this skill from the repository.

```bash
npx skills add TabularisDB/tabularis --skill tabularis-database
```

The skill guides your agent through schema inspection, queries and write previews. It grants no database access. Choose which connections to expose under **MCP Server → Safety → Connection access** and connect your client using **Install Config** above.

To install both the `tabularis-database` skill and the local `tabularis --mcp` server together as a single client package, see the [official Claude Code and Codex agent plugins guide](docs/agent-plugins.md).

Adapt this example to your connection and table.

> On Demo SQLite, show me how many pending orders would be marked as paid. Show me the SQL and leave the data unchanged.

#### Schema design skill for coding agents

Install the [Tabularis schema design skill](skills/tabularis-schema-design/SKILL.md) from your project directory for Claude Code, Codex or Cursor. The command selects just this skill from the repository.

```bash
npx skills add TabularisDB/tabularis --skill tabularis-schema-design
```

The skill drafts schema reviews and DDL proposals for the target dialect, from supplied DDL or authorized schema inspection through Tabularis MCP. It never applies DDL or changes data, and it works on its own with supplied DDL or a live MCP inspection.

To install both skills together and hand ordinary queries to `tabularis-database`:

```bash
npx skills add TabularisDB/tabularis --skill tabularis-database tabularis-schema-design
```

Adapt this example to your connection and tables.

> On Demo Store, review the `orders` and `customers` tables. Propose a foreign key and show how to check for orphan rows. Leave the database unchanged.

#### Available tools

Once connected, your AI agent can:

| Tool               | Description                                               |
| ------------------ | --------------------------------------------------------- |
| `list_connections` | List all saved database connections                       |
| `list_databases`   | List all databases available for a connection             |
| `list_schemas`     | List schemas and the object kinds the connection supports |
| `list_objects`     | List tables, views, materialized views or routines, in pages |
| `list_tables`      | List tables in a connection (with optional schema filter) |
| `describe_table`   | Get full schema: columns, indexes, foreign keys           |
| `run_query`        | Run SQL under the connection’s permissions and MCP safety settings |
| `explain_query`    | Get the estimated plan of a read query without running it |
| `start_query`      | Start a read query in the background and get a job ID     |
| `query_status`     | Get the state of a background query, and its result       |
| `cancel_query`     | Stop a background query                                   |
| `fetch_result_page` | Read another page of a paged query result                |
| `close_result`     | Release a paged result before it expires                  |
| `open_in_editor`   | Open a query in the desktop app; with `run`, also run it there if it is a single read that needs no approval |

Every tool accepts an optional `output_format` argument. JSON is the default, preserving the existing response format for all clients. You can choose JSON or [TOON](https://toonformat.dev/) as the default under **Settings → MCP Server Integration**; a tool call's `output_format` argument overrides that preference. TOON is especially compact for tabular query results passed to an LLM. MCP transport remains JSON-RPC in either mode; only the text inside the tool result changes.

To read a large result in pages, pass `page_size` (up to 1,000) to `run_query`. The query runs once and up to `limit` rows (100 by default, at most 10,000 with paging) stay in the memory of the MCP server; if they don't fit on one page, the reply has a `handle` for `fetch_result_page`. `end_of_results` marks the real end, while `truncated_by` says that rows are missing: `limit`, `snapshot_size` (16 MB) or `driver`. A page holds at most 256 KB of text, and a row that is larger on its own is listed under `skipped_rows`. Results are released after 15 minutes, on `close_result`, when newer ones need the room, and when the client disconnects. Access to the connection is checked again on every page, and a change to its parameters or to the approval mode that applies to it releases the result. Paging works for reads only.

For a query that takes long, `start_query` returns a `job_id` at once and the client can use other tools meanwhile. It runs reads only, under the same access, read-only and approval settings as `run_query`. `query_status` returns the state: `waiting_for_approval`, `running`, `cancel_requested`, `completed`, `failed`, `cancelled` or `cancel_unconfirmed`. A completed query comes with the first page of its rows and a `handle` for the others, with the limits described above; polling never runs the query again. `cancel_query` reports `cancelled` only when the query never started or the database confirmed that it stopped. MySQL, MariaDB and SQLite confirm; plugin drivers, such as PostgreSQL, are asked to stop but can't confirm it, so their state becomes `cancel_unconfirmed` and the query may still be running. Background results are kept apart from those of `run_query`, so neither pushes out the other. Up to 4 background queries can wait or run at a time, each for up to 30 minutes. A job ID works only in the session that started it, for up to 15 minutes after the query ended (only the last 64 ended queries are kept), and all background queries are stopped when the client disconnects.

`list_schemas` and `list_objects` return names only, up to `page_size` at a time (100 by default, at most 500). Pass `next_cursor` back as `cursor` for the next page; it is `null` on the last one. `list_objects` needs a `kind` (`table`, `view`, `materialized_view` or `routine`) and, on a database with named schemas, a `schema` (`public` by default on PostgreSQL). A kind the driver doesn't declare is an error, not an empty list. Overloaded routines are listed separately, with the `signature` the driver reports. Both tools work with plugin drivers.

#### Example prompts

> "Show me all tables in my production database and describe the `orders` table"

> "Write and run a query to find the top 10 customers by total order value this month"

> "Check if there are any missing indexes on the `users` table"

### CLI Output Formats

This is the output contract that the CLI data commands will use (#2055, #2057), so scripts can tell an empty result from a failed or a cut one. stdout holds only data. Logs, the table footer and truncation notes go to stderr.

No released command takes `--format` yet. Each data command takes `--format table|json|jsonl|csv` when it lands:

- **`json`**: one object. Rows are arrays in column order, so two columns with the same name keep both values:

  ```json
  {"columns":[{"name":"id"},{"name":"id"}],"rows":[[1,2]],"row_count":1,"limit":100,"truncated":false}
  ```

  `limit` is the row cap, or `null`. When rows or values are missing, `truncated` is `true` and `truncated_by` gives one reason, in this priority: `limit`, `driver`, `result_sets` (the statement returned more result sets, as a MySQL `CALL` can; only the first is shown), `value` (a binary value is only its 10 KiB preview).
- **`jsonl`**: a header line, one array per row, then an end line. If the end line is missing, the output stopped early.

  ```
  {"kind":"header","columns":[{"name":"id"},{"name":"id"}]}
  [1,2]
  {"kind":"end","row_count":1,"limit":100,"truncated":false}
  ```
- **`csv`**: the header row is always written, also for zero rows. A MySQL connection through a bastion gets no column names for zero rows, so there the header is an empty line and `json` has `"columns":[]`. Fields with a comma, a quote, CR or LF are quoted as in RFC 4180. NULL is an empty field and an empty string is `""`, so they differ only by quoting: a NULL in a one-column result is an empty line, which many readers skip. Use `json` or `jsonl` when NULL matters. Lines end with LF.
- **`table`** (default): an aligned table for terminals. Control characters are shown as escapes such as `\n`. Bidi and zero-width characters are escaped too. The row count goes to stderr.

Values are the same as in MCP results: an integer beyond ±(2^53 − 1) is a decimal string, and binary is a `BLOB:<size>:<mime>:<base64>` string.

| Exit code | Meaning |
| --------- | ------- |
| 0 | Success, including zero rows |
| 1 | Internal error (config, keychain, I/O) |
| 2 | Bad input or usage |
| 3 | Connection not found, or CLI access is off. A hidden connection looks like a missing one. |
| 4 | Connection or query failed |
| 5 | Incomplete output: what was written is valid, but rows or values were cut. Put a `LIMIT` in the SQL if you only want a sample. |
| 130 | Reserved for commands that can be interrupted (SIGINT). No command uses it yet. |
| 141 | The reader closed stdout, for example `\| head -n 1`. Tabularis stops without a message. |

## Tech Stack

| Layer    | Stack                                 |
| -------- | ------------------------------------- |
| Frontend | React 19, TypeScript, Tailwind CSS v4 |
| Backend  | Rust, Tauri v2, SQLx                  |

## Development

**Setup**

```bash
pnpm install
pnpm tauri dev
```

**Build**

```bash
pnpm tauri build
```

## Roadmap

- [x] [Plugin registry platform — OAuth publishing, release sync, download analytics](https://github.com/TabularisDB/tabularis/issues/196)
- [x] [SQL Server driver — implementation roadmap & call for contributors](https://github.com/TabularisDB/tabularis/issues/150)
- [x] [[Feat]: Allow loading of multiple Databases per connection](https://github.com/TabularisDB/tabularis/issues/47)
- [x] [Command Palette](https://github.com/TabularisDB/tabularis/issues/25)
- [x] [JSON/JSONB Editor & Viewer](https://github.com/TabularisDB/tabularis/issues/24)
- [x] [SQL Formatting / Prettier](https://github.com/TabularisDB/tabularis/issues/23)
- [x] [Visual Explain Analyze](https://github.com/TabularisDB/tabularis/issues/22)
- [x] [Plugin System](https://github.com/TabularisDB/tabularis/issues/19)
- [x] [Query History](https://github.com/TabularisDB/tabularis/issues/18)
- [ ] [[Feat]: Tabularis CLI for saved connections, SQL and automation (tracking)](https://github.com/TabularisDB/tabularis/issues/2054)
- [ ] [UI design system & visual identity — call for contributors](https://github.com/TabularisDB/tabularis/issues/195)
- [ ] [Feature: Remote Control](https://github.com/TabularisDB/tabularis/issues/46)
- [ ] [Data Compare / Diff Tool](https://github.com/TabularisDB/tabularis/issues/21)
- [ ] [Team Collaboration](https://github.com/TabularisDB/tabularis/issues/20)
- [ ] [Better SQLite Support](https://github.com/TabularisDB/tabularis/issues/17)
- [ ] [Better PostgreSQL Support](https://github.com/TabularisDB/tabularis/issues/16)

## Contributing

Contributions are welcome, see [CONTRIBUTING.md](./CONTRIBUTING.md). Good places to start:

- [UI design system & visual identity: call for contributors](https://github.com/TabularisDB/tabularis/issues/195)
- Write a driver plugin in any language with the [Plugin Guide](./plugins/PLUGIN_GUIDE.md)

<!-- SPONSORS:START -->

## Sponsors and supporters

- <a href="https://www.serversmtp.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/turbosmtp_compact.png" height="28" alt="turboSMTP" /></a> **[turboSMTP](https://www.serversmtp.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Professional SMTP relay that delivers your emails straight to the inbox, never to spam
- <a href="https://www.kilo.ai/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/kilocode_compact.png" height="28" alt="Kilo Code" /></a> **[Kilo Code](https://www.kilo.ai/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Open source AI coding agent to build, ship, and iterate faster with 500+ models
- <a href="https://openai.com/codex/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/openai_compact.png" height="28" alt="OpenAI" /></a> **[OpenAI](https://openai.com/codex/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Supporting Tabularis through the Codex for Open Source program.
- <a href="https://claude.com/programs/startups?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/anthropic_compact.png" height="28" alt="Anthropic" /></a> **[Anthropic](https://claude.com/programs/startups?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Supporting Tabularis through the Claude for Startups program.
- <a href="https://neon.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/neon_compact.svg" height="28" alt="Neon" /></a> **[Neon](https://neon.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Managed Postgres with database branching, supporting Tabularis through the Neon Open Source Program.
- <a href="https://www.coderabbit.ai/oss?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/coderabbit_compact.svg" height="28" alt="CodeRabbit" /></a> **[CodeRabbit](https://www.coderabbit.ai/oss?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Automated code reviews for Tabularis pull requests.
- <a href="https://www.blacksmith.sh/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/blacksmith_compact.svg" height="28" alt="Blacksmith" /></a> **[Blacksmith](https://www.blacksmith.sh/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Faster, cheaper GitHub Actions runners, powering the CI behind Tabularis.
- <a href="https://m.do.co/c/f6ab3d158275?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/digitalocean_compact.png" height="28" alt="DigitalOcean" /></a> **[DigitalOcean](https://m.do.co/c/f6ab3d158275?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Simple, predictable cloud infrastructure for developers and growing teams.
- <a href="https://vercel.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/vercel_compact.svg" height="28" alt="Vercel" /></a> **[Vercel](https://vercel.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — The platform for the modern web: ship, preview, and scale frontend apps with zero config.
- <a href="https://usero.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/usero_compact.png" height="28" alt="Usero" /></a> **[Usero](https://usero.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Feedback becomes code. Automatically.
- <a href="https://devglobe.app/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/devglobe_compact.png" height="28" alt="DevGlobe" /></a> **[DevGlobe](https://devglobe.app/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Connect your IDE, show up on the globe, and showcase your projects to a community of builders.
- <a href="https://tolgee.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/tolgee_compact.svg" height="28" alt="Tolgee" /></a> **[Tolgee](https://tolgee.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Open-source localization platform to translate your app in context, without the spreadsheet chaos.
- <a href="https://1password.com/developers?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/1password_compact.png" height="28" alt="1Password" /></a> **[1Password](https://1password.com/developers?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — The password and secrets manager developers trust, free for open-source projects.
- <a href="https://www.jetbrains.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/jetbrains_compact.png" height="28" alt="JetBrains" /></a> **[JetBrains](https://www.jetbrains.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Professional developer tools: IntelliJ IDEA, WebStorm, DataGrip and the rest of the All Products Pack.
- <a href="https://signpath.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/signpath_compact.png" height="28" alt="SignPath" /></a> **[SignPath](https://signpath.io/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Code signing for open source: signed Windows releases without the certificate bill.
- <a href="https://zeny.gg/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/zeny.svg" height="28" alt="Zeny" /></a> **[Zeny](https://zeny.gg/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — A multi-purpose Discord Bot — Done Right
- <a href="https://www.nitrokey.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/nitrokey_compact.png" height="28" alt="Nitrokey" /></a> **[Nitrokey](https://www.nitrokey.com/?utm_source=tabularis&utm_medium=referral&utm_campaign=sponsor)** — Open-source FIDO2 security keys, used to test hardware-backed SSH connections in Tabularis.
- <a href="https://exa.ai/?utm_source=github&utm_medium=readme&utm_campaign=oss_builder_grant&utm_content=oss_80e07d4ec09ec7bdee4f4f347bfe408c" target="_blank"><img src="https://tabularis.dev/img/logos/sponsors/exa_compact.svg" height="28" alt="Exa" /></a> **[Exa](https://exa.ai/?utm_source=github&utm_medium=readme&utm_campaign=oss_builder_grant&utm_content=oss_80e07d4ec09ec7bdee4f4f347bfe408c)** — Web search for AI applications. Exa supports Tabularis with API credits through Exa for Open Source.

_[Become a sponsor →](https://tabularis.dev/sponsors)_

<!-- SPONSORS:END -->

## Origin Story

Tabularis started as an experiment: how far could AI-assisted development get in building a working tool from scratch? Further than expected: it's now an actively maintained project with regular releases and a plugin ecosystem.

## License

[Apache License 2.0](./LICENSE)

---

<p align="center">
  Like tabularis? <a href="https://github.com/TabularisDB/tabularis">Star the repo</a> ⭐, it helps the project a lot.
</p>

<p align="center">
  <a href="https://repostars.dev/?repos=TabularisDB%2Ftabularis&theme=dark">
    <img src="https://repostars.dev/api/embed?repo=TabularisDB%2Ftabularis&theme=dark" alt="RepoStars" />
  </a>
</p>
