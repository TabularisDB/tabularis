import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const script = fileURLToPath(new URL('./compare-windows-benchmarks.mjs', import.meta.url));

function trial(version, times) {
    const env = {
        os: 'windows',
        container: false,
        display: '1920x1080',
        os_version: 'Windows-11',
        cpu: 'test CPU',
        cores: 8,
        ram_gb: 16,
        refresh_hz: 100,
        memory_metric: 'private bytes',
        server: 'PostgreSQL 17.7',
        benchmark: 'a'.repeat(40),
        caveats: [],
    };
    const checks = {
        plugin: '1.0.0-rc.17',
        webview2: '145.0.0.0',
        settings: 'English, light, CSV',
        frame_ms: 10,
        reps: times.map(() => ({
            S1: {profile: 'empty', usable_ms: 750},
            S2: {profile: 'b'.repeat(64), usable_ms: 420},
            Q2: {visible_ms: 60, displayed: 500},
            F3: {visible_ms: 160, accessible: 100000},
            G1: {from: 1, to: 80},
            G2: {last: 100000},
            G3: true,
            R5: true,
            E2: true,
        })),
    };
    const raw = times.flatMap((time, i) => {
        const base = {tool: 'tabularis', engine: 'postgres', version, rep: i + 1};
        const paint = {...base, capture_ms: 8, mem_peak_mb: 220};
        return [
            {...paint, test: 'S1', window_ms: 300, final_ms: 700},
            {...paint, test: 'S2', window_ms: 200, final_ms: 400},
            {...paint, test: 'Q2', tier: '5k', rows_served: 501, wire_mb: 0.1, final_ms: time},
            {
                ...paint,
                test: 'F3',
                tier: '100k',
                must_fetch: 100000,
                rows_served: 100000,
                wire_mb: 20,
                final_ms: 900,
            },
            {...paint, test: 'G1', frames: 42},
            {...paint, test: 'G2', final_ms: 20},
            {...base, test: 'G3', final_ms: 15, clipboard_mb: 0.85},
            {...paint, test: 'R5', final_ms: 40},
            {...paint, test: 'E2', final_ms: 80},
        ];
    });
    return {env, checks, raw};
}

function compare(t, edit = () => {}) {
    const dir = mkdtempSync(join(tmpdir(), 'tabularis-compare-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const before = trial(`v1.0.0@${'1'.repeat(40)}`, [130, 80, 100]);
    const after = trial(`v1.1.0@${'2'.repeat(40)}`, [90, 70, 80, 100]);
    edit(after);
    for (const [name, {env, checks, raw}] of Object.entries({before, after})) {
        mkdirSync(join(dir, name));
        writeFileSync(join(dir, name, 'environment.json'), JSON.stringify(env));
        writeFileSync(join(dir, name, 'checks.json'), JSON.stringify(checks));
        writeFileSync(
            join(dir, name, 'raw.jsonl'),
            typeof raw === 'string' ? raw : raw.map((r) => JSON.stringify(r)).join('\r\n'),
        );
    }
    return spawnSync(process.execPath, [script, 'before', 'after'], {cwd: dir, encoding: 'utf8'});
}

test('compares medians and ranges, not first samples or the number of rows on the wire', (t) => {
    const {status, stdout, stderr} = compare(t);
    assert.equal(status, 0, stderr || stdout);
    assert.ok(stdout.includes('a'.repeat(40)));
    assert.match(stdout, /PostgreSQL 17\.7.*1\.0\.0-rc\.17/);
    assert.match(stdout, /Q2 .*final_ms.*100 \(80-130\).*85 \(70-100\).*-15/);
    assert.match(stdout, /Q2 .*rows_served.*501/);
    assert.match(stdout, /Q2 .*displayed.*500\b/);
    assert.match(stdout, /F3 .*accessible.*100000/);
    assert.match(stdout, /S1 .*usable_ms.*750/);
});

test('uses the slower capture interval, including its boundary, for timing only', (t) => {
    const {status, stdout, stderr} = compare(t, ({raw}) => {
        for (const row of raw) {
            row.capture_ms = 15;
            if (row.test === 'S1') row.window_ms += 30;
        }
    });
    assert.equal(status, 0, stderr);
    assert.match(stdout, /Q2 .*final_ms.*-15.*inconclusive/);
    assert.match(stdout, /S1 window_ms.*30 \(inconclusive, 50 ms\)/);
    assert.doesNotMatch(stdout, /mem_peak_mb.*inconclusive/);
});

test('allows the recorder and SQLly to sample the same event on different ticks', (t) => {
    const {status, stdout, stderr} = compare(t, ({raw, checks}) => {
        for (const row of raw) {
            const rep = checks.reps[row.rep - 1];
            if (row.test === 'S1') rep.S1.usable_ms = row.window_ms - 20;
            if (row.test === 'Q2') rep.Q2.visible_ms = row.final_ms + 5;
        }
    });
    assert.equal(status, 0, stderr || stdout);
    assert.match(stdout, /Q2 visible_ms.*90 \(75-105\), n=4/);
    assert.match(stdout, /S1 usable_ms.*280 \(280-280\), n=4/);
});

test('reports failed attempts without leaking their text or counting them in medians', (t) => {
    const {status, stdout, stderr} = compare(t, ({raw}) => {
        raw.find((row) => row.test === 'Q2').error = 'private connection details';
    });
    assert.equal(status, 0, stderr);
    assert.doesNotMatch(stdout, /private connection/);
    assert.match(stdout, /[Aa]fter Q2 #1: error/);
    assert.match(stdout, /Q2 .*final_ms.*80 \(70-100\)/);
});

test('does not compare partial results or let manual observations replace SQLly data', (t) => {
    const {status, stdout} = compare(t, ({raw, checks}) => {
        raw.find((r) => r.test === 'F3').rows_served = 99999;
        checks.reps[0].F3.rows_served = 100000;
        checks.reps[1].F3.accessible = 500;
        checks.reps[0].Q2.displayed = 501;
        raw.find((r) => r.test === 'Q2' && r.rep === 2).still_busy = true;
        raw.find((r) => r.test === 'E2').timed_out = true;
        checks.reps[1].E2 = false;
    });
    assert.notEqual(status, 0);
    assert.match(stdout, /[Aa]fter F3 #1/);
    assert.match(stdout, /[Aa]fter F3 #2/);
    assert.match(stdout, /[Aa]fter Q2 #1/);
    assert.match(stdout, /[Aa]fter Q2 #2/);
    assert.match(stdout, /[Aa]fter E2 #2/);
    assert.doesNotMatch(stdout, /After - before/);
});

test('rejects missing evidence even if unrelated screen pixels changed', (t) => {
    const {status, stdout} = compare(t, ({raw, checks}) => {
        for (const rep of checks.reps) {
            rep.G1.to = rep.G1.from;
            rep.G2.last = 500;
            delete rep.S1.usable_ms;
        }
        checks.reps[0].G3 = false;
        raw.find((row) => row.test === 'G3').copy_verified = true;
        raw.pop();
    });
    assert.notEqual(status, 0);
    for (const name of ['G1 #1', 'G2 #1', 'G3 #1', 'S1 #1', 'E2 #4']) {
        assert.ok(stdout.includes(name), name);
    }
});

test('rejects impossible observations instead of treating them as a successful trial', (t) => {
    const {status, stdout} = compare(t, ({checks, raw}) => {
        for (const rep of checks.reps) {
            rep.S1.profile = 'seeded';
            rep.S2.usable_ms = 1;
            rep.G1.to = '80';
            rep.F3.visible_ms = 1200;
            rep.Q2.visible_ms = -1;
        }
        for (const row of raw.filter((r) => r.test === 'G3')) delete row.clipboard_mb;
    });
    assert.notEqual(status, 0);
    for (const test of ['S1', 'S2', 'G1', 'G3', 'Q2', 'F3']) {
        assert.ok(stdout.includes(`${test} #1`), test);
    }
    assert.doesNotMatch(stdout, /After - before/);
});

test('identifies unreadable input without exposing JSON fragments or local paths', (t) => {
    const {status, stdout, stderr} = compare(t, (after) => {
        after.raw = '{"error":"private connection details"';
    });
    assert.notEqual(status, 0);
    assert.match(stderr, /After.*raw\.jsonl/);
    assert.doesNotMatch(stderr + stdout, /private connection|tabularis-compare-|file:\/\//);
});

test('refuses mixed environments, profile snapshots, workloads and duplicate repetitions', (t) => {
    for (const edit of [
        ({env}) => (env.server = 'PostgreSQL 16'),
        ({checks}) => (checks.plugin = '2.0.0'),
        ({checks}) => (checks.reps[1].S2.profile = 'f'.repeat(64)),
        ({raw}) => (raw.find((r) => r.test === 'Q2').rows_served = 5000),
        ({raw}) => (raw[0].version = raw[1].version.replace('1.1', '2.1')),
        ({raw}) => raw.forEach((r) => (r.version = `v1.1.0@${'1'.repeat(40)}`)),
        ({raw}) => raw.push(raw[0]),
    ]) {
        const {status, stdout, stderr} = compare(t, edit);
        assert.notEqual(status, 0);
        assert.doesNotMatch(stdout, /After - before/);
        assert.match(stderr, /incompatible|duplicate/i);
    }
});
