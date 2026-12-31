import {connectFrame, pluginFrameUrl} from '@/plugins/sandbox/connectFrame';
import type {RpcPort} from '@/plugins/sandbox/rpc';
import {API_VERSION} from '@/pluginApiVersion';
import {isPluginApiCompatible} from '@/utils/pluginApiCompatibility';
import {
    isDecorationSlot,
    type ColumnDecorationContext,
    type ColumnDecorationSlotName,
    type DecorationResult,
    type DecorationSlotName,
    type TableDecorationContext,
} from '@/types/pluginDecorations';
import type {PluginManifest, UIExtensionManifestEntry} from '@/types/plugins';

type ContinueLoading = () => boolean;
type RegistryListener = () => void;

const DECORATION_LOAD_TIMEOUT_MS = 15_000;
const DECORATION_RESOLVE_TIMEOUT_MS = 1_500;
const MAX_CACHE_ENTRIES = 2_000;
const MAX_SECONDARY_TEXT_LENGTH = 120;
const MAX_BADGE_LENGTH = 24;
const MAX_TOOLTIP_LENGTH = 500;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F]+/g;

export const EMPTY_DECORATIONS: ReadonlyMap<string, DecorationResult> = new Map();
export const EMPTY_TABLE_DECORATIONS: ReadonlyMap<string, DecorationResult> = EMPTY_DECORATIONS;

interface DecorationDescriptor {
    slot: DecorationSlotName;
}

interface SandboxSession {
    frame: HTMLIFrameElement;
    rpc: RpcPort;
    refCount: number;
    close: () => void;
}

interface RegisteredDecorationProvider {
    id: string;
    pluginId: string;
    slot: DecorationSlotName;
    driver?: string;
    order: number;
    session: SandboxSession;
}

export interface TableDecorationScope {
    connectionId: string;
    driver: string;
    database?: string | null;
    schema?: string | null;
}

export interface TableDecorationInput {
    name: string;
    comment?: string | null;
}

export interface ColumnDecorationScope {
    connectionId: string;
    driver: string;
    database?: string | null;
    schema?: string | null;
    tableName: string;
}

export interface ColumnDecorationInput {
    name: string;
    data_type: string;
    is_pk: boolean;
    is_nullable: boolean;
    comment?: string | null;
}

const providersById = new Map<string, RegisteredDecorationProvider>();
const decorationCache = new Map<string, DecorationResult | null>();
const registryListeners = new Set<RegistryListener>();
let nextProviderSeq = 0;
let registryRevision = 0;

function notifyRegistryChanged(): void {
    registryRevision += 1;
    decorationCache.clear();
    for (const listener of registryListeners) {
        listener();
    }
}

export function getDecorationRegistryRevision(): number {
    return registryRevision;
}

export function subscribeDecorationRegistry(listener: RegistryListener): () => void {
    registryListeners.add(listener);
    return () => {
        registryListeners.delete(listener);
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function isDecorationDescriptor(value: unknown): value is DecorationDescriptor {
    return isRecord(value) && typeof value.slot === 'string' && isDecorationSlot(value.slot);
}

function sanitizeText(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== 'string') return undefined;
    const cleaned = value.replace(CONTROL_CHARS, ' ').trim();
    if (cleaned.length === 0) return undefined;
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}

function isDecorationResolvedEntry(value: unknown): value is {ok: true; value: unknown} {
    return isRecord(value) && value.ok === true && 'value' in value;
}

export function sanitizeDecorationResult(value: unknown): DecorationResult | null {
    if (!isRecord(value)) return null;
    const secondaryText = sanitizeText(value.secondaryText, MAX_SECONDARY_TEXT_LENGTH);
    const badge = sanitizeText(value.badge, MAX_BADGE_LENGTH);
    const tooltip = sanitizeText(value.tooltip, MAX_TOOLTIP_LENGTH);
    if (!secondaryText && !badge && !tooltip) return null;
    return {
        ...(secondaryText ? {secondaryText} : {}),
        ...(badge ? {badge} : {}),
        ...(tooltip ? {tooltip} : {}),
    };
}

function matchingProviders(
    slot: DecorationSlotName,
    driver: string,
): RegisteredDecorationProvider[] {
    const matches: RegisteredDecorationProvider[] = [];
    for (const provider of providersById.values()) {
        if (provider.slot !== slot) continue;
        if (provider.driver && provider.driver !== driver) continue;
        matches.push(provider);
    }
    return matches.sort((a, b) => a.order - b.order);
}

export function hasTableDecorationProviders(driver: string): boolean {
    return matchingProviders('explorer.table.decoration', driver).length > 0;
}

export function hasColumnDecorationProviders(
    slot: ColumnDecorationSlotName,
    driver: string,
): boolean {
    return matchingProviders(slot, driver).length > 0;
}

function tableCacheKey(scope: TableDecorationScope, table: TableDecorationInput): string {
    return JSON.stringify([
        registryRevision,
        'explorer.table.decoration',
        scope.connectionId,
        scope.driver,
        scope.database ?? null,
        scope.schema ?? null,
        table.name,
        table.comment ?? null,
    ]);
}

function columnCacheKey(
    slot: ColumnDecorationSlotName,
    scope: ColumnDecorationScope,
    column: ColumnDecorationInput,
): string {
    return JSON.stringify([
        registryRevision,
        slot,
        scope.connectionId,
        scope.driver,
        scope.database ?? null,
        scope.schema ?? null,
        scope.tableName,
        column.name,
        column.data_type,
        column.is_pk,
        column.is_nullable,
        column.comment ?? null,
    ]);
}

function setBoundedCacheEntry(key: string, value: DecorationResult | null): void {
    if (decorationCache.has(key)) {
        decorationCache.delete(key);
    } else if (decorationCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = decorationCache.keys().next().value;
        if (oldestKey !== undefined) {
            decorationCache.delete(oldestKey);
        }
    }
    decorationCache.set(key, value);
}

function callWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = window.setTimeout(() => {
            reject(new Error('Plugin decoration request timed out'));
        }, timeoutMs);
        promise.then(
            (value) => {
                window.clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                window.clearTimeout(timer);
                reject(error);
            },
        );
    });
}

async function createSandboxSession(
    pluginId: string,
    modulePath: string,
    shouldContinue: ContinueLoading,
): Promise<{session: SandboxSession; descriptors: DecorationDescriptor[]}> {
    const frame = document.createElement('iframe');
    frame.title = `Decoration provider ${pluginId}`;
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.display = 'none';
    frame.src = await pluginFrameUrl(pluginId, modulePath, 'decoration');
    if (!shouldContinue()) throw new DOMException('Plugin loading cancelled', 'AbortError');
    document.body.append(frame);

    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), DECORATION_LOAD_TIMEOUT_MS);
    const cancellationPoll = window.setInterval(() => {
        if (!shouldContinue()) controller.abort();
    }, 50);
    let rpc: RpcPort | undefined;
    try {
        rpc = await connectFrame(frame, {}, controller.signal);
        if (!shouldContinue()) throw new DOMException('Plugin loading cancelled', 'AbortError');
        const raw = await rpc.call('decoration.load', [modulePath], DECORATION_LOAD_TIMEOUT_MS);
        if (!Array.isArray(raw) || !raw.every(isDecorationDescriptor)) {
            throw new Error('Plugin decoration bundle returned invalid metadata');
        }
        const session: SandboxSession = {
            frame,
            rpc,
            refCount: 0,
            close: () => {
                rpc?.close();
                frame.remove();
            },
        };
        return {session, descriptors: raw};
    } catch (error) {
        rpc?.close();
        frame.remove();
        throw error;
    } finally {
        window.clearTimeout(timeout);
        window.clearInterval(cancellationPoll);
    }
}

/**
 * Load and register declarative decoration providers declared in `manifest.ui_extensions`.
 * Bundles run only in hidden sandboxed guest frames; only sanitized plain data crosses back.
 */
export async function loadPluginDecorations(
    manifest: PluginManifest,
    shouldContinue: ContinueLoading = () => true,
): Promise<string[]> {
    if (!manifest.ui_extensions?.length) return [];

    const validEntries: UIExtensionManifestEntry[] = [];
    const entriesByModule = new Map<string, UIExtensionManifestEntry[]>();
    for (const entry of manifest.ui_extensions) {
        if (!isDecorationSlot(entry.slot)) continue;
        if (!isNonEmptyString(entry.module)) {
            console.warn(
                `[PluginDecoration] Plugin "${manifest.id}" has an invalid decoration entry. Skipping.`,
            );
            continue;
        }
        if (!isPluginApiCompatible(API_VERSION, entry.api_version)) {
            console.warn(
                `[PluginDecoration] Plugin "${manifest.id}" requires incompatible plugin API ${entry.api_version ?? 'unknown'}; host is ${API_VERSION}. Skipping.`,
            );
            continue;
        }
        validEntries.push(entry);
        const list = entriesByModule.get(entry.module) ?? [];
        list.push(entry);
        entriesByModule.set(entry.module, list);
    }

    if (validEntries.length === 0) return [];

    const descriptorsByModule = new Map<string, DecorationDescriptor[]>();
    const sessionByModule = new Map<string, SandboxSession>();
    for (const modulePath of entriesByModule.keys()) {
        if (!shouldContinue()) break;
        try {
            const {session, descriptors} = await createSandboxSession(
                manifest.id,
                modulePath,
                shouldContinue,
            );
            if (!shouldContinue()) {
                session.close();
                break;
            }
            descriptorsByModule.set(modulePath, descriptors);
            sessionByModule.set(modulePath, session);
        } catch (error) {
            console.error(
                `[PluginDecoration] Failed to load module "${modulePath}" for plugin "${manifest.id}":`,
                error,
            );
        }
    }

    const registeredIds: string[] = [];
    for (const entry of validEntries) {
        if (!shouldContinue()) break;
        if (!isDecorationSlot(entry.slot)) continue;

        const descriptors = descriptorsByModule.get(entry.module);
        const session = sessionByModule.get(entry.module);
        if (!descriptors || !session) continue;

        const matches = descriptors.filter((descriptor) => descriptor.slot === entry.slot);
        if (matches.length !== 1) {
            console.warn(
                `[PluginDecoration] Plugin "${manifest.id}" module "${entry.module}" must export exactly one provider for slot "${entry.slot}". Skipping.`,
            );
            continue;
        }

        const id = `${manifest.id}:${entry.slot}:${++nextProviderSeq}`;
        session.refCount += 1;
        providersById.set(id, {
            id,
            pluginId: manifest.id,
            slot: entry.slot,
            driver: entry.driver,
            order: entry.order ?? 100,
            session,
        });
        registeredIds.push(id);
    }

    for (const [modulePath, session] of sessionByModule) {
        if (session.refCount === 0) session.close();
        sessionByModule.delete(modulePath);
    }

    if (registeredIds.length > 0) {
        notifyRegistryChanged();
    }

    return registeredIds;
}

/** Unregister decoration providers and close the hidden guest frames that serve them. */
export function disposePluginDecorations(ids: Iterable<string>): void {
    const sessionsToClose = new Set<SandboxSession>();
    let removedAny = false;
    for (const id of ids) {
        const provider = providersById.get(id);
        if (!provider) continue;
        providersById.delete(id);
        removedAny = true;
        provider.session.refCount -= 1;
        if (provider.session.refCount <= 0) {
            sessionsToClose.add(provider.session);
        }
    }
    for (const session of sessionsToClose) {
        session.close();
    }
    if (removedAny) {
        notifyRegistryChanged();
    }
}

async function resolveDecorationsForSlot<TItem extends {name: string}, TContext>(
    slot: DecorationSlotName,
    driver: string,
    items: readonly TItem[],
    cacheKeyFor: (item: TItem) => string,
    contextFor: (item: TItem) => TContext,
    options?: {timeoutMs?: number; signal?: AbortSignal},
): Promise<ReadonlyMap<string, DecorationResult>> {
    if (items.length === 0) return EMPTY_DECORATIONS;
    const providers = matchingProviders(slot, driver);
    if (providers.length === 0) return EMPTY_DECORATIONS;

    const revisionAtStart = registryRevision;
    const result = new Map<string, DecorationResult>();
    const missing: TItem[] = [];

    for (const item of items) {
        const key = cacheKeyFor(item);
        if (decorationCache.has(key)) {
            const cached = decorationCache.get(key);
            if (cached) result.set(item.name, cached);
        } else {
            missing.push(item);
        }
    }

    if (missing.length === 0) {
        return result.size > 0 ? result : EMPTY_DECORATIONS;
    }

    const timeoutMs = options?.timeoutMs ?? DECORATION_RESOLVE_TIMEOUT_MS;
    const resolvedMissing = new Map<string, DecorationResult>();
    const failedItems = new Set<string>();

    for (const provider of providers) {
        if (options?.signal?.aborted || registryRevision !== revisionAtStart) {
            return EMPTY_DECORATIONS;
        }
        const pending = missing.filter((item) => !resolvedMissing.has(item.name));
        if (pending.length === 0) break;

        const contexts: TContext[] = pending.map(contextFor);

        try {
            const raw = await callWithTimeout(
                provider.session.rpc.call('decoration.resolve', [slot, contexts], timeoutMs),
                timeoutMs,
            );
            if (!Array.isArray(raw)) {
                for (const item of pending) failedItems.add(item.name);
                continue;
            }
            for (let index = 0; index < pending.length; index += 1) {
                const entry = raw[index];
                if (!isDecorationResolvedEntry(entry)) {
                    failedItems.add(pending[index].name);
                    continue;
                }
                const sanitized = sanitizeDecorationResult(entry.value);
                if (sanitized) {
                    resolvedMissing.set(pending[index].name, sanitized);
                }
            }
        } catch (error) {
            for (const item of pending) failedItems.add(item.name);
            console.warn(
                `[PluginDecoration] Provider "${provider.pluginId}" failed for ${slot}:`,
                error,
            );
        }
    }

    if (options?.signal?.aborted || registryRevision !== revisionAtStart) {
        return EMPTY_DECORATIONS;
    }

    for (const item of missing) {
        const decoration = resolvedMissing.get(item.name) ?? null;
        if (decoration) {
            result.set(item.name, decoration);
        }
        if (!failedItems.has(item.name)) {
            setBoundedCacheEntry(cacheKeyFor(item), decoration);
        }
    }

    return result.size > 0 ? result : EMPTY_DECORATIONS;
}

/**
 * Resolve `explorer.table.decoration` for a list of tables in a single batched RPC per provider.
 * Returns at most one decoration per table (first non-null result in provider order).
 */
export async function resolveTableDecorations(
    scope: TableDecorationScope,
    tables: readonly TableDecorationInput[],
    options?: {timeoutMs?: number; signal?: AbortSignal},
): Promise<ReadonlyMap<string, DecorationResult>> {
    return resolveDecorationsForSlot<TableDecorationInput, TableDecorationContext>(
        'explorer.table.decoration',
        scope.driver,
        tables,
        (table) => tableCacheKey(scope, table),
        (table) => ({
            connectionId: scope.connectionId,
            driver: scope.driver,
            schema: scope.schema ?? null,
            database: scope.database ?? null,
            table: {
                name: table.name,
                comment: table.comment ?? null,
            },
        }),
        options,
    );
}

/**
 * Resolve `explorer.column.decoration` or `data-grid.column-header.decoration`
 * for a list of columns in a single batched RPC per provider.
 * Returns at most one decoration per column (first non-null result in provider order).
 */
export async function resolveColumnDecorations(
    slot: ColumnDecorationSlotName,
    scope: ColumnDecorationScope,
    columns: readonly ColumnDecorationInput[],
    options?: {timeoutMs?: number; signal?: AbortSignal},
): Promise<ReadonlyMap<string, DecorationResult>> {
    return resolveDecorationsForSlot<ColumnDecorationInput, ColumnDecorationContext>(
        slot,
        scope.driver,
        columns,
        (column) => columnCacheKey(slot, scope, column),
        (column) => ({
            connectionId: scope.connectionId,
            driver: scope.driver,
            schema: scope.schema ?? null,
            database: scope.database ?? null,
            tableName: scope.tableName,
            column: {
                name: column.name,
                data_type: column.data_type,
                is_pk: column.is_pk,
                is_nullable: column.is_nullable,
                comment: column.comment ?? null,
            },
        }),
        options,
    );
}
