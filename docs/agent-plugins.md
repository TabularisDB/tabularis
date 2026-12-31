# Tabularis Host Agent Plugins (Claude Code & Codex)

Tabularis ships first-party host agent plugin packages for **Claude Code** and **OpenAI Codex**. Each plugin bundles:

1. The public [`tabularis-database`](../skills/tabularis-database/SKILL.md) skill (synced directly from the single canonical source and verified byte-identical in CI—never shipping internal contributor skills from `.claude/skills` or `.agents/skills`).
2. A local MCP server registration (`tabularis`) that launches your locally installed Tabularis executable in MCP mode (`tabularis --mcp`, including Linux Flatpak installs via `flatpak run dev.tabularis.Tabularis --mcp`).

> [!NOTE]
> These are **host agent plugins** for coding-agent clients (Claude Code and Codex). They are separate from [Tabularis database driver plugins](../plugins/PLUGIN_GUIDE.md).

## Compatibility

| Component | Supported versions | Platforms |
| --- | --- | --- |
| **Tabularis Desktop** | `0.39.0+` (any release supporting `tabularis --mcp`) | macOS, Linux (native, Snap, Flatpak), Windows |
| **Claude Code** | `2.1+` (plugin marketplace & `.claude-plugin/plugin.json` support) | macOS, Linux, Windows |
| **OpenAI Codex** | `0.122+` (verified lower bound supporting `.codex-plugin/plugin.json` & string-form `.agents/plugins/marketplace.json` sources) | macOS, Linux, Windows |
| **Node.js** | `18.17+` (runs the cross-platform `tabularis-mcp-launcher.mjs` wrapper) | macOS, Linux, Windows |

## Package Layout

```text
.claude-plugin/marketplace.json          # Claude Code marketplace catalog
.agents/plugins/marketplace.json         # Codex marketplace catalog
agent-plugins/
├── claude-code/
│   ├── .claude-plugin/plugin.json       # Claude Code plugin manifest
│   ├── .mcp.json                        # MCP server definition (${CLAUDE_PLUGIN_ROOT})
│   ├── bin/tabularis-mcp-launcher.mjs   # Synced regular file (verified byte-identical in CI)
│   └── skills/tabularis-database/
│       └── SKILL.md                     # Synced regular file (verified byte-identical in CI)
└── codex/
    ├── .codex-plugin/plugin.json        # Codex plugin manifest
    ├── .mcp.json                        # MCP server definition (cwd: "." + ./bin/tabularis-mcp-launcher.mjs)
    ├── bin/tabularis-mcp-launcher.mjs   # Synced regular file (verified byte-identical in CI)
    └── skills/tabularis-database/
        └── SKILL.md                     # Synced regular file (verified byte-identical in CI)
```

Both packages ship regular files so Windows checkouts (`core.symlinks=false`) and Codex's local plugin installer always receive real runnable files. Contributors who edit `skills/tabularis-database/SKILL.md` or `scripts/agent-plugins/tabularis-mcp-launcher.mjs` should run `node scripts/agent-plugins/manage-agent-plugin.mjs sync`; CI runs `pnpm test:agent-plugins` to prevent any drift.

## Avoid Duplicate `tabularis` MCP Servers

> [!IMPORTANT]
> If you previously ran **MCP Server → Setup → Install Config** in Tabularis (or added `tabularis` manually via `claude mcp add` / `codex mcp add`), remove that user-level entry **before** installing the plugin so your client does not register two `tabularis` MCP servers at once:
>
> - **Claude Code:** `claude mcp remove tabularis`
> - **Codex:** `codex mcp remove tabularis`
>
> Alternatively, keep your existing MCP registration and install only the skill (`npx skills add TabularisDB/tabularis --skill tabularis-database`).

You can also run the read-only preflight check from a local clone before installing:

```bash
# Claude Code
node scripts/agent-plugins/manage-agent-plugin.mjs check --client claude-code

# Codex
node scripts/agent-plugins/manage-agent-plugin.mjs check --client codex
```

The preflight check verifies local Tabularis executable discovery (including Flatpak on Linux), canonical file parity, and inspects `~/.claude.json` (both user scope and local project scopes) or `${CODEX_HOME:-~/.codex}/config.toml` without modifying them.

## Installation, Discovery & Removal

### Claude Code

**Install from the GitHub marketplace:**

```text
/plugin marketplace add TabularisDB/tabularis
/plugin install tabularis@tabularis
```

**Or load directly from a local checkout:**

```bash
claude --plugin-dir ./agent-plugins/claude-code
```

**Verify discovery:**

- Run `/plugin` in Claude Code and confirm `tabularis` is listed and enabled.
- Confirm the `tabularis:tabularis-database` skill and the `tabularis` MCP tools (`list_connections`, `list_tables`, `describe_table`, `run_query`, etc.) are available.

**Remove:**

```text
/plugin uninstall tabularis@tabularis
```

Removing the plugin leaves any user-managed entries in `~/.claude.json` untouched.

### OpenAI Codex

**Install from the repository's `.agents/plugins/marketplace.json` catalog:**

1. Clone or pull `TabularisDB/tabularis` locally (or import the repository marketplace catalog into your Codex workspace).
2. Codex discovers `.agents/plugins/marketplace.json`, which references `./agent-plugins/codex` with regular files for both `skills/tabularis-database/SKILL.md` and `bin/tabularis-mcp-launcher.mjs`.
3. Enable or install the `tabularis` plugin from Codex's plugin manager / `/plugins` UI.

**Verify discovery:**

- Confirm `tabularis` appears in Codex's installed plugins list and that the `tabularis-database` skill and `tabularis` MCP server tools are loaded.

**Remove:**

Remove or disable the plugin in Codex's plugin manager. Removing the plugin leaves any user-managed entries in `${CODEX_HOME:-~/.codex}/config.toml` untouched.

## Missing Executable & Custom Install Paths

The bundled launcher searches in order:

1. `TABULARIS_EXECUTABLE` (or `TABULARIS_BIN`) environment override
2. `tabularis` on `PATH`
3. Standard macOS (`/Applications/Tabularis.app/...`), Linux (`/usr/local/bin/tabularis`, `/usr/bin/tabularis`, `/snap/bin/tabularis`, `~/.local/bin/tabularis`), and Windows (`%LOCALAPPDATA%\Tabularis\tabularis.exe`, `%ProgramFiles%\Tabularis\tabularis.exe`) paths
4. On Linux, the official Flatpak app (`dev.tabularis.Tabularis`, launched via `flatpak run dev.tabularis.Tabularis --mcp`)

If Tabularis is installed in another location (such as an AppImage or custom build directory), set `TABULARIS_EXECUTABLE` before starting Claude Code or Codex:

```bash
export TABULARIS_EXECUTABLE="/path/to/tabularis"
```

When the executable cannot be found, `tabularis-mcp-launcher.mjs` writes actionable setup instructions to `stderr` (never to `stdout`, preserving MCP JSON-RPC framing) and exits with code `127`.

## Security & Privacy Guarantees

- **No credential prompts:** Plugin installation and launch never ask for database passwords, tokens, or connection strings.
- **No silent exposure changes:** Installing or removing the plugin never reads or modifies Tabularis's saved connections, MCP connection allowlist (**MCP Server → Safety → Connection access**), read-only mode, or approval rules.
- **Enforced by Tabularis:** All reads, writes, read-only blocks, and approval dialogs remain enforced by your local Tabularis instance.

## Automated Verification

Run the automated test suite (also enforced in CI):

```bash
pnpm test:agent-plugins
```
