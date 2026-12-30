#!/usr/bin/env node
/**
 * Local MCP launcher bundled with the Tabularis Claude Code and Codex plugins.
 *
 * Resolves the locally installed Tabularis executable and starts it in MCP
 * stdio mode (`--mcp`). Never requests database credentials or modifies
 * Tabularis connection exposure, read-only settings, or approval rules.
 */
import {spawn} from 'node:child_process';
import {accessSync, constants, realpathSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {delimiter, extname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const DOWNLOAD_URL = 'https://tabularis.dev/download';
const MCP_WIKI_URL = 'https://tabularis.dev/wiki/mcp-server';

/**
 * Checks whether a candidate filesystem path points to an existing executable file.
 *
 * @param {string} candidatePath
 * @param {NodeJS.Platform} platform
 * @returns {boolean}
 */
export function isExecutableFile(candidatePath, platform = process.platform) {
    if (!candidatePath) return false;
    try {
        const stats = statSync(candidatePath);
        if (!stats.isFile()) return false;
        if (platform !== 'win32') {
            accessSync(candidatePath, constants.X_OK);
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Returns standard installation paths for the Tabularis desktop executable.
 *
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.homeDir]
 * @returns {string[]}
 */
export function getStandardExecutablePaths({
    platform = process.platform,
    env = process.env,
    homeDir = homedir(),
} = {}) {
    if (platform === 'darwin') {
        return [
            '/Applications/Tabularis.app/Contents/MacOS/tabularis',
            '/Applications/tabularis.app/Contents/MacOS/tabularis',
            join(homeDir, 'Applications', 'Tabularis.app', 'Contents', 'MacOS', 'tabularis'),
            join(homeDir, 'Applications', 'tabularis.app', 'Contents', 'MacOS', 'tabularis'),
        ];
    }

    if (platform === 'win32') {
        const candidates = [];
        if (env.LOCALAPPDATA) {
            candidates.push(join(env.LOCALAPPDATA, 'Tabularis', 'tabularis.exe'));
            candidates.push(join(env.LOCALAPPDATA, 'Programs', 'Tabularis', 'tabularis.exe'));
        }
        if (env.ProgramFiles) {
            candidates.push(join(env.ProgramFiles, 'Tabularis', 'tabularis.exe'));
        }
        if (env['ProgramFiles(x86)']) {
            candidates.push(join(env['ProgramFiles(x86)'], 'Tabularis', 'tabularis.exe'));
        }
        return candidates;
    }

    return [
        '/usr/local/bin/tabularis',
        '/usr/bin/tabularis',
        '/snap/bin/tabularis',
        join(homeDir, '.local', 'bin', 'tabularis'),
    ];
}

/**
 * Resolves the local Tabularis executable path across explicit overrides, PATH,
 * and standard platform install directories.
 *
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.homeDir]
 * @param {(path: string, platform: NodeJS.Platform) => boolean} [options.checkExecutable]
 * @returns {{executable: string | null, source: string | null, searched: string[], overrideInvalid: boolean}}
 */
export function resolveTabularisExecutable({
    platform = process.platform,
    env = process.env,
    homeDir = homedir(),
    checkExecutable = isExecutableFile,
} = {}) {
    const searched = [];
    const override = (env.TABULARIS_EXECUTABLE || env.TABULARIS_BIN || '').trim();
    if (override) {
        const resolvedOverride = resolve(override);
        searched.push(resolvedOverride);
        if (checkExecutable(resolvedOverride, platform)) {
            return {
                executable: resolvedOverride,
                source: 'env',
                searched,
                overrideInvalid: false,
            };
        }
        return {
            executable: null,
            source: null,
            searched,
            overrideInvalid: true,
        };
    }

    const pathValue = env.PATH || '';
    const binaryNames = platform === 'win32' ? ['tabularis.exe', 'tabularis.cmd'] : ['tabularis'];
    for (const rawDir of pathValue.split(delimiter)) {
        const dir = rawDir.trim();
        if (!dir) continue;
        for (const name of binaryNames) {
            const candidate = join(dir, name);
            searched.push(candidate);
            if (checkExecutable(candidate, platform)) {
                return {
                    executable: candidate,
                    source: 'path',
                    searched,
                    overrideInvalid: false,
                };
            }
        }
    }

    for (const candidate of getStandardExecutablePaths({platform, env, homeDir})) {
        searched.push(candidate);
        if (checkExecutable(candidate, platform)) {
            return {
                executable: candidate,
                source: 'standard',
                searched,
                overrideInvalid: false,
            };
        }
    }

    return {
        executable: null,
        source: null,
        searched,
        overrideInvalid: false,
    };
}

/**
 * Builds the `child_process.spawn` command, arguments, and options for launching
 * Tabularis in MCP mode. On Windows, `.cmd` and `.bat` wrappers are invoked
 * explicitly through `cmd.exe` with verbatim quoting so paths containing spaces
 * execute reliably without relying on shell heuristics.
 *
 * @param {string} executable
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {{command: string, args: string[], options: import('node:child_process').SpawnOptions}}
 */
export function buildSpawnSpec(
    executable,
    {platform = process.platform, env = process.env} = {},
) {
    const extension = extname(executable).toLowerCase();
    if (platform === 'win32' && (extension === '.cmd' || extension === '.bat')) {
        const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
        const escapedExe = executable.replace(/"/g, '""');
        return {
            command: comspec,
            args: ['/d', '/s', '/c', `""${escapedExe}" --mcp"`],
            options: {
                stdio: 'inherit',
                windowsVerbatimArguments: true,
            },
        };
    }

    return {
        command: executable,
        args: ['--mcp'],
        options: {
            stdio: 'inherit',
        },
    };
}

/**
 * Formats an actionable error message when the local Tabularis executable is missing.
 *
 * @param {{searched: string[], overrideInvalid: boolean}} resolution
 * @returns {string}
 */
export function formatMissingExecutableGuidance(resolution) {
    const lines = [];
    if (resolution.overrideInvalid) {
        lines.push(
            `Tabularis MCP launcher: TABULARIS_EXECUTABLE does not point to an executable file (${resolution.searched[0]}).`,
        );
        lines.push('Update TABULARIS_EXECUTABLE to your local Tabularis binary or unset it.');
    } else {
        lines.push('Tabularis MCP launcher: local Tabularis executable was not found.');
        lines.push(`1. Install Tabularis from ${DOWNLOAD_URL} if it is not installed yet.`);
        lines.push(
            '2. Ensure `tabularis` is on PATH, or set TABULARIS_EXECUTABLE to the full path of the Tabularis binary.',
        );
    }
    lines.push(`3. For manual client setup or troubleshooting, see ${MCP_WIKI_URL}.`);
    return lines.join('\n');
}

/**
 * Runs the launcher as a CLI entrypoint, spawning `<executable> --mcp` with stdio inherited.
 */
function main() {
    const resolution = resolveTabularisExecutable();
    if (!resolution.executable) {
        process.stderr.write(`${formatMissingExecutableGuidance(resolution)}\n`);
        process.exit(127);
    }

    const spec = buildSpawnSpec(resolution.executable);
    const child = spawn(spec.command, spec.args, spec.options);

    const forwardSignal = (signal) => {
        if (!child.killed) {
            child.kill(signal);
        }
    };
    const onSigint = () => forwardSignal('SIGINT');
    const onSigterm = () => forwardSignal('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);

    const detachSignalHandlers = () => {
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
    };

    child.on('error', (error) => {
        detachSignalHandlers();
        process.stderr.write(
            `Tabularis MCP launcher: failed to start "${resolution.executable} --mcp": ${error.message}\n`,
        );
        process.exit(1);
    });

    child.on('exit', (code, signal) => {
        detachSignalHandlers();
        if (signal) {
            process.kill(process.pid, signal);
            return;
        }
        process.exit(code ?? 0);
    });
}

const isEntrypoint = Boolean(
    process.argv[1] &&
        realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
