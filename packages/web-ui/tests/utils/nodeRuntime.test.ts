import {describe, expect, it} from 'vitest';
import type {PluginNodeRuntime} from '@/types/plugins';
import {
    isNodeRuntimeError,
    nodeChoiceOf,
    nodeOutcome,
    nodeRuntimePercent,
    withNodeChoice,
    withoutNodeRuntimeCode,
} from '@/utils/nodeRuntime';

describe('node runtime errors', () => {
    it('recognizes the code of the host and hides it from the user', () => {
        const error = 'Error: NODE_RUNTIME_UNAVAILABLE: Could not download Node.js. Try again.';
        expect(isNodeRuntimeError(error)).toBe(true);
        expect(withoutNodeRuntimeCode(error)).toBe('Error: Could not download Node.js. Try again.');
    });

    it('leaves other errors alone', () => {
        expect(isNodeRuntimeError('Checksum mismatch')).toBe(false);
        expect(withoutNodeRuntimeCode('Checksum mismatch')).toBe('Checksum mismatch');
    });
});

describe('node choice', () => {
    it('reads the choice from the plugin config', () => {
        expect(nodeChoiceOf(undefined)).toBe('auto');
        expect(nodeChoiceOf({})).toBe('auto');
        expect(nodeChoiceOf({managedNode: true})).toBe('managed');
        // The host runs a chosen executable whatever else is set.
        expect(nodeChoiceOf({interpreter: '/opt/node', managedNode: true})).toBe('custom');
    });

    it('keeps only what the new choice needs and the rest of the config', () => {
        const config = {interpreter: '/opt/node', callTimeoutSeconds: 5};
        expect(withNodeChoice(config, 'managed', '/opt/node')).toEqual({
            interpreter: undefined,
            managedNode: true,
            callTimeoutSeconds: 5,
        });
        expect(withNodeChoice({managedNode: true}, 'custom', ' /opt/node ')).toEqual({
            interpreter: '/opt/node',
            managedNode: undefined,
        });
        expect(nodeChoiceOf(withNodeChoice(config, 'auto', '/opt/node'))).toBe('auto');
        expect(nodeChoiceOf(withNodeChoice(config, 'custom', '  '))).toBe('auto');
    });
});

describe('nodeOutcome', () => {
    const system = {version: '22.3.0', path: '/usr/bin/node'};
    const managed = {version: '24.1.0', path: '/data/node'};
    const runtime = (over: Partial<PluginNodeRuntime> = {}): PluginNodeRuntime => ({
        minVersion: '22.0.0',
        system,
        managed,
        downloadVersion: '24.1.0',
        ...over,
    });

    it('prefers the system copy unless the managed one was chosen', () => {
        expect(nodeOutcome(runtime(), 'auto')).toEqual({kind: 'system', ...system});
        expect(nodeOutcome(runtime(), 'managed')).toEqual({kind: 'managed', ...managed});
    });

    it('announces a download, or that there is nothing to download', () => {
        const none = {system: null, managed: null};
        expect(nodeOutcome(runtime(none), 'auto')).toEqual({kind: 'download', version: '24.1.0'});
        expect(nodeOutcome(runtime({...none, downloadVersion: null}), 'auto')).toEqual({
            kind: 'unavailable',
        });
    });
});

describe('nodeRuntimePercent', () => {
    const progress = {phase: 'downloading' as const, version: '24.1.0', downloadedBytes: 50};

    it('is known only while downloading something of a known size', () => {
        expect(nodeRuntimePercent({...progress, totalBytes: 200})).toBe(25);
        expect(nodeRuntimePercent({...progress, totalBytes: 40})).toBe(100);
        expect(nodeRuntimePercent({...progress, totalBytes: null})).toBeNull();
        expect(nodeRuntimePercent({...progress, phase: 'unpacking', totalBytes: 200})).toBeNull();
    });
});
