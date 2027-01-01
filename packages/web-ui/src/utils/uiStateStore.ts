import type {TabularisClient} from '@/api/client';
import type {UiStateSetOutcome} from '@/api/contract';

/**
 * UI state shared by every host (desktop windows and browser sessions).
 *
 * Values live in the backend SQLite store (`get_ui_state` / `set_ui_state`),
 * so a sidebar width chosen on the desktop is also used in the browser. This
 * module keeps an in-memory copy so components can read synchronously.
 */
export interface UiStateKeyDefinition<T> {
    key: string;
    /** Converts the value an older version kept in localStorage. */
    parseLegacy: (raw: string) => T | undefined;
    /**
     * Mirror the value in localStorage so the first paint uses it before the
     * backend answers. Only layout values need this: a sidebar that starts at
     * the default width and then snaps to the saved one is a visible jump.
     */
    firstPaintCache?: boolean;
    /**
     * For keys written with `update`. A change notification or a write result
     * is only a sign that the key changed: the store reads the key again and
     * shows what the backend holds. Notifications from several writers can
     * arrive out of commit order, and a write result can arrive after a newer
     * notification, so neither is safe to show as is. Other keys apply a
     * notification's value directly.
     */
    reconcileOnChange?: boolean;
}

const parseWidth = (raw: string): number | undefined => {
    const parsed = Number.parseInt(raw, 10);
    return Number.isNaN(parsed) ? undefined : parsed;
};

const parseTrue = (raw: string): boolean | undefined => (raw === 'true' ? true : undefined);

export const UI_STATE_KEYS = {
    sidebarWidth: {
        key: 'tabularis_sidebar_width',
        parseLegacy: parseWidth,
        firstPaintCache: true,
    },
    rowEditorSidebarWidth: {
        key: 'tabularis_row_editor_sidebar_width',
        parseLegacy: parseWidth,
        firstPaintCache: true,
    },
    valuePanelWidth: {
        key: 'tabularis_value_panel_width',
        parseLegacy: parseWidth,
    },
    lastSeenVersion: {
        key: 'tabularis_last_seen_version',
        parseLegacy: (raw: string) => (raw ? raw : undefined),
    },
    supportPromptDismissed: {
        key: 'tabularis_support_prompt_dismissed',
        parseLegacy: parseTrue,
    },
    holidayHintSeen: {
        key: 'tabularis:holiday-2026-hint-seen',
        parseLegacy: parseTrue,
    },
    discordCalloutDismissed: {
        key: 'tabularis:discord-callout-v2-dismissed',
        parseLegacy: parseTrue,
    },
    // Pinned explorer tables and views of every connection (see utils/explorerPins).
    explorerPins: {
        key: 'tabularis:explorer-pins',
        parseLegacy: (): undefined => undefined,
    },
    // Conditional formatting rules of every table (see utils/conditionalFormatting).
    gridFormatRules: {
        key: 'tabularis:grid-format-rules',
        parseLegacy: (): undefined => undefined,
    },
    // Expanded explorer tree nodes of every connection (see utils/explorerExpansion).
    // Cached for the first paint so the tree does not open with a visible jump.
    explorerExpanded: {
        key: 'tabularis:explorer-expanded',
        parseLegacy: (): undefined => undefined,
        firstPaintCache: true,
    },
    // Height of the SQL editor above the results panel, in pixels.
    editorPanelHeight: {
        key: 'tabularis:editor-panel-height',
        parseLegacy: (): undefined => undefined,
        firstPaintCache: true,
    },
    // Grid or list layout of the connections page (see utils/connectionsViewMode).
    connectionsViewMode: {
        key: 'tabularis:connections-view-mode',
        parseLegacy: (): undefined => undefined,
        firstPaintCache: true,
    },
    // Column order of the Visual EXPLAIN table view, `#` excluded.
    explainTableColumns: {
        key: 'tabularis:explain-table-columns',
        parseLegacy: (): undefined => undefined,
    },
    tableLayouts: {
        key: 'tabularis:table-layouts',
        parseLegacy: (): undefined => undefined,
    },
    // Saved structured filter presets of every table (see utils/filterPresets).
    filterPresets: {
        key: 'tabularis:filter-presets',
        parseLegacy: (): undefined => undefined,
        reconcileOnChange: true,
    },
} satisfies Record<string, UiStateKeyDefinition<unknown>>;

const DEFINITIONS: UiStateKeyDefinition<unknown>[] = Object.values(UI_STATE_KEYS);

/** One localStorage entry holds every first-paint value. */
export const UI_STATE_CACHE_KEY = 'tabularis:ui-state-cache';

interface SetOptions {
    /** Coalesce rapid writes (e.g. while dragging a resize handle). */
    debounceMs?: number;
}

type Listener = () => void;

/** Attempts `update` makes before it gives up on a value that keeps changing. */
export const UI_STATE_UPDATE_ATTEMPTS = 3;

/**
 * `applied`: written. `unchanged`: the change asked to write nothing.
 * `conflict`: other writers changed the value on every attempt.
 */
export type UiStateUpdateResult = 'applied' | 'unchanged' | 'conflict';

/** JSON with object keys sorted, so equal values compare equal as text. */
function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, item: unknown) =>
        item && typeof item === 'object' && !Array.isArray(item)
            ? Object.fromEntries(
                  Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
                      a < b ? -1 : a > b ? 1 : 0,
                  ),
              )
            : item,
    );
}

/**
 * Whether the backend values were read: `failed` when the read did not succeed,
 * in which case the store holds local values only.
 */
export type UiStateLoadStatus = 'loading' | 'loaded' | 'failed';

function safeStorage(): Storage | null {
    try {
        return typeof window === 'undefined' ? null : window.localStorage;
    } catch {
        return null;
    }
}

export class UiStateStore {
    private readonly values = new Map<string, unknown>();
    private readonly listeners = new Set<Listener>();
    private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly pending = new Map<string, unknown>();
    /** Keys changed locally since the current load started. */
    private readonly dirty = new Set<string>();
    /**
     * Per key, values the last `update` built on (canonical JSON). A change
     * notification carrying one of them is most likely an older write announced
     * late, and applying it would undo the update in memory. It may also be a newer
     * write that happens to repeat an old value, so such a notification is not
     * dropped either: the store reads the key again and shows what is stored.
     */
    private readonly superseded = new Map<string, Set<string>>();
    /** Per key, how often the in-memory value changed; guards late re-reads. */
    private readonly revisions = new Map<string, number>();
    /** Keys whose definition sets `reconcileOnChange`. */
    private readonly reconciled: Set<string>;
    /** Per reconciled key, the read now running, if any. */
    private readonly runningReads = new Map<string, Promise<void>>();
    /** Per reconciled key, the read queued behind it; a later request joins it. */
    private readonly queuedReads = new Map<string, Promise<void>>();
    /** Per key, how often `set` or `commit` changed it locally; guards reads. */
    private readonly localEdits = new Map<string, number>();
    private readonly definitions: UiStateKeyDefinition<unknown>[];
    private client: TabularisClient | null = null;
    private ready = false;
    private loadStatus: UiStateLoadStatus = 'loading';
    private readonly reconciledKeysRead = new Set<string>();
    private generation = 0;

    constructor(definitions: UiStateKeyDefinition<unknown>[] = DEFINITIONS) {
        this.definitions = definitions;
        this.reconciled = new Set(
            definitions.filter((definition) => definition.reconcileOnChange).map(({key}) => key),
        );
        this.readFirstPaintCache();
    }

    get<T>(key: string, fallback: T): T {
        return this.values.has(key) ? (this.values.get(key) as T) : fallback;
    }

    /** True once the backend values were loaded or the load failed. */
    isReady(): boolean {
        return this.ready;
    }

    /**
     * Unlike `isReady`, tells a failed load apart. A value written while it is not
     * `loaded` can replace a stored one this store never saw.
     */
    getLoadStatus(key?: string): UiStateLoadStatus {
        if (key !== undefined && this.reconciledKeysRead.has(key)) return 'loaded';
        return this.loadStatus;
    }

    subscribe(listener: Listener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    /** Updates immediately and writes to the backend in the background. */
    set(key: string, value: unknown, options: SetOptions = {}): void {
        if (Object.is(this.values.get(key), value)) return;
        this.dirty.add(key);
        this.countLocalEdit(key);
        this.applyLocal(key, value);
        const existing = this.timers.get(key);
        if (existing) clearTimeout(existing);
        this.timers.delete(key);
        if (options.debounceMs && options.debounceMs > 0) {
            this.pending.set(key, value);
            this.timers.set(
                key,
                setTimeout(() => {
                    this.timers.delete(key);
                    this.pending.delete(key);
                    void this.write(key, value).catch(logWriteFailure(key));
                }, options.debounceMs),
            );
            return;
        }
        this.pending.delete(key);
        void this.write(key, value).catch(logWriteFailure(key));
    }

    /** Writes to the backend first and only then updates subscribers. */
    async commit(key: string, value: unknown): Promise<void> {
        await this.write(key, value);
        this.dirty.add(key);
        this.countLocalEdit(key);
        this.applyLocal(key, value);
    }

    /**
     * Read-modify-write straight against the backend, safe across windows and
     * processes. Reads the stored value (not the in-memory copy), passes it to
     * `change` and writes the result only if the stored value is still the one
     * read. When another writer got there first, `change` runs again on the value
     * that writer stored, up to `UI_STATE_UPDATE_ATTEMPTS` times. `change` returns
     * the new value, or `undefined` to write nothing. Once written, the value is
     * also applied in memory. Rejects when the backend cannot be reached.
     */
    async update(key: string, change: (current: unknown) => unknown): Promise<UiStateUpdateResult> {
        const client = this.client;
        if (!client) throw new Error('UI state is not connected to a backend');
        const generation = this.generation;
        const bases = new Set<string>();
        this.superseded.delete(key);
        const entries = await client.call('get_ui_state', {keys: [key]});
        let current: unknown = entries[key] ?? null;
        for (let attempt = 1; ; attempt += 1) {
            const next = change(current);
            if (next === undefined || next === null) return 'unchanged';
            bases.add(canonicalJson(current));
            const outcome: UiStateSetOutcome | null = await client.call('set_ui_state', {
                key,
                value: next,
                expected: {value: current},
            });
            if (!outcome) throw new Error('The backend ignored the expected UI state value');
            const live = generation === this.generation;
            const reconciled = this.reconciled.has(key);
            if (outcome.applied) {
                if (live) {
                    if (!reconciled) this.superseded.set(key, bases);
                    this.dirty.add(key);
                    this.applyLocal(key, next);
                    // A newer write may already have been announced; show what is stored.
                    if (reconciled) await this.reconcile(key);
                }
                return 'applied';
            }
            current = outcome.current ?? null;
            if (reconciled) {
                // `current` may already be older than a notification shown meanwhile.
                if (attempt >= UI_STATE_UPDATE_ATTEMPTS) {
                    if (live) await this.reconcile(key);
                    return 'conflict';
                }
                continue;
            }
            // Show what the other writer stored, whatever happens next.
            if (live && !this.timers.has(key)) this.applyLocal(key, current);
            if (attempt >= UI_STATE_UPDATE_ATTEMPTS) return 'conflict';
        }
    }

    /** Forgets every value and the attached client, then re-reads the cache. */
    reset(): void {
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        this.pending.clear();
        this.dirty.clear();
        this.superseded.clear();
        this.reconciledKeysRead.clear();
        this.values.clear();
        this.client = null;
        this.ready = false;
        this.loadStatus = 'loading';
        this.generation += 1;
        this.readFirstPaintCache();
        this.notify();
    }

    /** Sends debounced writes now (e.g. before the page unloads). */
    flush(): void {
        for (const [key, timer] of this.timers) {
            clearTimeout(timer);
            const value = this.pending.get(key);
            this.pending.delete(key);
            void this.write(key, value).catch(logWriteFailure(key));
        }
        this.timers.clear();
    }

    /**
     * Loads the shared values, migrates values older versions kept in
     * localStorage and follows changes made by other windows or sessions.
     */
    attach(client: TabularisClient): () => void {
        const generation = ++this.generation;
        this.client = client;
        this.dirty.clear();
        this.reconciledKeysRead.clear();
        this.loadStatus = 'loading';
        this.notify();
        let unsubscribe: (() => void) | undefined;
        let disposed = false;

        void client
            .subscribe('ui-state://changed', ({key, value}) => {
                if (generation !== this.generation) return;
                if (this.timers.has(key)) return; // a newer local write is on its way
                if (this.reconciled.has(key)) {
                    void this.reconcile(key);
                    return;
                }
                if (this.superseded.get(key)?.has(canonicalJson(value))) {
                    void this.reread(client, key, generation);
                    return;
                }
                this.applyLocal(key, value);
            })
            .then((stop) => {
                if (disposed) stop();
                else unsubscribe = stop;
            })
            .catch((error: unknown) => {
                console.warn('Failed to follow shared UI state changes:', error);
            });

        void this.load(client, generation);

        return () => {
            disposed = true;
            unsubscribe?.();
            this.flush();
            if (generation === this.generation) this.client = null;
        };
    }

    private async load(client: TabularisClient, generation: number): Promise<void> {
        const keys = this.definitions.map((definition) => definition.key);
        let remote: Readonly<Record<string, unknown>> | null = null;
        try {
            remote = await client.call('get_ui_state', {keys});
        } catch (error) {
            console.warn('Failed to load shared UI state; using local values:', error);
        }
        if (generation !== this.generation) return;

        const storage = safeStorage();
        for (const definition of this.definitions) {
            const {key} = definition;
            if (this.dirty.has(key) || this.reconciledKeysRead.has(key)) continue;
            const remoteValue = remote?.[key];
            if (remoteValue !== undefined && remoteValue !== null) {
                this.applyLocal(key, remoteValue);
                removeLegacy(storage, key);
                continue;
            }
            if (!remote) continue;
            // The backend has no value yet: migrate the one this host already had.
            const legacy = readLegacy(storage, definition);
            const local = legacy !== undefined ? legacy : this.values.get(key);
            if (local === undefined) continue;
            this.applyLocal(key, local);
            try {
                await client.call('set_ui_state', {key, value: local});
                removeLegacy(storage, key);
            } catch (error) {
                console.warn(`Failed to migrate UI state "${key}":`, error);
            }
        }

        this.ready = true;
        this.loadStatus = remote ? 'loaded' : 'failed';
        this.notify();
    }

    /**
     * Shows the stored value of `key`, unless the in-memory value changed while
     * reading (that change is at least as new as what was read).
     */
    private async reread(client: TabularisClient, key: string, generation: number) {
        const revision = this.revisions.get(key) ?? 0;
        try {
            const entries = await client.call('get_ui_state', {keys: [key]});
            if (generation !== this.generation || this.timers.has(key)) return;
            if ((this.revisions.get(key) ?? 0) !== revision) return;
            this.applyLocal(key, entries[key] ?? null);
        } catch (error) {
            console.warn(`Failed to re-read UI state "${key}":`, error);
        }
    }

    /**
     * Reads `key` again and shows the stored value. At most one read runs per key
     * and at most one waits behind it: a request made while one waits joins it,
     * since that read has not started and will see every change so far. A read
     * that finishes while another waits is dropped, so the newest read always
     * wins. A read that overlapped a local edit is dropped too: the edit's own
     * notification asks for a fresh one. Resolves once the queued read is done.
     */
    private reconcile(key: string): Promise<void> {
        const queued = this.queuedReads.get(key);
        if (queued) return queued;
        const running = this.runningReads.get(key) ?? Promise.resolve();
        const next: Promise<void> = running.then(() => {
            if (this.queuedReads.get(key) === next) this.queuedReads.delete(key);
            const read = this.readAndShow(key);
            this.runningReads.set(key, read);
            return read.finally(() => {
                if (this.runningReads.get(key) === read) this.runningReads.delete(key);
            });
        });
        this.queuedReads.set(key, next);
        return next;
    }

    private async readAndShow(key: string): Promise<void> {
        const client = this.client;
        if (!client) return;
        const generation = this.generation;
        const edits = this.localEdits.get(key) ?? 0;
        try {
            const entries = await client.call('get_ui_state', {keys: [key]});
            if (generation !== this.generation) return;
            if (this.queuedReads.has(key)) return; // a newer read follows
            if (this.timers.has(key) || (this.localEdits.get(key) ?? 0) !== edits) return;
            this.reconciledKeysRead.add(key);
            this.applyLocal(key, entries[key] ?? null);
        } catch (error) {
            console.warn(`Failed to re-read UI state "${key}":`, error);
        }
    }

    private countLocalEdit(key: string): void {
        this.localEdits.set(key, (this.localEdits.get(key) ?? 0) + 1);
    }

    private async write(key: string, value: unknown): Promise<void> {
        const client = this.client;
        if (!client) return;
        if (value === undefined || value === null) {
            await client.call('delete_ui_state', {key});
        } else {
            await client.call('set_ui_state', {key, value});
        }
    }

    private applyLocal(key: string, value: unknown): void {
        this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
        if (value === undefined || value === null) this.values.delete(key);
        else this.values.set(key, value);
        this.writeFirstPaintCache();
        this.notify();
    }

    private notify(): void {
        for (const listener of [...this.listeners]) listener();
    }

    private readFirstPaintCache(): void {
        const storage = safeStorage();
        if (!storage) return;
        let cached: Record<string, unknown> = {};
        try {
            const raw = storage.getItem(UI_STATE_CACHE_KEY);
            if (raw) cached = JSON.parse(raw) as Record<string, unknown>;
        } catch {
            cached = {};
        }
        for (const definition of this.definitions) {
            if (!definition.firstPaintCache) continue;
            const value = cached[definition.key] ?? readLegacy(storage, definition);
            if (value !== undefined) this.values.set(definition.key, value);
        }
    }

    private writeFirstPaintCache(): void {
        const storage = safeStorage();
        if (!storage) return;
        const cached: Record<string, unknown> = {};
        for (const definition of this.definitions) {
            if (definition.firstPaintCache && this.values.has(definition.key)) {
                cached[definition.key] = this.values.get(definition.key);
            }
        }
        try {
            storage.setItem(UI_STATE_CACHE_KEY, JSON.stringify(cached));
        } catch {
            // The cache only avoids a layout jump; the backend keeps the value.
        }
    }
}

function readLegacy(storage: Storage | null, definition: UiStateKeyDefinition<unknown>): unknown {
    if (!storage) return undefined;
    try {
        const raw = storage.getItem(definition.key);
        return raw === null ? undefined : definition.parseLegacy(raw);
    } catch {
        return undefined;
    }
}

function removeLegacy(storage: Storage | null, key: string): void {
    try {
        storage?.removeItem(key);
    } catch {
        // Harmless: the backend value wins on every later start.
    }
}

function logWriteFailure(key: string) {
    return (error: unknown) => {
        console.warn(`Failed to save UI state "${key}":`, error);
    };
}

export const uiStateStore = new UiStateStore();
