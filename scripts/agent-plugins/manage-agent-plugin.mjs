#!/usr/bin/env node
/**
 * Preflight, local staging/installation, and safe removal utility for the
 * official Tabularis Claude Code and Codex host agent plugins.
 *
 * - Stages the public `skills/tabularis-database/SKILL.md` directly from the
 *   repository source without shipping contributor skills.
 * - Detects a missing local Tabularis executable and pre-existing user-managed
 *   `tabularis` MCP server entries so duplicate servers are avoided.
 * - Preserves all user-managed MCP configuration files on install and removal.
 */
import {createHash} from 'node:crypto';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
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

export const SUPPORTED_CLIENTS = {
    'claude-code': {
        id: 'claude-code',
        displayName: 'Claude Code',
        pluginSourceDir: join(REPO_ROOT, 'agent-plugins', 'claude-code'),
        manifestRelativePath: join('.claude-plugin', 'plugin.json'),
        marketplaceRelativePath: join('.claude-plugin', 'marketplace.json'),
        configRelativePath: '.claude.json',
        configFormat: 'json',
    },
    codex: {
        id: 'codex',
        displayName: 'Codex',
        pluginSourceDir: join(REPO_ROOT, 'agent-plugins', 'codex'),
        manifestRelativePath: join('.codex-plugin', 'plugin.json'),
        marketplaceRelativePath: join('.agents', 'plugins', 'marketplace.json'),
        configRelativePath: join('.codex', 'config.toml'),
        configFormat: 'toml',
    },
};

/**
 * Computes the hex SHA-256 digest of a file.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function sha256File(filePath) {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Detects whether a client's user-managed configuration already registers a
 * `tabularis` MCP server (for example via Tabularis's MCP Server -> Setup).
 *
 * @param {'claude-code' | 'codex'} clientId
 * @param {string} [homeDir]
 * @returns {{configPath: string, configExists: boolean, registered: boolean, parseError: string | null}}
 */
export function detectExistingMcpRegistration(clientId, homeDir = homedir()) {
    const client = SUPPORTED_CLIENTS[clientId];
    if (!client) {
        throw new Error(`Unsupported client "${clientId}". Expected "claude-code" or "codex".`);
    }

    const configPath = join(homeDir, client.configRelativePath);
    if (!existsSync(configPath)) {
        return {configPath, configExists: false, registered: false, parseError: null};
    }

    const raw = readFileSync(configPath, 'utf8');
    if (client.configFormat === 'json') {
        try {
            const parsed = JSON.parse(raw);
            const tabularisEntry = parsed?.mcpServers?.tabularis;
            const registered =
                Boolean(tabularisEntry) &&
                typeof tabularisEntry === 'object' &&
                !Array.isArray(tabularisEntry);
            return {configPath, configExists: true, registered, parseError: null};
        } catch (error) {
            return {
                configPath,
                configExists: true,
                registered: false,
                parseError: error instanceof Error ? error.message : String(error),
            };
        }
    }

    // Codex stores MCP servers in ~/.codex/config.toml under [mcp_servers.tabularis]
    // (or quoted [mcp_servers."tabularis"] / [mcp_servers.'tabularis']).
    const hasCodexTable = /^\s*\[mcp_servers\.(?:tabularis|"tabularis"|'tabularis')\]\s*(?:#.*)?$/m.test(
        raw,
    );
    return {configPath, configExists: true, registered: hasCodexTable, parseError: null};
}

/**
 * Runs a non-destructive preflight check for the requested client.
 *
 * @param {object} options
 * @param {'claude-code' | 'codex'} options.clientId
 * @param {string} [options.homeDir]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.Platform} [options.platform]
 * @returns {{
 *   clientId: string,
 *   executableFound: boolean,
 *   executable: string | null,
 *   executableSource: string | null,
 *   existingMcpRegistration: ReturnType<typeof detectExistingMcpRegistration>,
 *   hasDuplicateRisk: boolean,
 *   guidance: string[],
 * }}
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
    const existingMcpRegistration = detectExistingMcpRegistration(clientId, homeDir);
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
        guidance.push(
            `An existing user-managed "tabularis" MCP server was found in ${existingMcpRegistration.configPath}. To avoid duplicate "tabularis" servers in ${client.displayName}, either remove the manual entry (\`${removeHint}\`) before enabling the plugin or keep your existing MCP config and install only the skill.`,
        );
    }

    return {
        clientId,
        executableFound: Boolean(resolution.executable),
        executable: resolution.executable,
        executableSource: resolution.source,
        existingMcpRegistration,
        hasDuplicateRisk: existingMcpRegistration.registered,
        guidance,
    };
}

function copyDereferenced(sourcePath, destinationPath) {
    const stats = statSync(sourcePath);
    if (stats.isDirectory()) {
        mkdirSync(destinationPath, {recursive: true});
        for (const entry of readdirSync(sourcePath)) {
            copyDereferenced(join(sourcePath, entry), join(destinationPath, entry));
        }
        return;
    }
    copyFileSync(sourcePath, destinationPath);
}

/**
 * Stages a self-contained plugin package into `targetDir` by dereferencing the
 * canonical skill and launcher symlinks. Verifies that only `tabularis-database`
 * is packaged and that its bytes match `skills/tabularis-database/SKILL.md`.
 *
 * @param {object} options
 * @param {'claude-code' | 'codex'} options.clientId
 * @param {string} options.targetDir
 * @param {string} [options.homeDir]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.Platform} [options.platform]
 * @param {boolean} [options.allowMissingExecutable]
 * @param {boolean} [options.force]
 * @returns {{
 *   targetDir: string,
 *   skillSha256: string,
 *   bundledSkills: string[],
 *   preflight: ReturnType<typeof runPreflightCheck>,
 * }}
 */
export function stagePluginPackage({
    clientId,
    targetDir,
    homeDir = homedir(),
    env = process.env,
    platform = process.platform,
    allowMissingExecutable = false,
    force = false,
}) {
    const client = SUPPORTED_CLIENTS[clientId];
    if (!client) {
        throw new Error(`Unsupported client "${clientId}". Expected "claude-code" or "codex".`);
    }

    const preflight = runPreflightCheck({clientId, homeDir, env, platform});
    if (!preflight.executableFound && !allowMissingExecutable) {
        throw new Error(preflight.guidance[0] || 'Local Tabularis executable was not found.');
    }

    const resolvedTarget = resolve(targetDir);
    if (existsSync(resolvedTarget)) {
        if (!force) {
            throw new Error(
                `Target directory "${resolvedTarget}" already exists. Pass --force to replace it.`,
            );
        }
        rmSync(resolvedTarget, {recursive: true, force: true});
    }

    copyDereferenced(client.pluginSourceDir, resolvedTarget);

    const launcherTarget = join(resolvedTarget, 'bin', 'tabularis-mcp-launcher.mjs');
    if (existsSync(launcherTarget) && platform !== 'win32') {
        chmodSync(launcherTarget, 0o755);
    }

    // Verify bundled skills match ONLY the single public database skill.
    const stagedSkillsDir = join(resolvedTarget, 'skills');
    const bundledSkills = readdirSync(stagedSkillsDir).filter((entry) =>
        statSync(join(stagedSkillsDir, entry)).isDirectory(),
    );
    if (bundledSkills.length !== 1 || bundledSkills[0] !== 'tabularis-database') {
        rmSync(resolvedTarget, {recursive: true, force: true});
        throw new Error(
            `Unexpected bundled skills: [${bundledSkills.join(', ')}]. Only "tabularis-database" may be packaged.`,
        );
    }

    const canonicalSha = sha256File(CANONICAL_SKILL_PATH);
    const stagedSkillPath = join(stagedSkillsDir, 'tabularis-database', 'SKILL.md');
    const stagedSha = sha256File(stagedSkillPath);
    if (canonicalSha !== stagedSha) {
        rmSync(resolvedTarget, {recursive: true, force: true});
        throw new Error('Staged SKILL.md digest does not match skills/tabularis-database/SKILL.md.');
    }

    return {
        targetDir: resolvedTarget,
        skillSha256: stagedSha,
        bundledSkills,
        preflight,
    };
}

/**
 * Safely removes a previously staged Tabularis agent plugin directory while
 * leaving all user-managed MCP configuration files untouched.
 *
 * @param {object} options
 * @param {'claude-code' | 'codex'} options.clientId
 * @param {string} options.targetDir
 * @param {string} [options.homeDir]
 * @returns {{removed: boolean, targetDir: string, preservedUserConfig: boolean}}
 */
export function uninstallPluginPackage({clientId, targetDir, homeDir = homedir()}) {
    const client = SUPPORTED_CLIENTS[clientId];
    if (!client) {
        throw new Error(`Unsupported client "${clientId}". Expected "claude-code" or "codex".`);
    }

    const resolvedTarget = resolve(targetDir);
    const existingMcp = detectExistingMcpRegistration(clientId, homeDir);
    if (!existsSync(resolvedTarget)) {
        return {
            removed: false,
            targetDir: resolvedTarget,
            preservedUserConfig: existingMcp.configExists,
        };
    }

    const manifestPath = join(resolvedTarget, client.manifestRelativePath);
    if (!existsSync(manifestPath)) {
        throw new Error(
            `Refusing to remove "${resolvedTarget}": missing expected manifest ${client.manifestRelativePath}.`,
        );
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest?.name !== 'tabularis') {
        throw new Error(
            `Refusing to remove "${resolvedTarget}": manifest name "${manifest?.name}" is not "tabularis".`,
        );
    }

    rmSync(resolvedTarget, {recursive: true, force: true});
    return {
        removed: true,
        targetDir: resolvedTarget,
        preservedUserConfig: existingMcp.configExists,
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
    const clientId = flags.client;
    const homeDir = flags.home ? resolve(flags.home) : homedir();
    const env = flags.executable
        ? {...process.env, TABULARIS_EXECUTABLE: flags.executable}
        : process.env;

    if (command === 'check') {
        const result = runPreflightCheck({clientId, homeDir, env});
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        process.exit(result.executableFound ? 0 : 1);
    }

    if (command === 'install') {
        if (!flags.target) {
            process.stderr.write('Missing required --target <dir> argument.\n');
            process.exit(2);
        }
        const result = stagePluginPackage({
            clientId,
            targetDir: flags.target,
            homeDir,
            env,
            allowMissingExecutable: Boolean(flags['allow-missing-executable']),
            force: Boolean(flags.force),
        });
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }

    if (command === 'uninstall') {
        if (!flags.target) {
            process.stderr.write('Missing required --target <dir> argument.\n');
            process.exit(2);
        }
        const result = uninstallPluginPackage({
            clientId,
            targetDir: flags.target,
            homeDir,
        });
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }

    process.stderr.write(
        'Usage: node scripts/agent-plugins/manage-agent-plugin.mjs <check|install|uninstall> --client <claude-code|codex> [--target <dir>] [--home <dir>] [--executable <path>] [--allow-missing-executable] [--force]\n',
    );
    process.exit(2);
}

const isEntrypoint =
    process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
    main();
}
