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
    realpathSync,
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
 * Character-stream TOML parser for Codex `config.toml` that inspects
 * `mcp_servers.tabularis` across table headers, dotted keys, and inline tables
 * while properly handling comments, multi-line strings, and multi-line arrays.
 * Reports malformed TOML via `parseError` instead of silently returning
 * `registered: false`.
 *
 * @param {string} raw
 * @returns {{registered: boolean, parseError: string | null}}
 */
export function parseCodexMcpServersToml(raw) {
    const len = raw.length;
    let i = 0;
    let line = 1;
    let currentTable = [];
    let registered = false;

    const fail = (message) => ({registered: false, parseError: `Line ${line}: ${message}`});

    const advance = () => {
        if (raw[i] === '\n') line += 1;
        i += 1;
    };

    const skipInlineWs = () => {
        while (i < len && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
    };

    const skipComment = () => {
        if (raw[i] === '#') {
            while (i < len && raw[i] !== '\n') i += 1;
        }
    };

    const skipWsAndComments = () => {
        while (i < len) {
            const ch = raw[i];
            if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
                advance();
            } else if (ch === '#') {
                skipComment();
            } else {
                break;
            }
        }
    };

    const readBasicString = (multiline) => {
        const delim = multiline ? '"""' : '"';
        i += delim.length;
        let value = '';
        while (i < len) {
            if (multiline && raw.startsWith('"""', i)) {
                i += 3;
                // Up to two extra quotes immediately before closing """ are part of content.
                while (raw[i] === '"' && value.length < len) {
                    value += '"';
                    i += 1;
                }
                return {value, error: null};
            }
            const ch = raw[i];
            if (!multiline && ch === '"') {
                i += 1;
                return {value, error: null};
            }
            if (!multiline && (ch === '\n' || ch === '\r')) {
                return {value: null, error: 'Unterminated basic string'};
            }
            if (ch === '\\') {
                i += 1;
                if (i >= len) return {value: null, error: 'Incomplete escape sequence'};
                if (
                    multiline &&
                    (raw[i] === '\n' || raw[i] === '\r' || raw[i] === ' ' || raw[i] === '\t')
                ) {
                    while (
                        i < len &&
                        (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\r' || raw[i] === '\n')
                    ) {
                        advance();
                    }
                    continue;
                }
                value += raw[i];
                advance();
                continue;
            }
            value += ch;
            advance();
        }
        return {
            value: null,
            error: multiline ? 'Unterminated multi-line basic string' : 'Unterminated basic string',
        };
    };

    const readLiteralString = (multiline) => {
        const delim = multiline ? "'''" : "'";
        i += delim.length;
        let value = '';
        while (i < len) {
            if (multiline && raw.startsWith("'''", i)) {
                i += 3;
                while (raw[i] === "'") {
                    value += "'";
                    i += 1;
                }
                return {value, error: null};
            }
            const ch = raw[i];
            if (!multiline && ch === "'") {
                i += 1;
                return {value, error: null};
            }
            if (!multiline && (ch === '\n' || ch === '\r')) {
                return {value: null, error: 'Unterminated literal string'};
            }
            value += ch;
            advance();
        }
        return {
            value: null,
            error: multiline
                ? 'Unterminated multi-line literal string'
                : 'Unterminated literal string',
        };
    };

    const readKeyPath = () => {
        const segments = [];
        while (i < len) {
            skipInlineWs();
            if (i >= len) return {segments: null, error: 'Unexpected end of input in key'};
            const ch = raw[i];
            if (ch === '"') {
                const res = readBasicString(false);
                if (res.error) return {segments: null, error: res.error};
                segments.push(res.value);
            } else if (ch === "'") {
                const res = readLiteralString(false);
                if (res.error) return {segments: null, error: res.error};
                segments.push(res.value);
            } else {
                const start = i;
                while (i < len && /[A-Za-z0-9_-]/.test(raw[i])) i += 1;
                if (i === start) {
                    return {segments: null, error: `Invalid TOML key character "${raw[i]}"`};
                }
                segments.push(raw.slice(start, i));
            }
            skipInlineWs();
            if (raw[i] === '.') {
                i += 1;
                continue;
            }
            break;
        }
        if (segments.length === 0) return {segments: null, error: 'Empty TOML key'};
        return {segments, error: null};
    };

    const markIfTabularis = (fullPath) => {
        if (fullPath.length >= 2 && fullPath[0] === 'mcp_servers' && fullPath[1] === 'tabularis') {
            registered = true;
        }
    };

    const readValue = (parentPath) => {
        skipInlineWs();
        if (i >= len || raw[i] === '\n' || raw[i] === '\r' || raw[i] === '#') {
            return 'Missing value after "="';
        }
        if (raw.startsWith('"""', i)) {
            return readBasicString(true).error;
        }
        if (raw[i] === '"') {
            return readBasicString(false).error;
        }
        if (raw.startsWith("'''", i)) {
            return readLiteralString(true).error;
        }
        if (raw[i] === "'") {
            return readLiteralString(false).error;
        }
        if (raw[i] === '[') {
            i += 1;
            while (i < len) {
                skipWsAndComments();
                if (i >= len) return 'Unterminated TOML array';
                if (raw[i] === ']') {
                    i += 1;
                    return null;
                }
                const err = readValue(null);
                if (err) return err;
                skipWsAndComments();
                if (raw[i] === ',') {
                    i += 1;
                    continue;
                }
                if (raw[i] === ']') {
                    i += 1;
                    return null;
                }
                return `Expected "," or "]" in TOML array, found "${raw[i] || 'EOF'}"`;
            }
            return 'Unterminated TOML array';
        }
        if (raw[i] === '{') {
            i += 1;
            while (i < len) {
                skipInlineWs();
                if (i >= len || raw[i] === '\n' || raw[i] === '\r') {
                    return 'Unterminated TOML inline table';
                }
                if (raw[i] === '}') {
                    i += 1;
                    return null;
                }
                const keyRes = readKeyPath();
                if (keyRes.error || !keyRes.segments) return keyRes.error || 'Invalid inline key';
                skipInlineWs();
                if (raw[i] !== '=') return 'Expected "=" in TOML inline table';
                i += 1;
                const entryPath = parentPath ? [...parentPath, ...keyRes.segments] : null;
                if (entryPath) markIfTabularis(entryPath);
                const valErr = readValue(entryPath);
                if (valErr) return valErr;
                skipInlineWs();
                if (raw[i] === ',') {
                    i += 1;
                    continue;
                }
                if (raw[i] === '}') {
                    i += 1;
                    return null;
                }
                return `Expected "," or "}" in TOML inline table, found "${raw[i] || 'EOF'}"`;
            }
            return 'Unterminated TOML inline table';
        }

        // Bare value (boolean, number, date/time).
        const start = i;
        while (
            i < len &&
            raw[i] !== '\n' &&
            raw[i] !== '\r' &&
            raw[i] !== '#' &&
            raw[i] !== ',' &&
            raw[i] !== ']' &&
            raw[i] !== '}'
        ) {
            i += 1;
        }
        if (raw.slice(start, i).trim().length === 0) {
            return 'Missing TOML value';
        }
        return null;
    };

    while (i < len) {
        skipWsAndComments();
        if (i >= len) break;

        if (raw[i] === '[') {
            const isArrayTable = raw.startsWith('[[', i);
            i += isArrayTable ? 2 : 1;
            const keyRes = readKeyPath();
            if (keyRes.error || !keyRes.segments) {
                return fail(`Invalid TOML table header (${keyRes.error})`);
            }
            skipInlineWs();
            const closeToken = isArrayTable ? ']]' : ']';
            if (!raw.startsWith(closeToken, i)) {
                return fail('Unclosed TOML table header');
            }
            i += closeToken.length;
            skipInlineWs();
            skipComment();
            if (i < len && raw[i] !== '\n' && raw[i] !== '\r') {
                return fail(`Unexpected token "${raw[i]}" after TOML table header`);
            }
            currentTable = keyRes.segments;
            markIfTabularis(currentTable);
            continue;
        }

        const keyRes = readKeyPath();
        if (keyRes.error || !keyRes.segments) {
            return fail(`Invalid TOML key (${keyRes.error})`);
        }
        skipInlineWs();
        if (raw[i] !== '=') {
            return fail('Expected "=" after TOML key');
        }
        i += 1;

        const fullPath = [...currentTable, ...keyRes.segments];
        markIfTabularis(fullPath);

        const valueErr = readValue(fullPath);
        if (valueErr) return fail(valueErr);

        skipInlineWs();
        skipComment();
        if (i < len && raw[i] !== '\n' && raw[i] !== '\r') {
            return fail(`Unexpected trailing token "${raw[i]}"`);
        }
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
 * Canonicalizes a filesystem path by resolving symlinks through its nearest
 * existing ancestor so overlap checks catch symlinked parent aliases even when
 * the target path itself does not exist yet.
 *
 * @param {string} inputPath
 * @returns {string}
 */
function canonicalizePath(inputPath) {
    let current = resolve(inputPath);
    const missingSegments = [];

    while (!existsSync(current)) {
        const parent = dirname(current);
        if (parent === current) {
            return resolve(inputPath);
        }
        missingSegments.unshift(relative(parent, current));
        current = parent;
    }

    const canonicalBase = realpathSync(current);
    return missingSegments.length > 0 ? join(canonicalBase, ...missingSegments) : canonicalBase;
}

/**
 * Returns true if two canonicalized paths are equal or one is an ancestor of
 * the other.
 *
 * @param {string} pathA
 * @param {string} pathB
 * @returns {boolean}
 */
function pathsOverlap(pathA, pathB) {
    const a = canonicalizePath(pathA);
    const b = canonicalizePath(pathB);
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
