import type {PluginConfig} from '@/contexts/SettingsContext';
import type {PluginNodeRuntime} from '@/types/plugins';
import {resolvePluginConfig} from '@/utils/pluginConfig';

/** Starts every host error about a missing Node.js; mirrors the Rust constant. */
export const NODE_RUNTIME_ERROR = 'NODE_RUNTIME_UNAVAILABLE';

export type NodeRuntimePhase = 'downloading' | 'unpacking';

/** How far the Node.js a plugin waits for is. */
export interface NodeRuntimeProgress {
    phase: NodeRuntimePhase;
    version: string;
    downloadedBytes: number;
    /** Unknown when the server does not announce the size. */
    totalBytes: number | null;
}

/** Which Node.js runs a plugin: the best one there is, always our copy, or a given executable. */
export type NodeChoice = 'auto' | 'managed' | 'custom';

/** What a choice other than `custom` would run on now. */
export type NodeOutcome =
    | {kind: 'system' | 'managed'; version: string; path: string}
    | {kind: 'download'; version: string}
    | {kind: 'unavailable'};

export function isNodeRuntimeError(error: string): boolean {
    return error.includes(NODE_RUNTIME_ERROR);
}

/** The error as shown to the user, without the code that identifies it. */
export function withoutNodeRuntimeCode(error: string): string {
    return error.replace(`${NODE_RUNTIME_ERROR}: `, '');
}

export function nodeChoiceOf(config: PluginConfig | undefined): NodeChoice {
    if (config?.interpreter) return 'custom';
    return config?.managedNode ? 'managed' : 'auto';
}

/** Returns a copy of `config` with the choice applied. A blank executable means `auto`. */
export function withNodeChoice(
    config: PluginConfig | undefined,
    choice: NodeChoice,
    executable = '',
): PluginConfig {
    return {
        ...resolvePluginConfig(config, choice === 'custom' ? executable : ''),
        managedNode: choice === 'managed' || undefined,
    };
}

export function nodeOutcome(
    runtime: PluginNodeRuntime,
    choice: Exclude<NodeChoice, 'custom'>,
): NodeOutcome {
    if (choice === 'auto' && runtime.system) return {kind: 'system', ...runtime.system};
    if (runtime.managed) return {kind: 'managed', ...runtime.managed};
    if (runtime.downloadVersion) return {kind: 'download', version: runtime.downloadVersion};
    return {kind: 'unavailable'};
}

/** Whole percent downloaded, or `null` when it cannot be told. */
export function nodeRuntimePercent(progress: NodeRuntimeProgress): number | null {
    if (progress.phase !== 'downloading' || !progress.totalBytes) return null;
    return Math.min(100, Math.floor((progress.downloadedBytes / progress.totalBytes) * 100));
}
