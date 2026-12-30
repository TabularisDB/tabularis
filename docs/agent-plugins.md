# Tabularis Host Agent Plugins (Claude Code & Codex)

Tabularis ships first-party host agent plugin packages for **Claude Code** and **OpenAI Codex**. Each plugin bundles:

1. The public [`tabularis-database`](../skills/tabularis-database/SKILL.md) skill (packaged directly from the single canonical source—never shipping internal contributor skills from `.claude/skills` or `.agents/skills`).
2. A local MCP server registration (`tabularis`) that launches your locally installed Tabularis executable in MCP mode (`tabularis --mcp`).

> [!NOTE]
> These are **host agent plugins** for coding-agent clients (Claude Code and Codex). They are separate from [Tabularis database driver plugins](../plugins/PLUGIN_GUIDE.md).

## Compatibility

| Component | Supported versions | Platforms |
| --- | --- | --- |
| **Tabularis Desktop** | `0.39.0+` (any release supporting `tabularis --mcp`) | macOS, Linux, Windows |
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
│   ├── bin/tabularis-mcp-launcher.mjs   # Symlink -> scripts/agent-plugins/tabularis-mcp-launcher.mjs
│   └── skills/tabularis-database        # Symlink -> skills/tabularis-database
└── codex/
    ├── .codex-plugin/plugin.json        # Codex plugin manifest
    ├── .mcp.json                        # MCP server definition (cwd: "." + ./bin/tabularis-mcp-launcher.mjs)
    ├── bin/tabularis-mcp-launcher.mjs   # Synced regular file (verified byte-identical to canonical launcher)
    └── skills/tabularis-database/
        └── SKILL.md                     # Synced regular file (verified byte-identical to skills/tabularis-database/SKILL.md)
```

Codex's local-path plugin installer copies only regular files and directories (skipping symlinks), so `agent-plugins/codex/` contains generated regular files kept in sync with `skills/tabularis-database/SKILL.md` and `scripts/agent-plugins/tabularis-mcp-launcher.mjs` via `node scripts/agent-plugins/manage-agent-plugin.mjs sync` and verified by SHA-256 parity tests.

## Preflight Check (Executable & Duplicate MCP Detection)

Before installing, run the non-destructive preflight helper to verify that the local Tabularis binary is discoverable and check whether a user-managed `tabularis` MCP server is already registered:

```bash
# Claude Code
node scripts/agent-plugins/manage-agent-plugin.mjs check --client claude-code

# Codex
node scripts/agent-plugins/manage-agent-plugin.mjs check --client codex
```

The preflight check:

- Searches `TABULARIS_EXECUTABLE` (or `TABULARIS_BIN`), `PATH`, and standard macOS/Linux/Windows install paths for the Tabularis binary. If missing, it prints install instructions and exits non-zero.
- Inspects `~/.claude.json` (both user-scope `mcpServers.tabularis` and local-scope `projects.<path>.mcpServers.tabularis`) for Claude Code, or `~/.codex/config.toml` (`mcp_servers.tabularis`) for Codex without modifying them.
- Warns when an existing `tabularis` MCP entry is present so you do not end up with duplicate `tabularis` MCP servers.

## Installation, Discovery & Removal

### Claude Code

**Install from the GitHub marketplace:**

```text
/plugin marketplace add TabularisDB/tabularis
/plugin install tabularis@tabularis
```

**Or stage a standalone local plugin directory (works on Windows even with `core.symlinks=false`):**

```bash
node scripts/agent-plugins/manage-agent-plugin.mjs install \
  --client claude-code \
  --target /path/to/local-plugins/tabularis-claude-code
```

Staging only writes the self-contained plugin files and does not automatically register or enable the plugin. Load the staged directory in Claude Code with `--plugin-dir`:

```bash
claude --plugin-dir /path/to/local-plugins/tabularis-claude-code
```

**Verify discovery:**

- Run `/plugin` in Claude Code and confirm `tabularis` is listed and enabled.
- Confirm the `tabularis:tabularis-database` skill and the `tabularis` MCP tools (`list_connections`, `list_tables`, `describe_table`, `run_query`, etc.) are available.

**Remove:**

```text
/plugin uninstall tabularis@tabularis
```

Or for a locally staged directory:

```bash
node scripts/agent-plugins/manage-agent-plugin.mjs uninstall \
  --client claude-code \
  --target /path/to/local-plugins/tabularis-claude-code
```

Removing the plugin leaves any user-managed entries in `~/.claude.json` untouched.

### OpenAI Codex

**Install from the repository's `.agents/plugins/marketplace.json` catalog:**

1. Clone or pull `TabularisDB/tabularis` locally (or import the repository marketplace catalog into your Codex workspace).
2. Codex discovers `.agents/plugins/marketplace.json`, which references `./agent-plugins/codex` with regular files for both `skills/tabularis-database/SKILL.md` and `bin/tabularis-mcp-launcher.mjs`.
3. Enable or install the `tabularis` plugin from Codex's plugin manager / `/plugins` UI.

**Or stage a standalone local plugin directory into your own workspace:**

```bash
node scripts/agent-plugins/manage-agent-plugin.mjs install \
  --client codex \
  --target /path/to/local-plugins/tabularis-codex
```

Staging only writes the self-contained plugin files and does not register the plugin automatically. Point your workspace's `.agents/plugins/marketplace.json` entry at the staged directory (for example `"source": "./local-plugins/tabularis-codex"` when staged inside that workspace) and enable `tabularis` in Codex.

**Verify discovery:**

- Confirm `tabularis` appears in Codex's installed plugins list and that the `tabularis-database` skill and `tabularis` MCP server tools are loaded.

**Remove:**

Remove or disable the plugin in Codex's plugin manager, or for a locally staged directory:

```bash
node scripts/agent-plugins/manage-agent-plugin.mjs uninstall \
  --client codex \
  --target /path/to/local-plugins/tabularis-codex
```

Removing the plugin leaves any user-managed entries in `~/.codex/config.toml` untouched.

## Coexistence with MCP Server → Setup (`Install Config`)

Tabularis also offers one-click MCP registration in **MCP Server → Setup → Install Config** (see the [MCP Server wiki](https://tabularis.dev/wiki/mcp-server)). Both entry points can coexist safely, but you should avoid registering two `tabularis` MCP servers in the same client at once:

- If you already ran **Install Config** (which adds `tabularis` to `~/.claude.json` or `~/.codex/config.toml`), either remove that manual entry (`claude mcp remove tabularis` or `codex mcp remove tabularis`) before enabling the plugin, or keep your existing MCP registration and install only the skill (`npx skills add TabularisDB/tabularis --skill tabularis-database`).
- Uninstalling the plugin never removes or modifies user-managed MCP entries in `~/.claude.json` or `~/.codex/config.toml`.

## Missing Executable & Custom Install Paths

If Tabularis is installed in a non-standard location (such as an AppImage or custom build directory), set `TABULARIS_EXECUTABLE` in your environment before starting Claude Code or Codex:

```bash
export TABULARIS_EXECUTABLE="/path/to/tabularis"
```

When the executable cannot be found, `tabularis-mcp-launcher.mjs` writes actionable setup instructions to `stderr` (never to `stdout`, preserving MCP JSON-RPC framing) and exits with code `127`.

## Security & Privacy Guarantees

- **No credential prompts:** Plugin installation and launch never ask for database passwords, tokens, or connection strings.
- **No silent exposure changes:** Installing or removing the plugin never reads or modifies Tabularis's saved connections, MCP connection allowlist (**MCP Server → Safety → Connection access**), read-only mode, or approval rules.
- **Enforced by Tabularis:** All reads, writes, read-only blocks, and approval dialogs remain enforced by your local Tabularis instance.

## Automated Verification

Run the automated test suite (covering manifests, canonical parity, exclusion of contributor skills, missing executable guidance, pre-existing MCP registration detection, safe atomic install/uninstall, signal forwarding, and read + blocked write against a disposable read-only MCP profile):

```bash
pnpm test:agent-plugins
```
