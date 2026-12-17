import {describe, expect, it} from 'vitest';
import {isConnectionMcpEnabled, toggleConnectionOverride} from '@/utils/mcpConnections';

const REQUIRED_KEYS = [
    'connectionAccessTitle',
    'connectionAccessDefault',
    'connectionAccessDefaultDesc',
    'disabledConnectionsList',
    'disabledConnectionsListDesc',
    'allowedConnectionsList',
    'allowedConnectionsListDesc',
] as const;

describe('mcpConnections', () => {
    it('allows all connections by default in opt-out mode unless in disabledList', () => {
        expect(isConnectionMcpEnabled('prod', false, ['prod'], [])).toBe(false);
        expect(isConnectionMcpEnabled('staging', false, ['prod'], [])).toBe(true);
        expect(isConnectionMcpEnabled('staging', false, [], ['prod'])).toBe(true);
    });

    it('blocks all connections in opt-in mode unless listed in allowedList', () => {
        expect(isConnectionMcpEnabled('staging', true, ['prod'], ['staging'])).toBe(true);
        // A connection in disabledList must never become allowed just by flipping to opt-in mode.
        expect(isConnectionMcpEnabled('prod', true, ['prod'], ['staging'])).toBe(false);
        expect(isConnectionMcpEnabled('prod', true, ['prod'], [])).toBe(false);
    });

    it('toggles a connection id without mutating the source array', () => {
        const initial = ['a', 'b'];
        expect(toggleConnectionOverride(initial, 'c')).toEqual(['a', 'b', 'c']);
        expect(toggleConnectionOverride(initial, 'a')).toEqual(['b']);
        expect(initial).toEqual(['a', 'b']);
    });

    it('ships all MCP connection access translations across every locale', () => {
        const locales = import.meta.glob<{mcp?: {safety?: Record<string, string>}}>(
            '@/i18n/locales/*.json',
            {eager: true, import: 'default'},
        );
        expect(Object.keys(locales)).toHaveLength(15);
        for (const [file, catalog] of Object.entries(locales)) {
            const safety = catalog.mcp?.safety ?? {};
            for (const key of REQUIRED_KEYS) {
                expect(safety[key], `${file} missing mcp.safety.${key}`).toBeTruthy();
            }
        }
    });
});
