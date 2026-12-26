#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';

const metrics = {
    S1: ['window_ms', 'usable_ms', 'mem_peak_mb'],
    S2: ['window_ms', 'usable_ms', 'mem_peak_mb'],
    Q2: ['rows_served', 'displayed', 'wire_mb', 'visible_ms', 'final_ms', 'mem_peak_mb'],
    F3: ['rows_served', 'accessible', 'wire_mb', 'visible_ms', 'final_ms', 'mem_peak_mb'],
    R5: ['final_ms'],
    G1: ['frames'],
    G2: ['final_ms'],
    G3: ['final_ms'],
    E2: ['final_ms'],
};

const failures = ['error', 'invalid', 'skipped', 'timed_out', 'still_busy', 'no_visible_change'];
const windowPollMs = 50; // SQLly Session.wait_window polls separately from screen capture.
const positive = (n) => Number.isFinite(n) && n > 0;

function stop(message) {
    console.error(message);
    process.exit(1);
}

function requireMatch(condition, what) {
    if (!condition) stop(`Incompatible runs: ${what}`);
}

function check(row, observation, frameMs) {
    if (!row) return 'missing sample';
    const failure = failures.find((key) => row[key]);
    if (failure) return failure;
    if (row.test !== 'G3' && !positive(row.capture_ms)) return 'missing capture interval';

    // Never let a manual check overwrite a measured value.
    switch (row.test) {
        case 'S1':
        case 'S2':
            row.profile = observation?.profile;
            if (row.test === 'S1' && row.profile !== 'empty') return 'not an empty profile';
            if (
                row.test === 'S2' &&
                (typeof row.profile !== 'string' || !/^[0-9a-f]{64}$/.test(row.profile))
            )
                return 'missing seed';
            row.usable_ms = observation?.usable_ms;
            if (row.usable_ms + frameMs + windowPollMs < row.window_ms)
                return 'usable before window appeared';
            break;
        case 'Q2':
            if (
                row.tier !== '5k' ||
                !Number.isInteger(row.rows_served) ||
                row.rows_served < 500 ||
                row.rows_served > 5000
            )
                return 'unexpected fetch';
            row.displayed = observation?.displayed;
            if (row.displayed !== 500) return 'expected a 500-row page';
            row.visible_ms = observation?.visible_ms;
            break;
        case 'F3':
            if (row.tier !== '100k' || row.must_fetch !== 100000 || row.rows_served !== 100000)
                return 'incomplete fetch';
            row.accessible = observation?.accessible;
            if (row.accessible !== 100000) return 'incomplete grid';
            row.visible_ms = observation?.visible_ms;
            break;
        case 'G1':
            if (
                !Number.isInteger(observation?.from) ||
                !Number.isInteger(observation.to) ||
                observation.from < 1 ||
                observation.to <= observation.from ||
                observation.to > 100000
            )
                return 'no verified scroll';
            break;
        case 'G2':
            if (observation?.last !== 100000) return 'last row not verified';
            break;
        case 'G3':
            if (!positive(row.clipboard_mb) || observation !== true)
                return 'clipboard not verified';
            break;
        case 'R5':
        case 'E2':
            if (observation !== true) return 'not verified';
    }
    // The recorder and SQLly may observe the same paint on different ticks.
    if (
        (row.test === 'Q2' || row.test === 'F3') &&
        row.visible_ms > row.final_ms + row.capture_ms + frameMs
    )
        return 'first rows after settled result';
    return metrics[row.test].find((key) => !positive(row[key]));
}

function load(dir, label) {
    function read(file) {
        try {
            const text = readFileSync(join(dir, file), 'utf8').trim();
            return file.endsWith('.jsonl')
                ? text.split(/\r?\n/).map((line) => JSON.parse(line))
                : JSON.parse(text);
        } catch (error) {
            // Node's JSON errors can include parts of a connection string.
            if (!(error instanceof SyntaxError) && !error.code) throw error;
            stop(`${label} ${file}: ${error.code ?? 'invalid JSON'}`);
        }
    }
    const env = read('environment.json');
    const {reps, ...settings} = read('checks.json') ?? {};
    const raw = read('raw.jsonl');
    const version = raw[0]?.version;
    requireMatch(
        typeof version === 'string' && /^v\d+\.\d+\.\d+@[a-f0-9]{40}$/.test(version),
        'use release@commit labels',
    );
    requireMatch(
        env?.os === 'windows' &&
            env.container === false &&
            env.display === '1920x1080' &&
            env.memory_metric === 'private bytes' &&
            isDeepStrictEqual(env.caveats, []) &&
            typeof env.server === 'string' &&
            /^PostgreSQL \d+(\.\d+)*\b/.test(env.server) &&
            env.cpu &&
            env.os_version &&
            positive(env.ram_gb) &&
            positive(env.cores) &&
            /^[a-f0-9]{40}$/.test(env.benchmark),
        'expected the Windows PostgreSQL setup in the guide',
    );
    requireMatch(
        /^\d+(\.\d+)+(-[\w.-]+)?$/.test(settings.plugin) &&
            /^\d+(\.\d+)+$/.test(settings.webview2) &&
            typeof settings.settings === 'string' &&
            settings.settings.trim() &&
            positive(settings.frame_ms) &&
            Array.isArray(reps),
        'missing settings or checks',
    );

    const byRep = new Map();
    for (const row of raw) {
        requireMatch(
            row?.tool === 'tabularis' &&
                row.engine === 'postgres' &&
                row.version === version &&
                typeof row.test === 'string' &&
                Object.hasOwn(metrics, row.test),
            'unexpected tool, build, engine or test',
        );
        requireMatch(
            Number.isInteger(row.rep) && row.rep >= 1 && row.rep <= reps.length,
            'expected one checks entry per repetition',
        );
        const key = `${row.test} #${row.rep}`;
        requireMatch(!byRep.has(key), `duplicate ${key}`);
        byRep.set(key, row);
    }

    const samples = {};
    for (const test of Object.keys(metrics)) {
        samples[test] = [];
        for (const [index, rep] of reps.entries()) {
            const key = `${test} #${index + 1}`;
            const row = byRep.get(key);
            const problem = check(row, rep?.[test], settings.frame_ms);
            if (problem) console.log(`- ${label} ${key}: ${problem}`);
            else samples[test].push(row);
        }
        if (samples[test].length < 3) {
            console.log(`- ${label} ${test}: fewer than three valid samples`);
            process.exitCode = 1;
        }
    }
    return {version, env, settings, samples};
}

const round = (n) => Number(n.toFixed(4));

function summary(rows, key) {
    const values = rows.map((row) => row[key]).sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    const median = round(values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2);
    return {median, cell: `${median} (${values[0]}-${values.at(-1)}), n=${rows.length}`};
}

const [beforeDir, afterDir] = process.argv.slice(2);
if (!beforeDir || !afterDir)
    stop('Usage: node scripts/compare-windows-benchmarks.mjs BEFORE_DIR AFTER_DIR');
const before = load(beforeDir, 'Before');
const after = load(afterDir, 'After');
requireMatch(before.version.split('@')[1] !== after.version.split('@')[1], 'same commit');
requireMatch(isDeepStrictEqual(before.env, after.env), 'environment.json differs');
requireMatch(isDeepStrictEqual(before.settings, after.settings), 'app or capture settings differ');

if (!process.exitCode) {
    const rows = (test) => [...before.samples[test], ...after.samples[test]];
    requireMatch(new Set(rows('S2').map((s) => s.profile)).size === 1, 'different relaunch seeds');
    requireMatch(
        new Set(rows('Q2').map((s) => s.rows_served)).size === 1,
        'different page fetches',
    );

    console.log(`\n# Tabularis on Windows: ${before.version} vs ${after.version}\n`);
    const {env, settings} = before;
    const server = env.server.match(/^PostgreSQL [\d.]+/)[0];
    console.log(
        `SQLly ${env.benchmark}, ${server}, plugin ${settings.plugin}, WebView2 ${settings.webview2}.\n`,
    );
    console.log(
        '| Scenario / metric | Before, median (min-max) | After, median (min-max) | After - before |',
    );
    console.log('| --- | ---: | ---: | ---: |');
    for (const [test, keys] of Object.entries(metrics)) {
        const screenMs = Math.max(
            before.settings.frame_ms,
            ...rows(test).map((r) => r.capture_ms ?? 0),
        );
        for (const key of keys) {
            const step = key === 'window_ms' ? Math.max(screenMs, windowPollMs) : screenMs;
            const a = summary(before.samples[test], key);
            const b = summary(after.samples[test], key);
            const delta = round(b.median - a.median);
            const note =
                key.endsWith('_ms') && Math.abs(delta) <= step ? ` (inconclusive, ${step} ms)` : '';
            console.log(`| ${test} ${key} | ${a.cell} | ${b.cell} | ${delta}${note} |`);
        }
    }
}
