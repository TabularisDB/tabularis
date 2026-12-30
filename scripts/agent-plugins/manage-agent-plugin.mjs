#!/usr/bin/env node
/**
 * Sync and preflight check utility for the official Tabularis Claude Code and
 * Codex host agent plugins.
 *
 * - `sync`: copies the canonical `skills/tabularis-database/SKILL.md` and
 *   `scripts/agent-plugins/tabularis-mcp-launcher.mjs` as regular files into
 *   both `agent-plugins/claude-code` and `agent-plugins/codex` so Windows
 *   checkouts (`core.symlinks=false`) and Codex's local installer always get
 *   real runnable files.
 * - `check`: verifies SHA-256 parity with the canonical sources, checks local
 *   Tabularis executable discovery, and inspects `~/.claude.json` (user and
 *   local project scopes) or `${CODEX_HOME:-~/.codex}/config.toml` read-only
 *   for an existing `tabularis` MCP entry.
 */
import {createHash} from 'node:crypto';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    rmSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
    formatMissingExecutableGuidance,
    resolveTabularisExecutable,
} from './tabularis-mcp-launcher.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..');
export const CANONICAL_SKILL_PATH = join(REPO_ROOT, 'skills', 'tabularis-database', 'SKILL.md');
export const CANONICAL_LAUNCHER_PATH = join(SCRIPT_DIR, 'tabularis-mcp-launcher.mjs');

export const SUPPORTED_CLIENTS = {
    'claude-code': {
        id: 'claude-code',
        displayName: 'Claude Code',
        pluginSourceDir: join(REPO_ROOT, 'agent-plugins', 'claude-code'),
        manifestRelativePath: join('.claude-plugin', 'plugin.json'),
        marketplaceRelativePath: join('.claude-plugin', 'marketplace.json'),
    },
    codex: {
        id: 'codex',
        displayName: 'Codex',
        pluginSourceDir: join(REPO_ROOT, 'agent-plugins', 'codex'),
        manifestRelativePath: join('.codex-plugin', 'plugin.json'),
        marketplaceRelativePath: join('.agents', 'plugins', 'marketplace.json'),
    },
};

export function sha256File(filePath) {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Strips `# ...` comments outside quoted strings and checks for a
 * `mcp_servers.tabularis` table header, dotted key, or inline table entry in
 * Codex's `config.toml`.
 *
 * @param {string} raw
 * @returns {boolean}
 */
export function hasCodexTabularisMcpEntry(raw) {
    // Strip multi-line strings and single-line comments without misreading quotes inside comments.
    let cleaned = '';
    for (let i = 0; i < raw.length; i += 1) {
        if (raw.startsWith('"""', i)) {
            const end = raw.indexOf('"""', i + 3);
            if (end === -1) break;
            i = end + 2;
            cleaned += '""';
            continue;
        }
        if (raw.startsWith("'''", i)) {
            const end = raw.indexOf("'''", i + 3);
            if (end === -1) break;
            i = end + 2;
            cleaned += "''";
            continue;
        }
        const ch = raw[i];
        if (ch === '"' || ch === "'") {
            const quote = ch;
            cleaned += ch;
            i += 1;
            while (i < raw.length) {
                const c = raw[i];
                cleaned += c;
                if (quote === '"' && c === '\\' && i + 1 < raw.length) {
                    i += 1;
                    cleaned += raw[i];
                } else if (c === quote || c === '\n') {
                    break;
                }
                i += 1;
            }
            continue;
        }
        if (ch === '#') {
            while (i < raw.length && raw[i] !== '\n') i += 1;
            if (i < raw.length) cleaned += '\n';
            continue;
        }
        cleaned += ch;
    }

    const seg = (name) => `(?:${name}|"${name}"|'${name}')`;
    const tableRe = new RegExp(
        `^\\s*\\[\\s*${seg('mcp_servers')}\\s*\\.\\s*${seg('tabularis')}(?:\\s*\\.|\\s*\\])`,
        'm',
    );
    const dottedRe = new RegExp(
        `^\\s*${seg('mcp_servers')}\\s*\\.\\s*${seg('tabularis')}(?:\\s*\\.|\\s*=)`,
        'm',
    );
    const inlineRe = new RegExp(
        `^\\s*${seg('mcp_servers')}\\s*=\\s*\\{[^\\n]*${seg('tabularis')}\\s*=`,
        'm',
    );
    return tableRe.test(cleaned) || dottedRe.test(cleaned) || inlineRe.test(cleaned);
}

/**
 * Inspects Claude Code (`~/.claude.json`, both user scope and local project
 * scopes) or Codex (`${CODEX_HOME:-~/.codex}/config.toml`) read-only for an
 * existing `tabularis` MCP server entry.
 *
 * @param {'claude-code' | 'codex'} clientId
 * @param {string} [homeDir]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{configPath: string, configExists: boolean, registered: boolean, userScope: boolean, projectPaths: string[], parseError: string | null}}
 */
export function detectExistingMcpRegistration(clientId, homeDir = homedir(), env = process.env) {
    if (!SUPPORTED_CLIENTS[clientId]) {
        throw new Error(`Unsupported client "${clientId}". Expected "claude-code" or "codex".`);
    }

    const configPath =
        clientId === 'codex'
            ? join(
                  env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(homeDir, '.codex'),
                  'config.toml',
              )
            : join(homeDir, '.claude.json');

    if (!existsSync(configPath)) {
        return {
            configPath,
            configExists: false,
            registered: false,
            userScope: false,
            projectPaths: [],
            parseError: null,
        };
    }

    const raw = readFileSync(configPath, 'utf8');
    if (clientId === 'claude-code') {
        try {
            const parsed = JSON.parse(raw);
            const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
            const userScope = isObj(parsed?.mcpServers?.tabularis);
            const projectPaths = isObj(parsed?.projects)
                ? Object.entries(parsed.projects)
                      .filter(([, cfg]) => isObj(cfg?.mcpServers?.tabularis))
                      .map(([projectPath]) => projectPath)
                : [];
            return {
                configPath,
                configExists: true,
                registered: userScope || projectPaths.length > 0,
                userScope,
                projectPaths,
                parseError: null,
            };
        } catch (error) {
            return {
                configPath,
                configExists: true,
                registered: false,
                userScope: false,
                projectPaths: [],
                parseError: error instanceof Error ? error.message : String(error),
            };
        }
    }

    const registered = hasCodexTabularisMcpEntry(raw);
    return {
        configPath,
        configExists: true,
        registered,
        userScope: registered,
        projectPaths: [],
        parseError: null,
    };
}

/**
 * Syncs the canonical skill and launcher into both `agent-plugins/claude-code`
 * and `agent-plugins/codex` as regular files (removing any legacy symlinks).
 *
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @returns {{skillSha256: string, launcherSha256: string, syncedClients: string[]}}
 */
export function syncAgentPlugins({platform = process.platform} = {}) {
    const syncedClients = [];
    for (const [clientId, client] of Object.entries(SUPPORTED_CLIENTS)) {
        const skillDir = join(client.pluginSourceDir, 'skills', 'tabularis-database');
        const launcherPath = join(client.pluginSourceDir, 'bin', 'tabularis-mcp-launcher.mjs');

        if (existsSync(skillDir) && lstatSync(skillDir).isSymbolicLink()) {
            rmSync(skillDir, {force: true});
        }
        if (existsSync(launcherPath) && lstatSync(launcherPath).isSymbolicLink()) {
            rmSync(launcherPath, {force: true});
        }

        mkdirSync(skillDir, {recursive: true});
        copyFileSync(CANONICAL_SKILL_PATH, join(skillDir, 'SKILL.md'));

        mkdirSync(dirname(launcherPath), {recursive: true});
        copyFileSync(CANONICAL_LAUNCHER_PATH, launcherPath);
        if (platform !== 'win32') {
            chmodSync(launcherPath, 0o755);
        }
        syncedClients.push(clientId);
    }

    return {
        skillSha256: sha256File(CANONICAL_SKILL_PATH),
        launcherSha256: sha256File(CANONICAL_LAUNCHER_PATH),
        syncedClients,
    };
}

/**
 * Runs a read-only preflight check for `clientId`: executable discovery,
 * canonical parity, and pre-existing user-managed `tabularis` MCP detection.
 *
 * @param {object} options
 * @param {'claude-code' | 'codex'} options.clientId
 * @param {string} [options.homeDir]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.Platform} [options.platform]
 */
export function runPreflightCheck({
    clientId,
    homeDir = homedir(),
    env = process.env,
    platform = process.platform,
}) {
    const client = SUPPORTED_CLIENTS[clientId];
    if (!client) {
        throw new Error(`Unsupported client "${clientId}". Expected "claude-code" or "codex".`);
    }

    const resolution = resolveTabularisExecutable({env, platform, homeDir});
    const existingMcpRegistration = detectExistingMcpRegistration(clientId, homeDir, env);
    const guidance = [];

    if (!resolution.executable) {
        guidance.push(formatMissingExecutableGuidance(resolution));
    }

    if (existingMcpRegistration.parseError) {
        guidance.push(
            `Could not parse ${existingMcpRegistration.configPath} (${existingMcpRegistration.parseError}). Review the file manually before enabling the plugin.`,
        );
    } else if (existingMcpRegistration.registered) {
        const removeHint =
            clientId === 'claude-code'
                ? 'claude mcp remove tabularis'
                : 'codex mcp remove tabularis';
        const scopes = [];
        if (existingMcpRegistration.userScope) scopes.push('user scope');
        if (existingMcpRegistration.projectPaths.length > 0) {
            scopes.push(`local project scope (${existingMcpRegistration.projectPaths.join(', ')})`);
        }
        const scopeSuffix = scopes.length > 0 ? ` [${scopes.join('; ')}]` : '';
        guidance.push(
            `An existing user-managed "tabularis" MCP server was found in ${existingMcpRegistration.configPath}${scopeSuffix}. To avoid duplicate "tabularis" servers in ${client.displayName}, remove the manual entry (\`${removeHint}\`) before enabling the plugin, or keep your existing MCP config and install only the skill.`,
        );
    }

    const packagedSkill = join(client.pluginSourceDir, 'skills', 'tabularis-database', 'SKILL.md');
    const packagedLauncher = join(client.pluginSourceDir, 'bin', 'tabularis-mcp-launcher.mjs');
    const parityOk =
        existsSync(packagedSkill) &&
        existsSync(packagedLauncher) &&
        sha256File(packagedSkill) === sha256File(CANONICAL_SKILL_PATH) &&
        sha256File(packagedLauncher) === sha256File(CANONICAL_LAUNCHER_PATH);

    if (!parityOk) {
        guidance.push(
            `Packaged files in ${client.pluginSourceDir} differ from the canonical sources. Run \`node scripts/agent-plugins/manage-agent-plugin.mjs sync\`.`,
        );
    }

    return {
        clientId,
        parityOk,
        executableFound: Boolean(resolution.executable),
        executable: resolution.executable,
        executableSource: resolution.source,
        existingMcpRegistration,
        hasDuplicateRisk: existingMcpRegistration.registered,
        guidance,
    };
}

function parseCliArgs(argv) {
    const [command, ...rest] = argv;
    const flags = {};
    for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i];
        if (!token.startsWith('--')) continue;
        const key = token.slice(2);
        const next = rest[i + 1];
        if (!next || next.startsWith('--')) {
            flags[key] = true;
        } else {
            flags[key] = next;
            i += 1;
        }
    }
    return {command, flags};
}

function main() {
    const {command, flags} = parseCliArgs(process.argv.slice(2));
    if (command === 'sync') {
        const result = syncAgentPlugins();
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }

    if (command === 'check') {
        const homeDir = flags.home ? resolve(flags.home) : homedir();
        const env = flags.executable
            ? {...process.env, TABULARIS_EXECUTABLE: flags.executable}
            : process.env;
        const result = runPreflightCheck({clientId: flags.client, homeDir, env});
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        process.exit(result.executableFound && result.parityOk ? 0 : 1);
    }

    process.stderr.write(
        'Usage: node scripts/agent-plugins/manage-agent-plugin.mjs <sync|check --client <claude-code|codex> [--home <dir>] [--executable <path>]>\n',
    );
    process.exit(2);
}

const isEntrypoint = Boolean(
    process.argv[1] &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
