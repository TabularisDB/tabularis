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
    writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
    CANONICAL_SKILL_PATH,
    detectExistingMcpRegistration,
    REPO_ROOT,
    runPreflightCheck,
    sha256File,
    stagePluginPackage,
    SUPPORTED_CLIENTS,
    uninstallPluginPackage,
} from '../../scripts/agent-plugins/manage-agent-plugin.mjs';
import {
    formatMissingExecutableGuidance,
    resolveTabularisExecutable,
} from '../../scripts/agent-plugins/tabularis-mcp-launcher.mjs';

const ROOT_PACKAGE = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
const CANONICAL_LAUNCHER_PATH = join(
    REPO_ROOT,
    'scripts',
    'agent-plugins',
    'tabularis-mcp-launcher.mjs',
);

function createTempDir(prefix) {
    return mkdtempSync(join(tmpdir(), prefix));
}

function createFakeExecutable(dir, scriptBody) {
    const filePath = join(dir, 'tabularis');
    writeFileSync(filePath, scriptBody, 'utf8');
    chmodSync(filePath, 0o755);
    return filePath;
}

test('marketplace catalogs and plugin manifests follow Claude Code and Codex formats', () => {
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
        }
    }
});

test('both plugins share the single canonical skill and launcher via symlinks without duplication', () => {
    const canonicalSkillReal = realpathSync(CANONICAL_SKILL_PATH);
    const canonicalLauncherReal = realpathSync(CANONICAL_LAUNCHER_PATH);

    for (const [clientId, client] of Object.entries(SUPPORTED_CLIENTS)) {
        const skillDirLink = join(client.pluginSourceDir, 'skills', 'tabularis-database');
        const launcherLink = join(client.pluginSourceDir, 'bin', 'tabularis-mcp-launcher.mjs');

        assert.ok(lstatSync(skillDirLink).isSymbolicLink(), `${clientId} skill is a symlink`);
        assert.equal(
            realpathSync(join(skillDirLink, 'SKILL.md')),
            canonicalSkillReal,
            `${clientId} resolves to canonical SKILL.md`,
        );

        assert.ok(lstatSync(launcherLink).isSymbolicLink(), `${clientId} launcher is a symlink`);
        assert.equal(
            realpathSync(launcherLink),
            canonicalLauncherReal,
            `${clientId} resolves to canonical launcher`,
        );

        const listedSkills = readdirSync(join(client.pluginSourceDir, 'skills'));
        assert.deepEqual(
            listedSkills,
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

test('isolated install, duplicate MCP detection, and uninstall preserve user-managed entries', () => {
    const tmp = createTempDir('tabularis-agent-plugin-');
    try {
        const fakeBinDir = join(tmp, 'bin');
        mkdirSync(fakeBinDir, {recursive: true});
        const fakeBin = createFakeExecutable(fakeBinDir, '#!/bin/sh\nexit 0\n');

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
            `command = "${fakeBin}"`,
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

        for (const clientId of ['claude-code', 'codex']) {
            const existing = detectExistingMcpRegistration(clientId, fakeHome);
            assert.equal(existing.registered, true, `${clientId} detects pre-existing tabularis`);

            const preflight = runPreflightCheck({
                clientId,
                homeDir: fakeHome,
                env: {PATH: fakeBinDir, TABULARIS_DATA_DIR: dataDir},
                platform: 'linux',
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
                env: {PATH: fakeBinDir, TABULARIS_DATA_DIR: dataDir},
                platform: 'linux',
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
                'staged bundle dereferences symlinks for portability',
            );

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

        // Safety guard: refuse to delete an unrelated directory.
        const unrelatedDir = join(tmp, 'not-a-plugin');
        mkdirSync(unrelatedDir, {recursive: true});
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

test('launcher runs local executable with --mcp and enforces disposable read-only profile read and blocked write', async () => {
    const tmp = createTempDir('tabularis-mcp-e2e-');
    try {
        const fakeBinDir = join(tmp, 'bin');
        mkdirSync(fakeBinDir, {recursive: true});

        // Minimal disposable MCP stdio server simulating a Tabularis read-only profile.
        const mockServerScript = `#!${process.execPath}
const readline = require('node:readline');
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
        const fakeBin = createFakeExecutable(fakeBinDir, mockServerScript);
        const stagedDir = join(tmp, 'staged-claude');
        stagePluginPackage({
            clientId: 'claude-code',
            targetDir: stagedDir,
            homeDir: tmp,
            env: {PATH: fakeBinDir},
            platform: 'linux',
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
                    rejectPromise(
                        new Error(`Launcher exited early (${code}). stderr: ${stderr}`),
                    );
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
