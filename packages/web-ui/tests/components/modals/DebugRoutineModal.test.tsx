import {StrictMode} from 'react';
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ValueRow} from '@/components/modals/routineDebug/Inspector';
import {DebugRoutineModal} from '@/components/modals/DebugRoutineModal';
import type {DebugCommand, DebugSnapshot} from '@/types/routineDebug';

vi.unmock('lucide-react');

const {call, guard, clientState} = vi.hoisted(() => {
    const call = vi.fn();
    return {call, guard: vi.fn(), clientState: {current: {call}}};
});
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => clientState.current}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeCapabilities: {sql_dialect: 'oracle'}}),
}));
vi.mock('@/hooks/useProductionGuard', () => ({useProductionGuard: () => guard}));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: (key: string) => key})}));

const target = {
    database: 'FREEPDB1',
    schema: 'APP',
    name: 'TEST',
    routine_type: 'PROCEDURE',
    identity_args: '1',
};
const preview = {
    kind: 'preview',
    version: 1,
    preview_id: 'preview',
    target,
    arguments: [],
    source: {state: 'unavailable', reason: 'No source'},
    warnings: ['May commit'],
};

describe('routine debugger execution safety', () => {
    it('allows an explicit close after cleanup cannot be confirmed', async () => {
        const onClose = vi.fn();
        render(
            <DebugRoutineModal
                connectionId="oracle"
                routine={{name: 'TEST', routine_type: 'PROCEDURE'}}
                schema="APP"
                database="FREEPDB1"
                onClose={onClose}
            />,
        );
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'routineDebug.preview'})).toBeEnabled(),
        );
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.preview'}));
        await screen.findByText('May commit');
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.start'}));
        const close = await screen.findByRole('button', {name: 'routineDebug.closeUnconfirmed'});
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.click(close);
        expect(onClose).toHaveBeenCalledOnce();
        expect(
            call.mock.calls.filter(([, request]) => request.command?.action === 'start'),
        ).toHaveLength(1);
    });
    beforeEach(() => {
        clientState.current = {call};
        call.mockReset();
        guard.mockReset();
        guard.mockResolvedValue(true);
        call.mockImplementation(async (method: string, request: {command?: {action: string}}) => {
            if (method === 'get_routine_parameters') return [];
            if (request.command?.action === 'preview') return preview;
            throw new Error('native connection lost');
        });
    });
    afterEach(cleanup);

    it.each([false, true])(
        'stops a late preview after close (replace client: %s)',
        async (replaceClient) => {
            let resolvePreview!: (value: typeof preview) => void;
            const pendingPreview = new Promise<typeof preview>((resolve) => {
                resolvePreview = resolve;
            });
            call.mockImplementation((method: string) =>
                method === 'get_routine_parameters' ? Promise.resolve([]) : pendingPreview,
            );
            const onClose = vi.fn();
            const modal = (connectionId: string) => (
                <StrictMode>
                    <DebugRoutineModal
                        connectionId={connectionId}
                        routine={{name: 'TEST', routine_type: 'PROCEDURE'}}
                        schema="APP"
                        database="FREEPDB1"
                        onClose={onClose}
                    />
                </StrictMode>
            );
            const {rerender, unmount} = render(modal('oracle'));
            await waitFor(() =>
                expect(screen.getByRole('button', {name: 'routineDebug.preview'})).toBeEnabled(),
            );
            fireEvent.click(screen.getByRole('button', {name: 'routineDebug.preview'}));
            const latestCall = replaceClient ? vi.fn().mockResolvedValue([]) : call;
            if (replaceClient) {
                clientState.current = {call: latestCall};
                rerender(modal('other-connection'));
            }
            fireEvent.click(screen.getByRole('button', {name: 'common.close'}));
            expect(onClose).toHaveBeenCalledOnce();
            unmount();
            expect(
                latestCall.mock.calls.filter(([, request]) => request.command?.action === 'stop'),
            ).toHaveLength(0);
            await act(async () => resolvePreview(preview));
            expect(latestCall).toHaveBeenCalledWith('routine_debug', {
                connectionId: 'oracle',
                version: 1,
                command: {action: 'stop', session_id: 'preview'},
            });
            expect(
                latestCall.mock.calls.filter(([, request]) => request.command?.action === 'stop'),
            ).toHaveLength(1);
            if (replaceClient)
                expect(
                    call.mock.calls.filter(([, request]) => request.command?.action === 'stop'),
                ).toHaveLength(0);
        },
    );

    it('requires preview and explicit start, retaining stop after an uncertain start', async () => {
        render(
            <DebugRoutineModal
                connectionId="oracle"
                routine={{name: 'TEST', routine_type: 'PROCEDURE', identity_args: '1'}}
                schema="APP"
                database="FREEPDB1"
                onClose={vi.fn()}
            />,
        );
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'routineDebug.preview'})).toBeEnabled(),
        );
        expect(call).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('button', {name: 'routineDebug.start'})).toBeNull();
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.preview'}));
        await screen.findByText('May commit');
        expect(
            call.mock.calls.filter(([, request]) => request.command?.action === 'start'),
        ).toHaveLength(0);
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.start'}));
        await screen.findByRole('alert');
        expect(guard).toHaveBeenCalledWith('oracle');
        expect(screen.getByRole('button', {name: 'routineDebug.start'})).toBeDisabled();
        expect(screen.getByRole('button', {name: 'routineDebug.stop'})).toBeEnabled();
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.status'}));
        await waitFor(() =>
            expect(
                call.mock.calls.filter(([, request]) => request.command?.action === 'status'),
            ).toHaveLength(1),
        );
        expect(
            call.mock.calls.filter(([, request]) => request.command?.action === 'start'),
        ).toHaveLength(1);
    });

    it('preserves production cancellation without sending start', async () => {
        guard.mockResolvedValue(false);
        render(
            <DebugRoutineModal
                connectionId="oracle"
                routine={{name: 'TEST', routine_type: 'PROCEDURE'}}
                schema="APP"
                database="FREEPDB1"
                onClose={vi.fn()}
            />,
        );
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'routineDebug.preview'})).toBeEnabled(),
        );
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.preview'}));
        await screen.findByText('May commit');
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.start'}));
        await waitFor(() => expect(guard).toHaveBeenCalled());
        expect(
            call.mock.calls.filter(([, request]) => request.command?.action === 'start'),
        ).toHaveLength(0);
    });

    it('keeps a live session on client replacement and uses the latest client on unmount', async () => {
        const modal = (
            <DebugRoutineModal
                connectionId="oracle"
                routine={{name: 'TEST', routine_type: 'PROCEDURE'}}
                schema="APP"
                database="FREEPDB1"
                onClose={vi.fn()}
            />
        );
        const {rerender, unmount} = render(modal);
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'routineDebug.preview'})).toBeEnabled(),
        );
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.preview'}));
        await screen.findByText('May commit');
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.start'}));
        await screen.findByRole('alert');
        const latestCall = vi.fn(call.getMockImplementation());
        clientState.current = {call: latestCall};
        rerender(
            <DebugRoutineModal
                connectionId="oracle"
                routine={{name: 'TEST', routine_type: 'PROCEDURE'}}
                schema="APP"
                database="FREEPDB1"
                onClose={vi.fn()}
            />,
        );
        await waitFor(() =>
            expect(latestCall).toHaveBeenCalledWith('get_routine_parameters', expect.anything()),
        );
        expect(
            call.mock.calls.filter(([, request]) => request.command?.action === 'stop'),
        ).toHaveLength(0);
        expect(
            latestCall.mock.calls.filter(([, request]) => request.command?.action === 'stop'),
        ).toHaveLength(0);
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.status'}));
        await waitFor(() =>
            expect(latestCall).toHaveBeenCalledWith(
                'routine_debug',
                expect.objectContaining({command: {action: 'status', session_id: 'preview'}}),
            ),
        );
        unmount();
        expect(
            latestCall.mock.calls.filter(([, request]) => request.command?.action === 'stop'),
        ).toHaveLength(1);
    });

    it.each([
        [null, 'NULL'],
        ['NULL', '"NULL"'],
        ['', '""'],
        ["''", '"\'\'"'],
    ])('displays %j as %s in the inspector', (value, expected) => {
        render(
            <dl>
                <ValueRow name="X" data={{state: 'available', value}} />
            </dl>,
        );
        expect(screen.getByRole('definition').textContent).toBe(expected);
    });

    it('previews named input parameters and preserves explicit SQL NULL', async () => {
        call.mockImplementation(async (method: string, {command}) => {
            if (method === 'get_routine_parameters')
                return [
                    {ordinal_position: 1, name: 'P_ID', mode: 'IN', data_type: 'NUMBER'},
                    {ordinal_position: 2, name: 'P_RESULT', mode: 'OUT', data_type: 'VARCHAR2'},
                ];
            return {...preview, arguments: command.arguments};
        });
        render(
            <DebugRoutineModal
                connectionId="oracle"
                routine={target}
                schema="APP"
                database="FREEPDB1"
                onClose={vi.fn()}
            />,
        );
        const input = await screen.findByRole('textbox', {name: /P_ID/});
        expect(screen.queryByText('P_RESULT')).toBeNull();
        fireEvent.click(screen.getByRole('checkbox', {name: /P_ID/}));
        expect(input).toBeDisabled();
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.preview'}));
        await screen.findByText('May commit');
        expect(screen.getByRole('term')).toHaveTextContent('P_ID');
        expect(screen.getByRole('definition')).toHaveTextContent('NULL');
        expect(call).toHaveBeenLastCalledWith(
            'routine_debug',
            expect.objectContaining({
                command: expect.objectContaining({arguments: [{position: 1, value: null}]}),
            }),
        );
    });

    it('keeps the active line distinct from breakpoints and inspects a paused frame', async () => {
        const location = {source_id: 'demo', line: 2};
        const other = {source_id: 'other', line: 2};
        const missing = {state: 'unavailable', reason: 'Not read'} as const;
        let snapshot: DebugSnapshot = {
            session_id: 'preview',
            revision: 1,
            execution: 'paused',
            transaction: 'open',
            resources: 'held',
            source: {
                state: 'available',
                value: {source_id: 'demo', text: "BEGIN\r\n  X := q'[it's -- text]';\r\nEND;\r\n"},
            },
            stop: {state: 'available', value: location},
            breakpoints: {state: 'available', value: [location, other]},
            stack: {
                state: 'available',
                value: [{frame_id: 'f1', name: 'APP.TEST', location: missing}],
            },
            variables: missing,
            outputs: missing,
            error: null,
        };
        call.mockImplementation(async (method: string, {command}: {command: DebugCommand}) => {
            if (method === 'get_routine_parameters') return [];
            if (command.action === 'preview') return {...preview, source: snapshot.source};
            if (command.action === 'set_breakpoints')
                snapshot = {
                    ...snapshot,
                    revision: snapshot.revision + 1,
                    breakpoints: {state: 'available', value: command.breakpoints},
                };
            if (command.action === 'read_variables')
                snapshot = {
                    ...snapshot,
                    revision: snapshot.revision + 1,
                    variables: {
                        state: 'partial',
                        reason: 'Y unavailable',
                        value: [
                            {
                                name: 'X',
                                data_type: 'NUMBER',
                                value: {state: 'available', value: 0},
                            },
                        ],
                    },
                };
            if (command.action === 'continue')
                snapshot = {
                    ...snapshot,
                    revision: snapshot.revision + 1,
                    execution: 'completed',
                    resources: 'released',
                    outputs: {
                        state: 'available',
                        value: [
                            {
                                name: 'P_RESULT',
                                data_type: 'NUMBER',
                                value: {state: 'available', value: '42'},
                            },
                        ],
                    },
                };
            return {kind: 'session', session: snapshot};
        });
        render(
            <DebugRoutineModal
                connectionId="oracle"
                routine={target}
                schema="APP"
                database="FREEPDB1"
                onClose={vi.fn()}
            />,
        );
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'routineDebug.preview'})).toBeEnabled(),
        );
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.preview'}));
        fireEvent.click(await screen.findByRole('button', {name: 'routineDebug.start'}));
        await screen.findByText('routineDebug.paused');
        expect(screen.getByText("q'[it's -- text]'")).toHaveClass('text-semantic-string');
        const lines = screen.getAllByRole('button', {name: 'routineDebug.breakpoint'});
        expect(lines).toHaveLength(3);
        expect(lines[1]).toHaveAttribute('aria-current', 'step');
        expect(lines[1]).toHaveAttribute('aria-pressed', 'true');
        lines[1].focus();
        fireEvent.keyDown(lines[1], {key: 'End'});
        expect(lines[2]).toHaveFocus();
        fireEvent.keyDown(lines[2], {key: 'ArrowUp'});
        expect(lines[1]).toHaveFocus();
        fireEvent.click(lines[1]);
        await waitFor(() => expect(lines[1]).toHaveAttribute('aria-pressed', 'false'));
        expect(lines[1]).toHaveAttribute('aria-current', 'step');
        expect(call).toHaveBeenLastCalledWith(
            'routine_debug',
            expect.objectContaining({
                command: {action: 'set_breakpoints', session_id: 'preview', breakpoints: [other]},
            }),
        );
        fireEvent.change(screen.getByRole('textbox', {name: 'routineDebug.watches'}), {
            target: {value: ' X, , Y '},
        });
        fireEvent.click(screen.getByRole('button', {name: /routineDebug.variables.*APP.TEST/}));
        await screen.findByText(/Y unavailable/);
        expect(lines[1]).toHaveAttribute('aria-pressed', 'false');
        expect(snapshot.breakpoints).toEqual({state: 'available', value: [other]});
        expect(screen.getByRole('definition')).toHaveTextContent('0');
        expect(call).toHaveBeenLastCalledWith(
            'routine_debug',
            expect.objectContaining({
                command: {
                    action: 'read_variables',
                    session_id: 'preview',
                    frame_id: 'f1',
                    names: ['X', 'Y'],
                },
            }),
        );
        fireEvent.click(screen.getByRole('button', {name: 'routineDebug.continue'}));
        await screen.findByText('"42"');
        expect(screen.getAllByRole('term')[0]).toHaveTextContent('P_RESULT');
        expect(screen.queryByRole('button', {name: 'routineDebug.stop'})).toBeNull();
        expect(lines[1]).not.toHaveAttribute('aria-current');
    });
});
