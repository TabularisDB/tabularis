import {describe, expect, it} from 'vitest';
import type {ServerSession, ServerSessionWait} from '@/api/contract';
import {
    buildBlockingIndex,
    supportsServerSessionBlockingChains,
    traceBlockingChain,
} from '@/utils/blockingChains';

function session(id: string): ServerSession {
    return {
        id,
        user: 'app',
        host: '127.0.0.1:50000',
        database: 'app_db',
        command: 'Query',
        state: 'Waiting for lock',
        duration_ms: 5000,
        query: `SELECT ${id}`,
        is_current: false,
    };
}

describe('blockingChains', () => {
    it('discovers capability strictly from server_session_blocking_chains', () => {
        expect(supportsServerSessionBlockingChains(undefined)).toBe(false);
        expect(supportsServerSessionBlockingChains(null)).toBe(false);
        expect(supportsServerSessionBlockingChains({server_sessions: true} as never)).toBe(false);
        expect(
            supportsServerSessionBlockingChains({
                server_sessions: true,
                server_session_blocking_chains: true,
            } as never),
        ).toBe(true);
    });

    it('traces a linear blocking chain (21 -> 14 -> 8) to head session 8', () => {
        const sessions = [session('21'), session('14'), session('8')];
        const waits: ServerSessionWait[] = [
            {waiting_session_id: '21', blocking_session_id: '14'},
            {waiting_session_id: '14', blocking_session_id: '8'},
        ];
        const index = buildBlockingIndex(sessions, waits);
        const trace = traceBlockingChain('21', index);

        expect(trace.directBlockers).toEqual(['14']);
        expect(trace.directBlocked).toEqual([]);
        expect(trace.headIds).toEqual(['8']);
        expect(trace.hasCycle).toBe(false);
        expect(trace.missingBlockerIds).toEqual([]);
        expect(trace.nodes.map((n) => n.sessionId)).toEqual(['21', '14', '8']);
        expect(trace.nodes[2].isHead).toBe(true);
    });

    it('supports multiple blockers and multiple heads without losing branches', () => {
        const sessions = [session('21'), session('14'), session('15'), session('8')];
        const waits: ServerSessionWait[] = [
            {waiting_session_id: '21', blocking_session_id: '14'},
            {waiting_session_id: '21', blocking_session_id: '15'},
            {waiting_session_id: '14', blocking_session_id: '8'},
        ];
        const index = buildBlockingIndex(sessions, waits);
        const trace = traceBlockingChain('21', index);

        expect(trace.directBlockers).toEqual(['14', '15']);
        expect(trace.headIds).toEqual(['8', '15']);
        expect(trace.hasCycle).toBe(false);
    });

    it('detects direct cycles and stems into cycles without inventing a root', () => {
        const sessions = [session('21'), session('10'), session('11')];
        const waits: ServerSessionWait[] = [
            {waiting_session_id: '21', blocking_session_id: '10'},
            {waiting_session_id: '10', blocking_session_id: '11'},
            {waiting_session_id: '11', blocking_session_id: '10'},
        ];
        const index = buildBlockingIndex(sessions, waits);

        const fromStem = traceBlockingChain('21', index);
        expect(fromStem.hasCycle).toBe(true);
        expect(fromStem.cycleSessionIds).toEqual(['10', '11']);
        expect(fromStem.headIds).toEqual([]);

        const fromCycle = traceBlockingChain('10', index);
        expect(fromCycle.hasCycle).toBe(true);
        expect(fromCycle.cycleSessionIds).toEqual(['10', '11']);
        expect(fromCycle.headIds).toEqual([]);
    });

    it('reports missing sessions without inventing them or their waiter as a root', () => {
        const sessions = [session('21'), session('14')];
        const waits: ServerSessionWait[] = [
            {waiting_session_id: '21', blocking_session_id: '14'},
            {waiting_session_id: '14', blocking_session_id: '999'},
        ];
        const index = buildBlockingIndex(sessions, waits);
        const trace = traceBlockingChain('21', index);

        expect(trace.missingBlockerIds).toEqual(['999']);
        expect(trace.headIds).toEqual([]);
        expect(trace.hasCycle).toBe(false);
        const missingNode = trace.nodes.find((n) => n.sessionId === '999');
        expect(missingNode?.isMissing).toBe(true);
        expect(missingNode?.isHead).toBe(false);
    });

    it('clears resolved waits cleanly when rebuilt from a refreshed snapshot', () => {
        const sessions = [session('21'), session('14')];
        const activeIndex = buildBlockingIndex(sessions, [
            {waiting_session_id: '21', blocking_session_id: '14'},
        ]);
        expect(traceBlockingChain('21', activeIndex).headIds).toEqual(['14']);

        const resolvedIndex = buildBlockingIndex(sessions, []);
        const resolved = traceBlockingChain('21', resolvedIndex);
        expect(resolved.directBlockers).toEqual([]);
        expect(resolved.headIds).toEqual([]);
        expect(resolved.nodes).toHaveLength(1);
    });

    it('identifies all members across overlapping cycles', () => {
        const sessions = [session('1'), session('2'), session('3')];
        const waits: ServerSessionWait[] = [
            {waiting_session_id: '1', blocking_session_id: '2'},
            {waiting_session_id: '1', blocking_session_id: '3'},
            {waiting_session_id: '2', blocking_session_id: '1'},
            {waiting_session_id: '3', blocking_session_id: '2'},
        ];
        const index = buildBlockingIndex(sessions, waits);
        const trace = traceBlockingChain('1', index);

        expect(trace.hasCycle).toBe(true);
        expect(trace.cycleSessionIds).toEqual(['1', '2', '3']);
        expect(trace.headIds).toEqual([]);
        expect(trace.nodes.every((n) => n.isCycleMember)).toBe(true);
    });
});
