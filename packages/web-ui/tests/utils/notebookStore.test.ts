import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import type {TypedCommandCaller} from '@/api/contract';
import type {NotebookState} from '@/types/notebook';
import {
    getNotebookState,
    setNotebookState,
    subscribeNotebookState,
    loadNotebook,
    createNotebook,
    createNotebookFromState,
    renameNotebook,
    deleteNotebook,
    evictFromCache,
    flushAllPendingSaves,
    flushSave,
    getNotebookTitle,
    setNotebookTitle,
    NOTEBOOKS_CHANGED_EVENT,
    _resetForTesting,
} from '@/utils/notebookStore';

const call = vi.fn();
const client = {call} as unknown as TypedCommandCaller;

const CONN = 'conn_1';

function makeState(content = 'SELECT 1'): NotebookState {
    return {
        cells: [{id: 'c1', type: 'sql', content}],
    };
}

/**
 * Notebooks persist per connection, so a save only happens once the store
 * knows the owning connection — established by loadNotebook/createNotebook in
 * the real lifecycle. Seed that association via a (mocked) load returning null.
 */
async function seedConnection(id: string) {
    call.mockResolvedValueOnce(null);
    await loadNotebook(id, CONN, client);
}

describe('notebookStore', () => {
    beforeEach(() => {
        _resetForTesting();
        vi.useFakeTimers();
        call.mockReset();
        call.mockResolvedValue(undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe('cache operations', () => {
        it('getNotebookState returns undefined for unknown ID', () => {
            expect(getNotebookState('unknown-id')).toBeUndefined();
        });

        it('setNotebookState stores state in cache', () => {
            const state = makeState();
            setNotebookState('test-1', state);
            expect(getNotebookState('test-1')).toBe(state);
        });
    });

    it('reports skipped flushes for a missing document or an unknown connection', async () => {
        await expect(flushSave('missing')).resolves.toBe(false);
        setNotebookState('orphan', makeState());
        await expect(flushSave('orphan')).resolves.toBe(false);
        expect(call).not.toHaveBeenCalled();

        await seedConnection('orphan');
        await expect(flushSave('orphan')).resolves.toBe(true);
        expect(call).toHaveBeenCalledExactlyOnceWith('save_notebook', expect.anything());
    });

    describe('debounced save', () => {
        it('does not save immediately on setNotebookState', () => {
            setNotebookState('debounce-1', makeState());
            expect(call).not.toHaveBeenCalledWith('save_notebook', expect.anything());
        });

        it('saves after debounce period', async () => {
            await seedConnection('debounce-2');
            setNotebookTitle('debounce-2', 'Test');
            setNotebookState('debounce-2', makeState());

            await vi.advanceTimersByTimeAsync(1500);

            expect(call).toHaveBeenCalledWith('save_notebook', {
                connectionId: CONN,
                notebookId: 'debounce-2',
                content: expect.any(String),
            });
        });

        it('resets timer on subsequent calls', async () => {
            await seedConnection('debounce-3');
            setNotebookTitle('debounce-3', 'Test');
            setNotebookState('debounce-3', makeState('SELECT 1'));

            await vi.advanceTimersByTimeAsync(1000);
            expect(call).not.toHaveBeenCalledWith('save_notebook', expect.anything());

            // Second call resets the timer
            setNotebookState('debounce-3', makeState('SELECT 2'));

            await vi.advanceTimersByTimeAsync(1000);
            // Still not saved (only 1000ms since last call)
            expect(call).not.toHaveBeenCalledWith('save_notebook', expect.anything());

            await vi.advanceTimersByTimeAsync(500);
            // Now 1500ms since last call — should save
            expect(call).toHaveBeenCalledWith('save_notebook', {
                connectionId: CONN,
                notebookId: 'debounce-3',
                content: expect.any(String),
            });
        });

        it('does not save when the connection is unknown', async () => {
            // No seeded connection — the store cannot build a path, so it skips.
            setNotebookTitle('orphan-1', 'Test');
            setNotebookState('orphan-1', makeState());

            await vi.advanceTimersByTimeAsync(1500);

            expect(call).not.toHaveBeenCalledWith('save_notebook', expect.anything());
        });
    });

    describe('loadNotebook', () => {
        it('loads from Tauri backend and caches', async () => {
            const fileContent = JSON.stringify({
                version: 2,
                title: 'Loaded',
                createdAt: '2026-01-01',
                cells: [{type: 'sql', content: 'SELECT 42'}],
            });
            call.mockResolvedValueOnce(fileContent);

            const state = await loadNotebook('load-1', CONN, client);

            expect(call).toHaveBeenCalledWith('load_notebook', {
                connectionId: CONN,
                notebookId: 'load-1',
            });
            expect(state.cells).toHaveLength(1);
            expect(state.cells[0].content).toBe('SELECT 42');
            expect(getNotebookState('load-1')).toBe(state);
            expect(getNotebookTitle('load-1')).toBe('Loaded');
        });

        it('returns cached state on second call', async () => {
            const state = makeState();
            setNotebookState('load-2', state);

            const result = await loadNotebook('load-2', CONN, client);
            expect(result).toBe(state);
            // Should NOT call invoke since it's cached
            expect(call).not.toHaveBeenCalledWith('load_notebook', expect.anything());
        });

        it.each(['old file', 'missing file'] as const)(
            'does not replace a newer load and edit with a late %s response',
            async (lateResponse) => {
                const notebookId = 'racing-loads';
                const file = (title: string, content: string) =>
                    JSON.stringify({version: 2, title, cells: [{type: 'sql', content}]});
                const slow = Promise.withResolvers<string | null>();
                const fast = Promise.withResolvers<string>();
                call.mockReturnValueOnce(slow.promise).mockReturnValueOnce(fast.promise);
                const oldLoad = loadNotebook(notebookId, CONN, client);
                await evictFromCache(notebookId);
                const reopened = loadNotebook(notebookId, CONN, client);
                expect(call).toHaveBeenCalledTimes(2);
                fast.resolve(file('Newer file', 'SELECT 2'));
                expect((await reopened).cells[0].content).toBe('SELECT 2');

                const edited = makeState('SELECT 3');
                setNotebookState(notebookId, edited);
                slow.resolve(lateResponse === 'old file' ? file('Old file', 'SELECT 1') : null);
                expect(await oldLoad).toBe(edited);
                expect(getNotebookState(notebookId)).toBe(edited);
                expect(getNotebookTitle(notebookId)).toBe('Newer file');
            },
        );

        it('keeps an older response out of the cache while the newer load is pending', async () => {
            const notebookId = 'superseded-load';
            const older = Promise.withResolvers<string | null>();
            const newer = Promise.withResolvers<string>();
            call.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
            const oldLoad = loadNotebook(notebookId, CONN, client);
            const newLoad = loadNotebook(notebookId, CONN, client);
            older.resolve(null);
            await Promise.resolve();
            expect(getNotebookState(notebookId)).toBeUndefined();

            newer.resolve(JSON.stringify({version: 2, title: 'Current', cells: makeState().cells}));
            expect(await oldLoad).toBe(await newLoad);
            expect(getNotebookTitle(notebookId)).toBe('Current');
        });

        it('creates default state when file not found', async () => {
            call.mockResolvedValueOnce(null);

            const state = await loadNotebook('load-3', CONN, client);
            expect(state.cells).toHaveLength(1);
            expect(state.cells[0].type).toBe('sql');
            expect(state.cells[0].content).toBe('');
        });
    });

    describe('createNotebook', () => {
        it('generates unique ID and saves to disk', async () => {
            const {notebookId, state} = await createNotebook('New Notebook', CONN, client);

            expect(notebookId).toMatch(/^nb_/);
            expect(state.cells).toHaveLength(1);
            expect(getNotebookState(notebookId)).toBe(state);
            expect(getNotebookTitle(notebookId)).toBe('New Notebook');
            expect(call).toHaveBeenCalledWith('create_notebook', {
                connectionId: CONN,
                notebookId,
                content: expect.any(String),
            });
        });
    });

    describe('createNotebookFromState', () => {
        it('saves existing state as new file', async () => {
            const state = makeState('SELECT * FROM orders');
            const {notebookId} = await createNotebookFromState('Migrated', state, CONN, client);

            expect(notebookId).toMatch(/^nb_/);
            expect(getNotebookState(notebookId)).toBe(state);
            expect(getNotebookTitle(notebookId)).toBe('Migrated');
            expect(call).toHaveBeenCalledWith('create_notebook', {
                connectionId: CONN,
                notebookId,
                content: expect.stringContaining('SELECT * FROM orders'),
            });
        });
    });

    describe('deleteNotebook', () => {
        it('deletes after queued writes so a late save cannot recreate the file', async () => {
            const id = 'delete-after-save';
            await seedConnection(id);
            const held = Promise.withResolvers<void>();
            call.mockReturnValueOnce(held.promise);
            setNotebookState(id, makeState('SELECT 1'));
            const first = flushAllPendingSaves();
            setNotebookState(id, makeState('SELECT 2'));
            const second = flushAllPendingSaves();
            const deletion = deleteNotebook(id, CONN, client);
            expect(call).not.toHaveBeenCalledWith('delete_notebook', expect.anything());
            held.resolve();
            await Promise.all([first, second, deletion]);
            expect(call.mock.calls.map(([command]) => command)).toEqual([
                'load_notebook',
                'save_notebook',
                'save_notebook',
                'delete_notebook',
            ]);
        });

        it('prevents reopen and late saves until deletion finishes, only for the deleted notebook', async () => {
            const id = 'deleting';
            await seedConnection(id);
            await seedConnection('other');
            const saving = Promise.withResolvers<void>();
            const removing = Promise.withResolvers<void>();
            const deleteStarted = Promise.withResolvers<void>();
            call.mockClear().mockImplementation(async (cmd, args) => {
                if (args.notebookId !== id) return;
                if (cmd === 'save_notebook') await saving.promise;
                if (cmd === 'delete_notebook') {
                    deleteStarted.resolve();
                    await removing.promise;
                }
            });
            setNotebookState(id, makeState('SELECT 1'));
            await vi.advanceTimersByTimeAsync(1500);
            const deleting = deleteNotebook(id, CONN, client);
            await expect(loadNotebook(id, CONN, client)).rejects.toThrow();
            setNotebookState(id, makeState('SELECT 2'));
            setNotebookState('other', makeState('SELECT 3'));
            await vi.advanceTimersByTimeAsync(1500);
            expect(call).toHaveBeenCalledWith('save_notebook', {
                connectionId: CONN,
                notebookId: 'other',
                content: expect.stringContaining('SELECT 3'),
            });
            saving.resolve();
            await deleteStarted.promise;
            await expect(loadNotebook(id, CONN, client)).rejects.toThrow();
            setNotebookState(id, makeState('SELECT 4'));
            await evictFromCache(id);
            removing.resolve();
            await deleting;
            await vi.runAllTimersAsync();
            expect(getNotebookState(id)).toBeUndefined();
            expect(
                call.mock.calls.filter(([, args]) => args.notebookId === id).map(([cmd]) => cmd),
            ).toEqual(['save_notebook', 'delete_notebook']);
        });

        it('keeps the document editable and persists its latest edit if deletion fails', async () => {
            const id = 'delete-failed';
            await seedConnection(id);
            const removing = Promise.withResolvers<void>();
            call.mockReturnValueOnce(removing.promise);
            const deleting = deleteNotebook(id, CONN, client);
            const edit = makeState('SELECT 42');
            setNotebookState(id, edit);
            await vi.advanceTimersByTimeAsync(1500);
            const failure = expect(deleting).rejects.toThrow('disk busy');
            removing.reject(new Error('disk busy'));
            await failure;
            await vi.advanceTimersByTimeAsync(1500);
            expect(call).toHaveBeenLastCalledWith('save_notebook', {
                connectionId: CONN,
                notebookId: id,
                content: expect.stringContaining('SELECT 42'),
            });
            expect(await loadNotebook(id, CONN, client)).toBe(edit);
        });

        it('evicts from cache and deletes file', async () => {
            setNotebookState('del-1', makeState());
            setNotebookTitle('del-1', 'To Delete');

            await deleteNotebook('del-1', CONN, client);

            expect(getNotebookState('del-1')).toBeUndefined();
            expect(getNotebookTitle('del-1')).toBeUndefined();
            expect(call).toHaveBeenCalledWith('delete_notebook', {
                connectionId: CONN,
                notebookId: 'del-1',
            });
        });
    });

    describe('renameNotebook', () => {
        it('rewrites the file via save when the notebook is open (cached)', async () => {
            await seedConnection('ren-1');
            setNotebookState('ren-1', makeState());

            await renameNotebook('ren-1', CONN, 'Renamed Open', client);

            // Open notebooks flush the full file with the new title (no rename cmd).
            expect(call).toHaveBeenCalledWith('save_notebook', {
                connectionId: CONN,
                notebookId: 'ren-1',
                content: expect.stringContaining('Renamed Open'),
            });
            expect(call).not.toHaveBeenCalledWith('rename_notebook', expect.anything());
            expect(getNotebookTitle('ren-1')).toBe('Renamed Open');
        });

        it('patches the file via rename_notebook when not open', async () => {
            await renameNotebook('ren-2', CONN, 'Renamed Closed', client);

            expect(call).toHaveBeenCalledWith('rename_notebook', {
                connectionId: CONN,
                notebookId: 'ren-2',
                title: 'Renamed Closed',
            });
        });
    });

    describe('evictFromCache', () => {
        it('keeps the reopened view and writes its edit after the closing save', async () => {
            const id = 'reopen';
            await seedConnection(id);
            setNotebookState(id, makeState('SELECT 42'));
            const slow = Promise.withResolvers<void>();
            const saved: string[] = [];
            call.mockImplementation(async (_command, args) => {
                const sql = JSON.parse(args.content).cells[0].content;
                if (sql === 'SELECT 42') await slow.promise;
                saved.push(sql);
            });
            const closing = evictFromCache(id);
            const unsubscribe = subscribeNotebookState(id, () => {});
            setNotebookState(id, makeState('SELECT 99'));
            await vi.advanceTimersByTimeAsync(1500);
            slow.resolve();
            await closing;
            await flushAllPendingSaves();
            expect(saved).toEqual(['SELECT 42', 'SELECT 99']);
            expect(getNotebookState(id)).toEqual(makeState('SELECT 99'));
            unsubscribe();
        });

        it('only lets the newest close evict, even when the older save fails', async () => {
            const id = 'close-reopen-close';
            await seedConnection(id);
            const oldSave = Promise.withResolvers<void>();
            const newSave = Promise.withResolvers<void>();
            call.mockReturnValueOnce(oldSave.promise).mockReturnValueOnce(newSave.promise);
            const first = evictFromCache(id);
            await loadNotebook(id, CONN, client);
            const edit = makeState('SELECT 99');
            setNotebookState(id, edit);
            const last = evictFromCache(id);
            expect(call.mock.calls.filter(([cmd]) => cmd === 'save_notebook')).toHaveLength(1);
            const failed = expect(first).rejects.toThrow('save failed');
            oldSave.reject(new Error('save failed'));
            await failed;
            expect(getNotebookState(id)).toBe(edit);
            newSave.resolve();
            await last;
            expect(getNotebookState(id)).toBeUndefined();
            expect(call).toHaveBeenLastCalledWith('save_notebook', {
                connectionId: CONN,
                notebookId: id,
                content: expect.stringContaining('SELECT 99'),
            });
        });

        it('flushes pending save before evicting', async () => {
            await seedConnection('evict-1');
            setNotebookTitle('evict-1', 'Test');
            setNotebookState('evict-1', makeState());

            // There's a pending save timer
            await evictFromCache('evict-1');

            // Should have flushed the save
            expect(call).toHaveBeenCalledWith('save_notebook', {
                connectionId: CONN,
                notebookId: 'evict-1',
                content: expect.any(String),
            });
            expect(getNotebookState('evict-1')).toBeUndefined();
        });
    });

    describe('flushAllPendingSaves', () => {
        it('retries a rejected manual flush after recovery without a new edit', async () => {
            const id = 'retry';
            await seedConnection(id);
            setNotebookState(id, makeState('SELECT 11'));
            call.mockRejectedValueOnce(new Error('offline'));
            await expect(flushSave(id)).rejects.toThrow('offline');
            call.mockClear();
            await vi.advanceTimersByTimeAsync(1500);
            expect(call).toHaveBeenCalledExactlyOnceWith(
                'save_notebook',
                expect.objectContaining({
                    notebookId: id,
                    content: expect.stringContaining('SELECT 11'),
                }),
            );
            await flushAllPendingSaves();
            expect(call).toHaveBeenCalledOnce();
        });

        it('retains the dirty edit for shutdown when the autosave retry also fails', async () => {
            const id = 'retry-offline';
            await seedConnection(id);
            setNotebookState(id, makeState('SELECT 23'));
            call.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(
                new Error('offline'),
            );
            await expect(flushSave(id)).rejects.toThrow('offline');
            await vi.advanceTimersByTimeAsync(6000);
            expect(call.mock.calls.filter(([cmd]) => cmd === 'save_notebook')).toHaveLength(2);
            call.mockClear();
            await flushAllPendingSaves();
            expect(call).toHaveBeenCalledExactlyOnceWith(
                'save_notebook',
                expect.objectContaining({
                    content: expect.stringContaining('SELECT 23'),
                }),
            );
        });

        it('keeps an edit pending when two overlapping manual saves both fail', async () => {
            const id = 'retry-queued';
            await seedConnection(id);
            setNotebookState(id, makeState('SELECT 24'));
            call.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(
                new Error('offline'),
            );
            const writes = await Promise.allSettled([flushSave(id), flushSave(id)]);
            expect(writes.map((write) => write.status)).toEqual(['rejected', 'rejected']);
            call.mockClear();
            await flushAllPendingSaves();
            expect(call).toHaveBeenCalledExactlyOnceWith(
                'save_notebook',
                expect.objectContaining({
                    content: expect.stringContaining('SELECT 24'),
                }),
            );
        });

        it('keeps newer edits on a failed flush and never retries a deleted notebook', async () => {
            const id = 'retry-latest';
            await seedConnection(id);
            setNotebookState(id, makeState('SELECT 11'));
            const slow = Promise.withResolvers<void>();
            call.mockReturnValueOnce(slow.promise);
            const first = flushSave(id);
            setNotebookState(id, makeState('SELECT 22'));
            slow.reject(new Error('offline'));
            await expect(first).rejects.toThrow('offline');
            await flushAllPendingSaves();
            expect(call).toHaveBeenLastCalledWith(
                'save_notebook',
                expect.objectContaining({
                    content: expect.stringContaining('SELECT 22'),
                }),
            );
            setNotebookState(id, makeState('SELECT 33'));
            call.mockRejectedValueOnce(new Error('offline'));
            await expect(flushSave(id)).rejects.toThrow('offline');
            await deleteNotebook(id, CONN, client);
            call.mockClear();
            await vi.advanceTimersByTimeAsync(3000);
            await flushAllPendingSaves();
            expect(call).not.toHaveBeenCalled();
            expect(getNotebookState(id)).toBeUndefined();
        });

        it('flushes all pending timers', async () => {
            await seedConnection('flush-1');
            await seedConnection('flush-2');
            setNotebookTitle('flush-1', 'A');
            setNotebookTitle('flush-2', 'B');
            setNotebookState('flush-1', makeState('SELECT 1'));
            setNotebookState('flush-2', makeState('SELECT 2'));

            await flushAllPendingSaves();

            const saveCalls = call.mock.calls.filter(([cmd]) => cmd === 'save_notebook');
            expect(saveCalls).toHaveLength(2);
        });
    });

    describe('change notifications', () => {
        it('emits NOTEBOOKS_CHANGED_EVENT on create', async () => {
            const handler = vi.fn();
            window.addEventListener(NOTEBOOKS_CHANGED_EVENT, handler);
            await createNotebook('Notify Create', CONN, client);
            window.removeEventListener(NOTEBOOKS_CHANGED_EVENT, handler);
            expect(handler).toHaveBeenCalledTimes(1);
        });

        it('emits NOTEBOOKS_CHANGED_EVENT on delete', async () => {
            const handler = vi.fn();
            window.addEventListener(NOTEBOOKS_CHANGED_EVENT, handler);
            await deleteNotebook('notify-del', CONN, client);
            window.removeEventListener(NOTEBOOKS_CHANGED_EVENT, handler);
            expect(handler).toHaveBeenCalledTimes(1);
        });

        it('emits NOTEBOOKS_CHANGED_EVENT on rename', async () => {
            const handler = vi.fn();
            window.addEventListener(NOTEBOOKS_CHANGED_EVENT, handler);
            await renameNotebook('notify-ren', CONN, 'X', client);
            window.removeEventListener(NOTEBOOKS_CHANGED_EVENT, handler);
            expect(handler).toHaveBeenCalledTimes(1);
        });
    });

    describe('title management', () => {
        it('stores and retrieves titles', () => {
            setNotebookTitle('title-1', 'My Title');
            expect(getNotebookTitle('title-1')).toBe('My Title');
        });

        it('schedules save on title change', async () => {
            await seedConnection('title-2');
            setNotebookState('title-2', makeState());
            setNotebookTitle('title-2', 'Updated Title');

            await vi.advanceTimersByTimeAsync(1500);

            expect(call).toHaveBeenCalledWith('save_notebook', {
                connectionId: CONN,
                notebookId: 'title-2',
                content: expect.stringContaining('Updated Title'),
            });
        });
    });
});
