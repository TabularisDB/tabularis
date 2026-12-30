import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {
    chmodSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
    CANONICAL_LAUNCHER_PATH,
    CANONICAL_SKILL_PATH,
    detectExistingMcpRegistration,
    hasCodexTabularisMcpEntry,
    REPO_ROOT,
    runPreflightCheck,
    sha256File,
    SUPPORTED_CLIENTS,
} from '../../scripts/agent-plugins/manage-agent-plugin.mjs';
import {
    buildSpawnSpec,
    FLATPAK_APP_ID,
    formatMissingExecutableGuidance,
    resolveTabularisExecutable,
} from '../../scripts/agent-plugins/tabularis-mcp-launcher.mjs';

const ROOT_PACKAGE = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));

function createTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Creates a runnable fake Tabularis executable fixture on both POSIX and Windows.
 * On Windows, writes a `.cmd` wrapper invoking Node on a sibling `.cjs` script so
 * `buildSpawnSpec` can execute it natively through `cmd.exe`.
 *
 * @param {string} dir
 * @param {string} nodeJsBody
 * @returns {string}
 */
function createFakeNodeExecutable(dir, nodeJsBody) {
    if (process.platform === 'win32') {
        const scriptPath = join(dir, 'tabularis-fixture.cjs');
        writeFileSync(scriptPath, nodeJsBody, 'utf8');
        const cmdPath = join(dir, 'tabularis.cmd');
        writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
        return cmdPath;
    }

    const filePath = join(dir, 'tabularis');
    writeFileSync(filePath, `#!${process.execPath}\n${nodeJsBody}`, 'utf8');
    chmodSync(filePath, 0o755);
    return filePath;
}

test('marketplace catalogs, plugin manifests, version sync, and CI wiring are aligned', () => {
    const claudeMarketplace = JSON.parse(
        readFileSync(join(REPO_ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'),
    );
    const codexMarketplace = JSON.parse(
        readFileSync(join(REPO_ROOT, '.agents', 'plugins', 'marketplace.json'), 'utf8'),
    );

    assert.equal(claudeMarketplace.name, 'tabularis');
    assert.equal(claudeMarketplace.plugins.length, 1);
    assert.equal(claudeMarketplace.plugins[0].name, 'tabularis');
    assert.equal(claudeMarketplace.plugins[0].source, './agent-plugins/claude-code');
    assert.match(claudeMarketplace.plugins[0].description, /duplicate/i);

    assert.equal(codexMarketplace.name, 'tabularis');
    assert.equal(codexMarketplace.plugins.length, 1);
    assert.equal(codexMarketplace.plugins[0].name, 'tabularis');
    assert.equal(codexMarketplace.plugins[0].source, './agent-plugins/codex');
    assert.match(codexMarketplace.plugins[0].description, /duplicate/i);

    for (const [clientId, client] of Object.entries(SUPPORTED_CLIENTS)) {
        const manifestPath = join(client.pluginSourceDir, client.manifestRelativePath);
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

        assert.equal(manifest.name, 'tabularis', `${clientId} manifest name`);
        assert.equal(manifest.version, ROOT_PACKAGE.version, `${clientId} version matches root`);
        assert.equal(manifest.skills, './skills/', `${clientId} skills path`);
        assert.equal(manifest.mcpServers, './.mcp.json', `${clientId} mcpServers path`);
        assert.match(manifest.description, /duplicate/i, `${clientId} warns about duplicates`);
        assert.ok(!manifest.skills.includes('..'), `${clientId} skills path has no traversal`);
        assert.ok(
            !manifest.mcpServers.includes('..'),
            `${clientId} mcpServers path has no traversal`,
        );

        const mcpConfig = JSON.parse(
            readFileSync(join(client.pluginSourceDir, '.mcp.json'), 'utf8'),
        );
        assert.equal(mcpConfig.mcpServers.tabularis.command, 'node');
        assert.equal(mcpConfig.mcpServers.tabularis.args.length, 1);
        if (clientId === 'claude-code') {
            assert.equal(
                mcpConfig.mcpServers.tabularis.args[0],
                '${CLAUDE_PLUGIN_ROOT}/bin/tabularis-mcp-launcher.mjs',
            );
        } else {
            assert.equal(
                mcpConfig.mcpServers.tabularis.args[0],
                './bin/tabularis-mcp-launcher.mjs',
            );
            assert.equal(
                mcpConfig.mcpServers.tabularis.cwd,
                '.',
                'Codex MCP entry must set cwd to plugin root',
            );
            assert.deepEqual(
                mcpConfig.mcpServers.tabularis.env_vars,
                ['TABULARIS_EXECUTABLE', 'TABULARIS_BIN'],
                'Codex MCP entry must forward executable override env vars',
            );
        }
    }

    const syncVersionScript = readFileSync(join(REPO_ROOT, 'scripts', 'sync-version.js'), 'utf8');
    assert.match(syncVersionScript, /agent-plugins\/claude-code\/\.claude-plugin\/plugin\.json/);
    assert.match(syncVersionScript, /agent-plugins\/codex\/\.codex-plugin\/plugin\.json/);
    assert.match(
        ROOT_PACKAGE.scripts.version,
        /agent-plugins\/claude-code\/\.claude-plugin\/plugin\.json/,
    );
    assert.match(
        ROOT_PACKAGE.scripts.version,
        /agent-plugins\/codex\/\.codex-plugin\/plugin\.json/,
    );
    assert.match(ROOT_PACKAGE.scripts['test:all'], /test:agent-plugins/);

    const ciWorkflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    assert.match(ciWorkflow, /pnpm run test:agent-plugins/);
});

test('both plugins ship regular synced files byte-identical to canonical sources without contributor skills', () => {
    const canonicalSkillSha = sha256File(CANONICAL_SKILL_PATH);
    const canonicalLauncherSha = sha256File(CANONICAL_LAUNCHER_PATH);

    for (const [clientId, client] of Object.entries(SUPPORTED_CLIENTS)) {
        const skillDir = join(client.pluginSourceDir, 'skills', 'tabularis-database');
        const skillFile = join(skillDir, 'SKILL.md');
        const launcherFile = join(client.pluginSourceDir, 'bin', 'tabularis-mcp-launcher.mjs');

        assert.equal(lstatSync(skillDir).isSymbolicLink(), false, `${clientId} skill dir is real`);
        assert.equal(lstatSync(skillFile).isSymbolicLink(), false, `${clientId} SKILL.md is real`);
        assert.equal(
            lstatSync(launcherFile).isSymbolicLink(),
            false,
            `${clientId} launcher is real`,
        );
        assert.equal(
            sha256File(skillFile),
            canonicalSkillSha,
            `${clientId} SKILL.md matches canonical source (run manage-agent-plugin.mjs sync if updated)`,
        );
        assert.equal(
            sha256File(launcherFile),
            canonicalLauncherSha,
            `${clientId} launcher matches canonical source (run manage-agent-plugin.mjs sync if updated)`,
        );
        assert.deepEqual(
            readdirSync(join(client.pluginSourceDir, 'skills')),
            ['tabularis-database'],
            `${clientId} bundles only tabularis-database`,
        );
    }
});

test('missing executable is detected with actionable stderr guidance and clean stdout', () => {
    const tmp = createTempDir('tabularis-missing-bin-');
    try {
        const missingOverride = join(tmp, 'does-not-exist-tabularis');
        const resolved = resolveTabularisExecutable({
            env: {PATH: '', TABULARIS_EXECUTABLE: missingOverride},
            homeDir: tmp,
            platform: 'linux',
        });
        assert.equal(resolved.executable, null);
        assert.equal(resolved.overrideInvalid, true);
        assert.match(formatMissingExecutableGuidance(resolved), /TABULARIS_EXECUTABLE/);

        const child = spawnSync(process.execPath, [CANONICAL_LAUNCHER_PATH], {
            env: {PATH: '', TABULARIS_EXECUTABLE: missingOverride},
            encoding: 'utf8',
        });
        assert.equal(child.status, 127);
        assert.equal(child.stdout, '', 'stdout must remain empty to avoid corrupting MCP JSON-RPC');
        assert.match(child.stderr, /TABULARIS_EXECUTABLE/);
        assert.match(child.stderr, /tabularis\.dev\/wiki\/mcp-server/);

        const preflight = runPreflightCheck({
            clientId: 'claude-code',
            homeDir: tmp,
            env: {PATH: '', TABULARIS_EXECUTABLE: missingOverride},
            platform: 'linux',
        });
        assert.equal(preflight.executableFound, false);
        assert.equal(preflight.parityOk, true);
        assert.ok(preflight.guidance.length >= 1);
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});

test('resolves Linux Flatpak installs and builds proper Windows .cmd and Flatpak spawn specs', () => {
    const flatpakResolution = resolveTabularisExecutable({
        platform: 'linux',
        env: {PATH: ''},
        homeDir: '/nonexistent-home',
        checkExecutable: () => false,
        detectFlatpak: () => '/usr/bin/flatpak',
    });
    assert.equal(flatpakResolution.source, 'flatpak');
    assert.equal(flatpakResolution.executable, '/usr/bin/flatpak');
    assert.deepEqual(flatpakResolution.argsPrefix, ['run', FLATPAK_APP_ID]);

    const flatpakSpec = buildSpawnSpec(flatpakResolution, {platform: 'linux', env: {}});
    assert.equal(flatpakSpec.command, '/usr/bin/flatpak');
    assert.deepEqual(flatpakSpec.args, ['run', FLATPAK_APP_ID, '--mcp']);

    const cmdSpec = buildSpawnSpec('C:\\Program Files\\Tabularis\\tabularis.cmd', {
        platform: 'win32',
        env: {ComSpec: 'C:\\Windows\\System32\\cmd.exe'},
    });
    assert.equal(cmdSpec.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(cmdSpec.args, [
        '/d',
        '/s',
        '/c',
        '""C:\\Program Files\\Tabularis\\tabularis.cmd" --mcp"',
    ]);
    assert.equal(cmdSpec.options.windowsVerbatimArguments, true);

    const exeSpec = buildSpawnSpec('C:\\Program Files\\Tabularis\\tabularis.exe', {
        platform: 'win32',
        env: {},
    });
    assert.equal(exeSpec.command, 'C:\\Program Files\\Tabularis\\tabularis.exe');
    assert.deepEqual(exeSpec.args, ['--mcp']);
    assert.equal(exeSpec.options.windowsVerbatimArguments, undefined);
});

test('preflight detects user/local Claude Code entries and Codex TOML variations read-only', () => {
    const tmp = createTempDir('tabularis-config-detect-');
    try {
        const fakeBinDir = join(tmp, 'bin');
        mkdirSync(fakeBinDir, {recursive: true});
        const fakeBin = createFakeNodeExecutable(fakeBinDir, 'process.exit(0);\n');

        // Claude Code local-scope registration under projects[projectPath].mcpServers.tabularis
        const claudeConfigPath = join(tmp, '.claude.json');
        const originalClaude = JSON.stringify({
            projects: {
                '/workspace/analytics': {
                    mcpServers: {
                        tabularis: {command: fakeBin, args: ['--mcp']},
                    },
                },
            },
        });
        writeFileSync(claudeConfigPath, originalClaude, 'utf8');

        const claudeLocal = detectExistingMcpRegistration('claude-code', tmp);
        assert.equal(claudeLocal.registered, true);
        assert.equal(claudeLocal.userScope, false);
        assert.deepEqual(claudeLocal.projectPaths, ['/workspace/analytics']);

        const claudePreflight = runPreflightCheck({
            clientId: 'claude-code',
            homeDir: tmp,
            env: {TABULARIS_EXECUTABLE: fakeBin},
        });
        assert.equal(claudePreflight.executableFound, true);
        assert.equal(claudePreflight.parityOk, true);
        assert.equal(claudePreflight.hasDuplicateRisk, true);
        assert.ok(
            claudePreflight.guidance.some((line) => line.includes('/workspace/analytics')),
            'guidance includes local project path',
        );
        assert.equal(readFileSync(claudeConfigPath, 'utf8'), originalClaude);

        // Codex respects CODEX_HOME and flexible TOML spellings/comments/multi-line arrays.
        const customCodexHome = join(tmp, 'custom-codex');
        mkdirSync(customCodexHome, {recursive: true});
        const codexConfigPath = join(customCodexHome, 'config.toml');
        const originalCodex =
            '# comment with """ triple quotes\n[ mcp_servers . "tabularis" ]\ncommand = "tabularis"\nargs = [\n  "--mcp",\n]\n';
        writeFileSync(codexConfigPath, originalCodex, 'utf8');

        const codexCheck = detectExistingMcpRegistration('codex', tmp, {
            CODEX_HOME: customCodexHome,
        });
        assert.equal(codexCheck.configPath, codexConfigPath);
        assert.equal(codexCheck.registered, true);
        assert.equal(readFileSync(codexConfigPath, 'utf8'), originalCodex);

        assert.equal(
            hasCodexTabularisMcpEntry('["mcp_servers"."tabularis"]\ncommand = "tabularis"\n'),
            true,
        );
        assert.equal(
            hasCodexTabularisMcpEntry('mcp_servers = { tabularis = { command = "tabularis" } }\n'),
            true,
        );
        assert.equal(
            hasCodexTabularisMcpEntry('mcp_servers.tabularis.command = "tabularis"\n'),
            true,
        );
        assert.equal(
            hasCodexTabularisMcpEntry(
                '[mcp_servers]\ntabularis = { command = "tabularis", args = ["--mcp"] }\n',
            ),
            true,
        );
        assert.equal(
            hasCodexTabularisMcpEntry(
                'mcp_servers = { other = { command = "other", env = { tabularis = "value" } } }\n',
            ),
            false,
            'nested env.tabularis under another server is not a tabularis registration',
        );
        assert.equal(
            hasCodexTabularisMcpEntry('# [mcp_servers.tabularis]\n[mcp_servers.other]\n'),
            false,
        );
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});

test(
    'launcher preserves abnormal child signal termination on POSIX',
    {
        skip: process.platform === 'win32',
    },
    () => {
        const tmp = createTempDir('tabularis-signal-');
        try {
            const fakeBin = createFakeNodeExecutable(
                tmp,
                'process.kill(process.pid, "SIGTERM");\n',
            );
            const result = spawnSync(process.execPath, [CANONICAL_LAUNCHER_PATH], {
                env: {PATH: '', TABULARIS_EXECUTABLE: fakeBin},
                encoding: 'utf8',
            });
            assert.equal(
                result.signal,
                'SIGTERM',
                'launcher should re-raise SIGTERM instead of exiting 0',
            );
            assert.notEqual(result.status, 0);
        } finally {
            rmSync(tmp, {recursive: true, force: true});
        }
    },
);

test('launcher stdio transport passes --mcp and relays JSON-RPC results and errors', async () => {
    const tmp = createTempDir('tabularis-mcp-transport-');
    try {
        const fakeBinDir = join(tmp, 'bin');
        mkdirSync(fakeBinDir, {recursive: true});

        // Minimal mock stdio server verifying launcher argument passing and JSON-RPC framing.
        const mockServerBody = `const readline = require('node:readline');
if (!process.argv.includes('--mcp')) {
    process.stderr.write('Expected --mcp flag\\n');
    process.exit(2);
}
const rows = [{id: 1, status: 'pending'}, {id: 2, status: 'pending'}];
const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.method === 'initialize') {
        process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {protocolVersion: '2025-03-26', serverInfo: {name: 'tabularis', version: '0.39.0'}}
        }) + '\\n');
        return;
    }
    if (req.method === 'tools/call' && req.params.name === 'run_query') {
        const sql = String(req.params.arguments.query || '').trim();
        if (/^SELECT\\b/i.test(sql)) {
            process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: req.id,
                result: {content: [{type: 'text', text: JSON.stringify({rows, count: rows.length})}]}
            }) + '\\n');
            return;
        }
        process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            error: {
                code: -32000,
                message: 'Write blocked: connection demo-readonly is in MCP read-only mode.'
            }
        }) + '\\n');
    }
});
`;
        const fakeBin = createFakeNodeExecutable(fakeBinDir, mockServerBody);
        const packagedLauncher = join(
            SUPPORTED_CLIENTS['claude-code'].pluginSourceDir,
            'bin',
            'tabularis-mcp-launcher.mjs',
        );
        const child = spawn(process.execPath, [packagedLauncher], {
            env: {PATH: '', TABULARIS_EXECUTABLE: fakeBin},
            stdio: ['pipe', 'pipe', 'pipe'],
        });

        const responses = [];
        let stderr = '';
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
        });

        const receivedAll = new Promise((resolvePromise, rejectPromise) => {
            let buffer = '';
            child.stdout.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? '';
                for (const line of lines) {
                    if (!line.trim()) continue;
                    responses.push(JSON.parse(line));
                    if (responses.length === 3) {
                        resolvePromise();
                    }
                }
            });
            child.on('error', rejectPromise);
            child.on('exit', (code) => {
                if (responses.length < 3) {
                    rejectPromise(new Error(`Launcher exited early (${code}). stderr: ${stderr}`));
                }
            });
        });

        child.stdin.write(
            `${JSON.stringify({jsonrpc: '2.0', id: 1, method: 'initialize', params: {}})}\n`,
        );
        child.stdin.write(
            `${JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: {
                    name: 'run_query',
                    arguments: {connection_id: 'demo-readonly', query: 'SELECT * FROM orders'},
                },
            })}\n`,
        );
        child.stdin.write(
            `${JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: {
                    name: 'run_query',
                    arguments: {
                        connection_id: 'demo-readonly',
                        query: "UPDATE orders SET status = 'paid'",
                    },
                },
            })}\n`,
        );
        child.stdin.end();

        await receivedAll;
        assert.equal(stderr, '');
        assert.equal(responses[0].result.serverInfo.name, 'tabularis');

        const readPayload = JSON.parse(responses[1].result.content[0].text);
        assert.equal(readPayload.count, 2);

        assert.equal(responses[2].error.code, -32000);
        assert.match(responses[2].error.message, /read-only/i);
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});
