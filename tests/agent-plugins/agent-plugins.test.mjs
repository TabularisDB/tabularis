import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
    CANONICAL_LAUNCHER_PATH,
    CANONICAL_SKILL_PATH,
    detectExistingMcpRegistration,
    parseCodexMcpServersToml,
    REPO_ROOT,
    runPreflightCheck,
    sha256File,
    stagePluginPackage,
    SUPPORTED_CLIENTS,
    uninstallPluginPackage,
} from '../../scripts/agent-plugins/manage-agent-plugin.mjs';
import {
    buildSpawnSpec,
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

test('marketplace catalogs, plugin manifests, and version sync script are aligned', () => {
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

    assert.equal(codexMarketplace.name, 'tabularis');
    assert.equal(codexMarketplace.plugins.length, 1);
    assert.equal(codexMarketplace.plugins[0].name, 'tabularis');
    assert.equal(codexMarketplace.plugins[0].source, './agent-plugins/codex');

    for (const [clientId, client] of Object.entries(SUPPORTED_CLIENTS)) {
        const manifestPath = join(client.pluginSourceDir, client.manifestRelativePath);
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

        assert.equal(manifest.name, 'tabularis', `${clientId} manifest name`);
        assert.equal(manifest.version, ROOT_PACKAGE.version, `${clientId} version matches root`);
        assert.equal(manifest.skills, './skills/', `${clientId} skills path`);
        assert.equal(manifest.mcpServers, './.mcp.json', `${clientId} mcpServers path`);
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
});

test('Claude Code symlinks and Codex regular synced files match canonical sources without contributor skills', () => {
    const canonicalSkillReal = realpathSync(CANONICAL_SKILL_PATH);
    const canonicalLauncherReal = realpathSync(CANONICAL_LAUNCHER_PATH);
    const canonicalSkillSha = sha256File(CANONICAL_SKILL_PATH);
    const canonicalLauncherSha = sha256File(CANONICAL_LAUNCHER_PATH);

    // Claude Code keeps symlinks to the canonical files.
    const claudeDir = SUPPORTED_CLIENTS['claude-code'].pluginSourceDir;
    const claudeSkillLink = join(claudeDir, 'skills', 'tabularis-database');
    const claudeLauncherLink = join(claudeDir, 'bin', 'tabularis-mcp-launcher.mjs');
    assert.ok(lstatSync(claudeSkillLink).isSymbolicLink(), 'claude-code skill is a symlink');
    assert.equal(realpathSync(join(claudeSkillLink, 'SKILL.md')), canonicalSkillReal);
    assert.ok(lstatSync(claudeLauncherLink).isSymbolicLink(), 'claude-code launcher is a symlink');
    assert.equal(realpathSync(claudeLauncherLink), canonicalLauncherReal);
    assert.deepEqual(readdirSync(join(claudeDir, 'skills')), ['tabularis-database']);

    // Codex ships regular files (because Codex's local installer skips symlinks) verified byte-identical.
    const codexDir = SUPPORTED_CLIENTS.codex.pluginSourceDir;
    const codexSkillDir = join(codexDir, 'skills', 'tabularis-database');
    const codexSkillFile = join(codexSkillDir, 'SKILL.md');
    const codexLauncherFile = join(codexDir, 'bin', 'tabularis-mcp-launcher.mjs');
    assert.equal(lstatSync(codexSkillDir).isSymbolicLink(), false, 'codex skill dir is real');
    assert.equal(lstatSync(codexSkillFile).isSymbolicLink(), false, 'codex SKILL.md is regular');
    assert.equal(lstatSync(codexLauncherFile).isSymbolicLink(), false, 'codex launcher is regular');
    assert.equal(
        sha256File(codexSkillFile),
        canonicalSkillSha,
        'codex SKILL.md matches canonical source (run manage-agent-plugin.mjs sync if updated)',
    );
    assert.equal(
        sha256File(codexLauncherFile),
        canonicalLauncherSha,
        'codex launcher matches canonical source (run manage-agent-plugin.mjs sync if updated)',
    );
    assert.deepEqual(readdirSync(join(codexDir, 'skills')), ['tabularis-database']);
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
        assert.ok(preflight.guidance.length >= 1);

        assert.throws(
            () =>
                stagePluginPackage({
                    clientId: 'claude-code',
                    targetDir: join(tmp, 'staged'),
                    homeDir: tmp,
                    env: {PATH: '', TABULARIS_EXECUTABLE: missingOverride},
                    platform: 'linux',
                }),
            /TABULARIS_EXECUTABLE/,
        );
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});

test('buildSpawnSpec handles Windows .cmd wrappers and native executables properly', () => {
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

test('detects Claude Code local-scope project registrations and flexible Codex TOML spellings', () => {
    const tmp = createTempDir('tabularis-config-detect-');
    try {
        // Claude Code local-scope registration under projects[projectPath].mcpServers.tabularis
        const claudeConfigPath = join(tmp, '.claude.json');
        writeFileSync(
            claudeConfigPath,
            JSON.stringify({
                projects: {
                    '/workspace/analytics': {
                        mcpServers: {
                            tabularis: {command: '/usr/bin/tabularis', args: ['--mcp']},
                        },
                    },
                },
            }),
            'utf8',
        );

        const claudeLocal = detectExistingMcpRegistration('claude-code', tmp);
        assert.equal(claudeLocal.registered, true);
        assert.equal(claudeLocal.userScope, false);
        assert.deepEqual(claudeLocal.projectPaths, ['/workspace/analytics']);

        const claudePreflight = runPreflightCheck({
            clientId: 'claude-code',
            homeDir: tmp,
            env: {PATH: ''},
            platform: 'linux',
        });
        assert.equal(claudePreflight.hasDuplicateRisk, true);
        assert.ok(
            claudePreflight.guidance.some((line) => line.includes('/workspace/analytics')),
            'guidance includes local project path',
        );

        // Codex TOML variations and malformed TOML reporting
        const spacedQuoted = parseCodexMcpServersToml(
            '[ mcp_servers . "tabularis" ]\ncommand = "tabularis"\n',
        );
        assert.equal(spacedQuoted.registered, true);
        assert.equal(spacedQuoted.parseError, null);

        const bothQuoted = parseCodexMcpServersToml(
            '["mcp_servers"."tabularis"]\ncommand = "tabularis"\n',
        );
        assert.equal(bothQuoted.registered, true);
        assert.equal(bothQuoted.parseError, null);

        const inlineTable = parseCodexMcpServersToml(
            'mcp_servers = { tabularis = { command = "tabularis" } }\n',
        );
        assert.equal(inlineTable.registered, true);
        assert.equal(inlineTable.parseError, null);

        const dottedKey = parseCodexMcpServersToml('mcp_servers.tabularis.command = "tabularis"\n');
        assert.equal(dottedKey.registered, true);
        assert.equal(dottedKey.parseError, null);

        const multilineArray = parseCodexMcpServersToml(
            '[mcp_servers.tabularis]\ncommand = "tabularis"\nargs = [\n  "--foo=bar",\n]\n',
        );
        assert.equal(multilineArray.registered, true);
        assert.equal(multilineArray.parseError, null);

        const commentWithTripleQuotes = parseCodexMcpServersToml(
            '# comment with """ triple quotes\n[mcp_servers.tabularis]\ncommand = "tabularis"\n',
        );
        assert.equal(commentWithTripleQuotes.registered, true);
        assert.equal(commentWithTripleQuotes.parseError, null);

        const malformed = parseCodexMcpServersToml('[mcp_servers.tabularis\ncommand = "x"\n');
        assert.equal(malformed.registered, false);
        assert.ok(malformed.parseError, 'malformed TOML reports parseError');
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});

test('isolated install, duplicate MCP detection, target safety, atomic forced update, and uninstall', () => {
    const tmp = createTempDir('tabularis-agent-plugin-');
    try {
        const fakeBinDir = join(tmp, 'bin');
        mkdirSync(fakeBinDir, {recursive: true});
        const fakeBin = createFakeNodeExecutable(fakeBinDir, 'process.exit(0);\n');

        const fakeHome = join(tmp, 'home');
        mkdirSync(join(fakeHome, '.codex'), {recursive: true});

        const claudeConfigPath = join(fakeHome, '.claude.json');
        const originalClaudeConfig = JSON.stringify(
            {
                mcpServers: {
                    tabularis: {command: fakeBin, args: ['--mcp']},
                    otherTool: {command: 'other-mcp', args: []},
                },
            },
            null,
            2,
        );
        writeFileSync(claudeConfigPath, originalClaudeConfig, 'utf8');

        const codexConfigPath = join(fakeHome, '.codex', 'config.toml');
        const originalCodexConfig = [
            '[mcp_servers.tabularis]',
            `command = "${fakeBin.replace(/\\/g, '\\\\')}"`,
            'args = ["--mcp"]',
            '',
            '[mcp_servers.other_tool]',
            'command = "other-mcp"',
            '',
        ].join('\n');
        writeFileSync(codexConfigPath, originalCodexConfig, 'utf8');

        const dataDir = join(tmp, 'tabularis-data');
        mkdirSync(dataDir, {recursive: true});
        const appConfigPath = join(dataDir, 'config.json');
        const originalAppConfig = JSON.stringify(
            {mcpReadOnly: true, mcpAllowedConnections: ['demo-readonly']},
            null,
            2,
        );
        writeFileSync(appConfigPath, originalAppConfig, 'utf8');

        const canonicalSha = sha256File(CANONICAL_SKILL_PATH);

        // Safety guard: reject targets overlapping plugin source or repo root.
        assert.throws(
            () =>
                stagePluginPackage({
                    clientId: 'claude-code',
                    targetDir: SUPPORTED_CLIENTS['claude-code'].pluginSourceDir,
                    homeDir: fakeHome,
                    env: {TABULARIS_EXECUTABLE: fakeBin},
                    force: true,
                }),
            /overlaps protected repository path/,
        );
        assert.throws(
            () =>
                stagePluginPackage({
                    clientId: 'claude-code',
                    targetDir: REPO_ROOT,
                    homeDir: fakeHome,
                    env: {TABULARIS_EXECUTABLE: fakeBin},
                    force: true,
                }),
            /overlaps protected repository path/,
        );

        // Safety guard: reject symlinked parent aliases pointing into the repository.
        if (process.platform !== 'win32') {
            const repoAlias = join(tmp, 'repo-alias');
            symlinkSync(REPO_ROOT, repoAlias);
            const aliasedSource = join(repoAlias, 'agent-plugins', 'claude-code');
            assert.throws(
                () =>
                    stagePluginPackage({
                        clientId: 'claude-code',
                        targetDir: aliasedSource,
                        homeDir: fakeHome,
                        env: {TABULARIS_EXECUTABLE: fakeBin},
                        force: true,
                    }),
                /overlaps protected repository path/,
            );
            assert.throws(
                () =>
                    uninstallPluginPackage({
                        clientId: 'claude-code',
                        targetDir: aliasedSource,
                        homeDir: fakeHome,
                    }),
                /overlaps protected repository path/,
            );
        }

        // Safety guard: refuse to --force replace an unrelated existing directory.
        const unrelatedDir = join(tmp, 'unrelated-existing');
        mkdirSync(unrelatedDir, {recursive: true});
        writeFileSync(join(unrelatedDir, 'keep.txt'), 'precious', 'utf8');
        assert.throws(
            () =>
                stagePluginPackage({
                    clientId: 'claude-code',
                    targetDir: unrelatedDir,
                    homeDir: fakeHome,
                    env: {TABULARIS_EXECUTABLE: fakeBin},
                    force: true,
                }),
            /Refusing to replace/,
        );
        assert.equal(readFileSync(join(unrelatedDir, 'keep.txt'), 'utf8'), 'precious');

        for (const clientId of ['claude-code', 'codex']) {
            const existing = detectExistingMcpRegistration(clientId, fakeHome);
            assert.equal(existing.registered, true, `${clientId} detects pre-existing tabularis`);

            const preflight = runPreflightCheck({
                clientId,
                homeDir: fakeHome,
                env: {TABULARIS_EXECUTABLE: fakeBin, TABULARIS_DATA_DIR: dataDir},
            });
            assert.equal(preflight.executableFound, true);
            assert.equal(preflight.hasDuplicateRisk, true);
            assert.ok(
                preflight.guidance.some((line) => line.includes('duplicate')),
                `${clientId} warns about duplicate server`,
            );

            const targetDir = join(tmp, `installed-${clientId}`);
            const staged = stagePluginPackage({
                clientId,
                targetDir,
                homeDir: fakeHome,
                env: {TABULARIS_EXECUTABLE: fakeBin, TABULARIS_DATA_DIR: dataDir},
            });
            assert.deepEqual(staged.bundledSkills, ['tabularis-database']);
            assert.equal(staged.skillSha256, canonicalSha);
            assert.equal(
                existsSync(join(targetDir, 'skills', 'tabularis-database', 'SKILL.md')),
                true,
            );
            assert.equal(
                lstatSync(join(targetDir, 'skills', 'tabularis-database')).isSymbolicLink(),
                false,
                'staged bundle contains regular directories/files',
            );

            // Atomic forced update: if staging fails, the existing working installation stays intact.
            assert.throws(
                () =>
                    stagePluginPackage({
                        clientId,
                        targetDir,
                        homeDir: fakeHome,
                        env: {TABULARIS_EXECUTABLE: fakeBin, TABULARIS_DATA_DIR: dataDir},
                        force: true,
                        canonicalSkillPath: join(tmp, 'missing-skill.md'),
                    }),
                /ENOENT/,
            );
            assert.equal(
                sha256File(join(targetDir, 'skills', 'tabularis-database', 'SKILL.md')),
                canonicalSha,
                'failed forced update preserves existing installation',
            );

            // Successful forced update replaces cleanly.
            const restaged = stagePluginPackage({
                clientId,
                targetDir,
                homeDir: fakeHome,
                env: {TABULARIS_EXECUTABLE: fakeBin, TABULARIS_DATA_DIR: dataDir},
                force: true,
            });
            assert.equal(restaged.skillSha256, canonicalSha);

            const uninstalled = uninstallPluginPackage({
                clientId,
                targetDir,
                homeDir: fakeHome,
            });
            assert.equal(uninstalled.removed, true);
            assert.equal(uninstalled.preservedUserConfig, true);
            assert.equal(existsSync(targetDir), false);
        }

        // User-managed client MCP configs and Tabularis safety settings remain byte-identical.
        assert.equal(readFileSync(claudeConfigPath, 'utf8'), originalClaudeConfig);
        assert.equal(readFileSync(codexConfigPath, 'utf8'), originalCodexConfig);
        assert.equal(readFileSync(appConfigPath, 'utf8'), originalAppConfig);

        // Safety guard: uninstall refuses to delete an unrelated directory.
        assert.throws(
            () =>
                uninstallPluginPackage({
                    clientId: 'claude-code',
                    targetDir: unrelatedDir,
                    homeDir: fakeHome,
                }),
            /Refusing to remove/,
        );
        assert.equal(existsSync(unrelatedDir), true);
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

test('launcher runs local executable with --mcp and enforces disposable read-only profile read and blocked write', async () => {
    const tmp = createTempDir('tabularis-mcp-e2e-');
    try {
        const fakeBinDir = join(tmp, 'bin');
        mkdirSync(fakeBinDir, {recursive: true});

        // Minimal disposable MCP stdio server simulating a Tabularis read-only profile.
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
            result: {
                isError: true,
                content: [{type: 'text', text: 'Write blocked: connection demo-readonly is in MCP read-only mode.'}]
            }
        }) + '\\n');
    }
});
`;
        const fakeBin = createFakeNodeExecutable(fakeBinDir, mockServerBody);
        const stagedDir = join(tmp, 'staged-claude');
        stagePluginPackage({
            clientId: 'claude-code',
            targetDir: stagedDir,
            homeDir: tmp,
            env: {TABULARIS_EXECUTABLE: fakeBin},
        });

        const stagedLauncher = join(stagedDir, 'bin', 'tabularis-mcp-launcher.mjs');
        const child = spawn(process.execPath, [stagedLauncher], {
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

        assert.equal(responses[2].result.isError, true);
        assert.match(responses[2].result.content[0].text, /read-only/i);
    } finally {
        rmSync(tmp, {recursive: true, force: true});
    }
});
