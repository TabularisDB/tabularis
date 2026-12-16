import {vi} from 'vitest';
import type {TabularisClient} from '@/api/client';
import type {UiStateExpectation, UiStateSetOutcome} from '@/api/contract';

type ChangeHandler = (payload: {key: string; value: unknown}) => void;

interface SetRequest {
    key: string;
    value: unknown;
    expected?: UiStateExpectation;
}

const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, item: unknown) =>
        item && typeof item === 'object' && !Array.isArray(item)
            ? Object.fromEntries(
                  Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
                      a < b ? -1 : a > b ? 1 : 0,
                  ),
              )
            : item,
    );

/**
 * One in-memory UI state backend shared by several stores, like the SQLite file
 * every window and process uses. `set_ui_state` with `expected` compares and
 * writes in one synchronous step, as the backend's transaction does.
 *
 * - `holdWrites`: every write waits for `release()`, so a test can keep several
 *   in flight. The comparison happens when the write lands.
 * - `holdEvents`: change notifications queue up until `deliverEvents()`, so a
 *   test can deliver them late.
 * - `holdReads(true)`: from then on every read takes its snapshot at once but
 *   answers only on `releaseRead()`, so a test can keep several in flight.
 */
export function sharedUiStateBackend({
    holdWrites = false,
    holdEvents = false,
    failReads = false,
}: {holdWrites?: boolean; holdEvents?: boolean; failReads?: boolean} = {}) {
    const data: Record<string, unknown> = {};
    const handlers = new Set<ChangeHandler>();
    const heldWrites: (() => void)[] = [];
    const heldEvents: {key: string; value: unknown}[] = [];
    const outcomes: UiStateSetOutcome[] = [];
    const heldReads: (() => void)[] = [];
    let readsHeld = false;
    let afterLanding: (() => void) | undefined;

    const announce = (key: string, value: unknown) => {
        if (holdEvents) heldEvents.push({key, value});
        else for (const handler of [...handlers]) handler({key, value});
    };

    const write = ({key, value, expected}: SetRequest): UiStateSetOutcome | null => {
        if (expected === undefined) {
            data[key] = value;
            announce(key, value);
            return null;
        }
        const current = key in data ? data[key] : null;
        if (canonical(current) !== canonical(expected.value)) {
            const conflict = {applied: false, current} as const;
            outcomes.push(conflict);
            return conflict;
        }
        data[key] = value;
        outcomes.push({applied: true});
        announce(key, value);
        return {applied: true};
    };

    const client = () => {
        const call = vi.fn(async (command: string, request: unknown) => {
            if (command === 'get_ui_state') {
                if (failReads) throw new Error('offline');
                const {keys} = (request ?? {}) as {keys?: string[]};
                const snapshot = Object.fromEntries(
                    Object.entries(data).filter(([key]) => !keys || keys.includes(key)),
                );
                if (readsHeld) await new Promise<void>((resolve) => heldReads.push(resolve));
                return snapshot;
            }
            if (command === 'set_ui_state') {
                if (holdWrites) await new Promise<void>((resolve) => heldWrites.push(resolve));
                const outcome = write(request as SetRequest);
                const landed = afterLanding;
                afterLanding = undefined;
                landed?.();
                return outcome;
            }
            if (command === 'delete_ui_state') {
                const {key} = request as {key: string};
                delete data[key];
                announce(key, null);
            }
            return null;
        });
        const subscribe = vi.fn(async (_event: string, handler: ChangeHandler) => {
            handlers.add(handler);
            return () => handlers.delete(handler);
        });
        return {call, subscribe} as unknown as TabularisClient & {
            call: typeof call;
            subscribe: typeof subscribe;
        };
    };

    return {
        data,
        client,
        heldWrites,
        outcomes,
        /** Lets the oldest held write land. */
        release: () => heldWrites.shift()?.(),
        /**
         * Lets the oldest held write land, then runs `next` at once, before the
         * writer sees its result (e.g. another window writing on top).
         */
        releaseThen: (next: () => void) => {
            afterLanding = next;
            heldWrites.shift()?.();
        },
        /** Delivers the queued change notifications, oldest first, or in `order`. */
        deliverEvents: (order?: number[]) => {
            const queued = heldEvents.splice(0);
            for (const index of order ?? queued.map((_, i) => i)) {
                const event = queued[index];
                for (const handler of [...handlers]) handler(event);
            }
        },
        heldEvents,
        heldReads,
        holdReads: (on: boolean) => {
            readsHeld = on;
        },
        /** Lets the oldest held read answer with the snapshot it took. */
        releaseRead: () => heldReads.shift()?.(),
        /** Sends a change notification no write caused, e.g. a late one for an old value. */
        announce: (key: string, value: unknown) => {
            for (const handler of [...handlers]) handler({key, value});
        },
    };
}
