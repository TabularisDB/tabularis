#!/usr/bin/env node
/**
 * Preflight, local staging/installation, Codex package sync, and safe removal
 * utility for the official Tabularis Claude Code and Codex host agent plugins.
 *
 * - Stages the public `skills/tabularis-database/SKILL.md` and canonical MCP
 *   launcher directly from the repository sources (works even when Git
 *   checkouts disable symlinks via `core.symlinks=false`).
 * - Detects a missing local Tabularis executable and pre-existing user-managed
 *   `tabularis` MCP server entries (including Claude Code local project scope
 *   and flexible Codex TOML table spellings) so duplicate servers are avoided.
 * - Verifies replacements in a temporary sibling directory before replacing an
 *   existing installation, and preserves all user-managed MCP configuration
 *   files on install and removal.
 */
import {createHash} from 'node:crypto';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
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
 * Strips a trailing TOML comment (`# ...`) outside quoted strings.
 *
 * @param {string} line
 * @returns {{text: string, error: string | null}}
 */
function stripTomlComment(line) {
    let inDouble = false;
    let inSingle = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (inDouble) {
            if (ch === '\\') {
                i += 1;
            } else if (ch === '"') {
                inDouble = false;
            }
            continue;
        }
        if (inSingle) {
            if (ch === "'") {
                inSingle = false;
            }
            continue;
        }
        if (ch === '"') {
            inDouble = true;
        } else if (ch === "'") {
            inSingle = true;
        } else if (ch === '#') {
            return {text: line.slice(0, i), error: null};
        }
    }
    if (inDouble || inSingle) {
        return {text: line, error: 'Unterminated string literal'};
    }
    return {text: line, error: null};
}

/**
 * Parses a TOML dotted key sequence (bare keys, basic double-quoted keys, or
 * literal single-quoted keys) separated by `.` with optional whitespace.
 *
 * @param {string} input
 * @returns {{segments: string[] | null, error: string | null}}
 */
function parseTomlKeyPath(input) {
    const segments = [];
    let i = 0;
    const len = input.length;

    const skipWs = () => {
        while (i < len && (input[i] === ' ' || input[i] === '\t')) i += 1;
    };

    skipWs();
    if (i >= len) {
        return {segments: null, error: 'Empty TOML key'};
    }

    while (i < len) {
        skipWs();
        const ch = input[i];
        if (ch === '"') {
            i += 1;
            let value = '';
            let closed = false;
            while (i < len) {
                const c = input[i];
                if (c === '\\') {
                    if (i + 1 >= len) {
                        return {segments: null, error: 'Incomplete escape in quoted key'};
                    }
                    value += input[i + 1];
                    i += 2;
                    continue;
                }
                if (c === '"') {
                    closed = true;
                    i += 1;
                    break;
                }
                value += c;
                i += 1;
            }
            if (!closed) {
                return {segments: null, error: 'Unterminated double-quoted key'};
            }
            segments.push(value);
        } else if (ch === "'") {
            i += 1;
            let value = '';
            let closed = false;
            while (i < len) {
                if (input[i] === "'") {
                    closed = true;
                    i += 1;
                    break;
                }
                value += input[i];
                i += 1;
            }
            if (!closed) {
                return {segments: null, error: 'Unterminated single-quoted key'};
            }
            segments.push(value);
        } else {
            const start = i;
            while (i < len && /[A-Za-z0-9_-]/.test(input[i])) i += 1;
            if (i === start) {
                return {segments: null, error: `Invalid key character "${input[i]}"`};
            }
            segments.push(input.slice(start, i));
        }

        skipWs();
        if (i >= len) break;
        if (input[i] !== '.') {
            return {segments: null, error: `Unexpected token "${input[i]}" in key`};
        }
        i += 1;
        skipWs();
        if (i >= len) {
            return {segments: null, error: 'Trailing dot in TOML key'};
        }
    }

    return {segments, error: null};
}

/**
 * Inspects a Codex `config.toml` document for an `mcp_servers.tabularis` table
 * or dotted-key / inline-table definition, reporting malformed TOML via
 * `parseError` instead of silently treating it as unregistered.
 *
 * @param {string} raw
 * @returns {{registered: boolean, parseError: string | null}}
 */
export function parseCodexMcpServersToml(raw) {
    const lines = raw.split(/\r?\n/);
    let currentTable = [];
    let registered = false;
    let inMultilineDouble = false;
    let inMultilineSingle = false;

    for (let index = 0; index < lines.length; index += 1) {
        const lineNumber = index + 1;
        const rawLine = lines[index];

        // Skip lines inside multi-line string literals ("""...""" or '''...''').
        if (inMultilineDouble) {
            if (rawLine.includes('"""')) inMultilineDouble = false;
            continue;
        }
        if (inMultilineSingle) {
            if (rawLine.includes("'''")) inMultilineSingle = false;
            continue;
        }
        if (rawLine.includes('"""') && rawLine.indexOf('"""') === rawLine.lastIndexOf('"""')) {
            inMultilineDouble = true;
            continue;
        }
        if (rawLine.includes("'''") && rawLine.indexOf("'''") === rawLine.lastIndexOf("'''")) {
            inMultilineSingle = true;
            continue;
        }

        const {text, error: commentError} = stripTomlComment(rawLine);
        if (commentError) {
            return {registered: false, parseError: `Line ${lineNumber}: ${commentError}`};
        }
        const trimmed = text.trim();
        if (!trimmed) continue;

        if (trimmed.startsWith('[')) {
            const isArrayTable = trimmed.startsWith('[[');
            const closeToken = isArrayTable ? ']]' : ']';
            if (!trimmed.endsWith(closeToken)) {
                return {
                    registered: false,
                    parseError: `Line ${lineNumber}: Unclosed TOML table header`,
                };
            }
            const inner = trimmed.slice(isArrayTable ? 2 : 1, trimmed.length - closeToken.length);
            const {segments, error} = parseTomlKeyPath(inner);
            if (error || !segments) {
                return {
                    registered: false,
                    parseError: `Line ${lineNumber}: Invalid TOML table header (${error})`,
                };
            }
            currentTable = segments;
            if (
                segments.length >= 2 &&
                segments[0] === 'mcp_servers' &&
                segments[1] === 'tabularis'
            ) {
                registered = true;
            }
            continue;
        }

        const eqIndex = trimmed.indexOf('=');
        if (eqIndex !== -1) {
            const keyPart = trimmed.slice(0, eqIndex);
            const valuePart = trimmed.slice(eqIndex + 1).trim();
            const {segments, error} = parseTomlKeyPath(keyPart);
            if (error || !segments) {
                return {
                    registered: false,
                    parseError: `Line ${lineNumber}: Invalid TOML key (${error})`,
                };
            }
            if (!valuePart) {
                return {
                    registered: false,
                    parseError: `Line ${lineNumber}: Missing value after "="`,
                };
            }
            const fullPath = [...currentTable, ...segments];
            if (
                fullPath.length >= 2 &&
                fullPath[0] === 'mcp_servers' &&
                fullPath[1] === 'tabularis'
            ) {
                registered = true;
            } else if (
                fullPath.length === 1 &&
                fullPath[0] === 'mcp_servers' &&
                valuePart.startsWith('{')
            ) {
                if (/(?:^|[{,\s])(?:"tabularis"|'tabularis'|tabularis)\s*=/.test(valuePart)) {
                    registered = true;
                }
            }
        }
    }

    if (inMultilineDouble || inMultilineSingle) {
        return {registered: false, parseError: 'Unterminated multi-line string literal'};
    }

    return {registered, parseError: null};
}

/**
 * Detects whether a client's user-managed configuration already registers a
 * `tabularis` MCP server (for example via Tabularis's MCP Server -> Setup or
 * `claude mcp add` / `codex mcp add`).
 *
 * For Claude Code, checks both root `mcpServers.tabularis` (user scope) and
 * `projects[projectPath].mcpServers.tabularis` (local scope).
 *
 * @param {'claude-code' | 'codex'} clientId
 * @param {string} [homeDir]
 * @returns {{
 *   configPath: string,
 *   configExists: boolean,
 *   registered: boolean,
 *   userScope: boolean,
 *   projectPaths: string[],
 *   parseError: string | null,
 * }}
 */
export function detectExistingMcpRegistration(clientId, homeDir = homedir()) {
    const client = SUPPORTED_CLIENTS[clientId];
    if (!client) {
        throw new Error(`Unsupported client "${clientId}". Expected "claude-code" or "codex".`);
    }

    const configPath = join(homeDir, client.configRelativePath);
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
    if (client.configFormat === 'json') {
        try {
            const parsed = JSON.parse(raw);
            const isServerObject = (value) =>
                Boolean(value) && typeof value === 'object' && !Array.isArray(value);

            const userScope = isServerObject(parsed?.mcpServers?.tabularis);
            const projectPaths = [];
            if (isServerObject(parsed?.projects)) {
                for (const [projectPath, projectConfig] of Object.entries(parsed.projects)) {
                    if (isServerObject(projectConfig?.mcpServers?.tabularis)) {
                        projectPaths.push(projectPath);
                    }
                }
            }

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

    const tomlResult = parseCodexMcpServersToml(raw);
    return {
        configPath,
        configExists: true,
        registered: tomlResult.registered,
        userScope: tomlResult.registered,
        projectPaths: [],
        parseError: tomlResult.parseError,
    };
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
        const scopeDetails = [];
        if (existingMcpRegistration.userScope) {
            scopeDetails.push('user scope');
        }
        if (existingMcpRegistration.projectPaths.length > 0) {
            scopeDetails.push(
                `local project scope (${existingMcpRegistration.projectPaths.join(', ')})`,
            );
        }
        const scopeSuffix = scopeDetails.length > 0 ? ` [${scopeDetails.join('; ')}]` : '';
        guidance.push(
            `An existing user-managed "tabularis" MCP server was found in ${existingMcpRegistration.configPath}${scopeSuffix}. To avoid duplicate "tabularis" servers in ${client.displayName}, either remove the manual entry (\`${removeHint}\`) before enabling the plugin or keep your existing MCP config and install only the skill.`,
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

/**
 * Returns true if two paths are equal or one is an ancestor of the other.
 *
 * @param {string} pathA
 * @param {string} pathB
 * @returns {boolean}
 */
function pathsOverlap(pathA, pathB) {
    const a = resolve(pathA);
    const b = resolve(pathB);
    if (a === b) return true;
    const relAB = relative(a, b);
    if (relAB && !relAB.startsWith('..') && !isAbsolute(relAB)) return true;
    const relBA = relative(b, a);
    if (relBA && !relBA.startsWith('..') && !isAbsolute(relBA)) return true;
    return false;
}

/**
 * Validates that a target directory is safe to write/replace: it must not
 * overlap the repository root, plugin source directories, or canonical files.
 *
 * @param {string} resolvedTarget
 * @param {typeof SUPPORTED_CLIENTS['claude-code']} client
 */
function assertSafeTargetPath(resolvedTarget, client) {
    const protectedPaths = [
        REPO_ROOT,
        client.pluginSourceDir,
        CANONICAL_SKILL_PATH,
        CANONICAL_LAUNCHER_PATH,
    ];
    for (const protectedPath of protectedPaths) {
        if (pathsOverlap(resolvedTarget, protectedPath)) {
            throw new Error(
                `Refusing to use target "${resolvedTarget}": overlaps protected repository path "${protectedPath}". Choose a target directory outside the repository.`,
            );
        }
    }
}

/**
 * Verifies that an existing directory is a staged Tabularis plugin for `client`.
 *
 * @param {string} targetDir
 * @param {typeof SUPPORTED_CLIENTS['claude-code']} client
 * @param {string} action
 */
function assertExistingTabularisPluginDir(targetDir, client, action) {
    const manifestPath = join(targetDir, client.manifestRelativePath);
    if (!existsSync(manifestPath)) {
        throw new Error(
            `Refusing to ${action} "${targetDir}": missing expected manifest ${client.manifestRelativePath}.`,
        );
    }

    let manifest;
    try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
        throw new Error(
            `Refusing to ${action} "${targetDir}": could not parse ${client.manifestRelativePath} (${error instanceof Error ? error.message : String(error)}).`,
        );
    }

    if (manifest?.name !== 'tabularis') {
        throw new Error(
            `Refusing to ${action} "${targetDir}": manifest name "${manifest?.name}" is not "tabularis".`,
        );
    }
}

/**
 * Populates a staging directory with the client's manifest, `.mcp.json`, and
 * the canonical `skills/tabularis-database/SKILL.md` + `tabularis-mcp-launcher.mjs`
 * files directly (working even when Git checkout symlinks are disabled).
 *
 * @param {typeof SUPPORTED_CLIENTS['claude-code']} client
 * @param {string} stageDir
 * @param {NodeJS.Platform} platform
 * @param {string} [canonicalSkillPath]
 * @param {string} [canonicalLauncherPath]
 */
function populatePluginDirectory(
    client,
    stageDir,
    platform,
    canonicalSkillPath = CANONICAL_SKILL_PATH,
    canonicalLauncherPath = CANONICAL_LAUNCHER_PATH,
) {
    const manifestSrc = join(client.pluginSourceDir, client.manifestRelativePath);
    const manifestDest = join(stageDir, client.manifestRelativePath);
    mkdirSync(dirname(manifestDest), {recursive: true});
    copyFileSync(manifestSrc, manifestDest);

    const mcpSrc = join(client.pluginSourceDir, '.mcp.json');
    const mcpDest = join(stageDir, '.mcp.json');
    copyFileSync(mcpSrc, mcpDest);

    const skillDest = join(stageDir, 'skills', 'tabularis-database', 'SKILL.md');
    mkdirSync(dirname(skillDest), {recursive: true});
    copyFileSync(canonicalSkillPath, skillDest);

    const launcherDest = join(stageDir, 'bin', 'tabularis-mcp-launcher.mjs');
    mkdirSync(dirname(launcherDest), {recursive: true});
    copyFileSync(canonicalLauncherPath, launcherDest);
    if (platform !== 'win32') {
        chmodSync(launcherDest, 0o755);
    }
}

/**
 * Syncs the regular generated skill and launcher files inside
 * `agent-plugins/codex/` from the canonical repository sources so native Codex
 * installs (which skip symlinks) receive real runnable files.
 *
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @returns {{skillSha256: string, launcherSha256: string}}
 */
export function syncCodexPackage({platform = process.platform} = {}) {
    const codexDir = SUPPORTED_CLIENTS.codex.pluginSourceDir;
    const skillDir = join(codexDir, 'skills', 'tabularis-database');
    const launcherPath = join(codexDir, 'bin', 'tabularis-mcp-launcher.mjs');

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

    return {
        skillSha256: sha256File(join(skillDir, 'SKILL.md')),
        launcherSha256: sha256File(launcherPath),
    };
}

/**
 * Stages a self-contained plugin package into `targetDir` directly from the
 * canonical skill and launcher files (working even when Git symlinks are
 * disabled). Builds and verifies the package in a temporary sibling directory
 * before replacing an existing installation so failures leave any previous
 * installation intact.
 *
 * @param {object} options
 * @param {'claude-code' | 'codex'} options.clientId
 * @param {string} options.targetDir
 * @param {string} [options.homeDir]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.Platform} [options.platform]
 * @param {boolean} [options.allowMissingExecutable]
 * @param {boolean} [options.force]
 * @param {string} [options.canonicalSkillPath]
 * @param {string} [options.canonicalLauncherPath]
 * @returns {{
 *   targetDir: string,
 *   skillSha256: string,
 *   launcherSha256: string,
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
    canonicalSkillPath = CANONICAL_SKILL_PATH,
    canonicalLauncherPath = CANONICAL_LAUNCHER_PATH,
}) {
    const client = SUPPORTED_CLIENTS[clientId];
    if (!client) {
        throw new Error(`Unsupported client "${clientId}". Expected "claude-code" or "codex".`);
    }

    const resolvedTarget = resolve(targetDir);
    assertSafeTargetPath(resolvedTarget, client);

    const preflight = runPreflightCheck({clientId, homeDir, env, platform});
    if (!preflight.executableFound && !allowMissingExecutable) {
        throw new Error(preflight.guidance[0] || 'Local Tabularis executable was not found.');
    }

    const targetAlreadyExists = existsSync(resolvedTarget);
    if (targetAlreadyExists) {
        if (!force) {
            throw new Error(
                `Target directory "${resolvedTarget}" already exists. Pass --force to replace it.`,
            );
        }
        assertExistingTabularisPluginDir(resolvedTarget, client, 'replace');
    }

    const parentDir = dirname(resolvedTarget);
    mkdirSync(parentDir, {recursive: true});
    const tempStageDir = mkdtempSync(join(parentDir, '.tabularis-plugin-stage-'));
    let backupDir = null;

    try {
        populatePluginDirectory(
            client,
            tempStageDir,
            platform,
            canonicalSkillPath,
            canonicalLauncherPath,
        );

        // Verify bundled skills match ONLY the single public database skill.
        const stagedSkillsDir = join(tempStageDir, 'skills');
        const bundledSkills = readdirSync(stagedSkillsDir).filter((entry) =>
            statSync(join(stagedSkillsDir, entry)).isDirectory(),
        );
        if (bundledSkills.length !== 1 || bundledSkills[0] !== 'tabularis-database') {
            throw new Error(
                `Unexpected bundled skills: [${bundledSkills.join(', ')}]. Only "tabularis-database" may be packaged.`,
            );
        }

        const canonicalSkillSha = sha256File(canonicalSkillPath);
        const stagedSkillSha = sha256File(join(stagedSkillsDir, 'tabularis-database', 'SKILL.md'));
        if (canonicalSkillSha !== stagedSkillSha) {
            throw new Error(
                'Staged SKILL.md digest does not match skills/tabularis-database/SKILL.md.',
            );
        }

        const canonicalLauncherSha = sha256File(canonicalLauncherPath);
        const stagedLauncherSha = sha256File(
            join(tempStageDir, 'bin', 'tabularis-mcp-launcher.mjs'),
        );
        if (canonicalLauncherSha !== stagedLauncherSha) {
            throw new Error(
                'Staged launcher digest does not match scripts/agent-plugins/tabularis-mcp-launcher.mjs.',
            );
        }

        if (targetAlreadyExists) {
            backupDir = `${resolvedTarget}.backup-${process.pid}-${Date.now()}`;
            renameSync(resolvedTarget, backupDir);
        }

        renameSync(tempStageDir, resolvedTarget);

        if (backupDir) {
            rmSync(backupDir, {recursive: true, force: true});
            backupDir = null;
        }

        return {
            targetDir: resolvedTarget,
            skillSha256: stagedSkillSha,
            launcherSha256: stagedLauncherSha,
            bundledSkills,
            preflight,
        };
    } catch (error) {
        if (backupDir && existsSync(backupDir) && !existsSync(resolvedTarget)) {
            renameSync(backupDir, resolvedTarget);
        }
        if (existsSync(tempStageDir)) {
            rmSync(tempStageDir, {recursive: true, force: true});
        }
        throw error;
    }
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
    assertSafeTargetPath(resolvedTarget, client);

    const existingMcp = detectExistingMcpRegistration(clientId, homeDir);
    if (!existsSync(resolvedTarget)) {
        return {
            removed: false,
            targetDir: resolvedTarget,
            preservedUserConfig: existingMcp.configExists,
        };
    }

    assertExistingTabularisPluginDir(resolvedTarget, client, 'remove');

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

    if (command === 'sync') {
        const result = syncCodexPackage();
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
    }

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
        'Usage: node scripts/agent-plugins/manage-agent-plugin.mjs <check|install|uninstall|sync> --client <claude-code|codex> [--target <dir>] [--home <dir>] [--executable <path>] [--allow-missing-executable] [--force]\n',
    );
    process.exit(2);
}

const isEntrypoint =
    process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
    main();
}
