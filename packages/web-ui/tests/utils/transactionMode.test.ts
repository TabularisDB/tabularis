import {describe, expect, it} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import type {QueryResultEntry} from '@/types/editor';
import {
    defaultTransactionMode,
    manualCommitSupport,
    resolveTransactionMode,
    runsInManualCommit,
    tabIsRunning,
} from '@/utils/transactionMode';

const capabilities = (overrides: Partial<DriverCapabilities>): DriverCapabilities => ({
    schemas: true,
    views: true,
    routines: true,
    file_based: false,
    folder_based: false,
    identifier_quote: '"',
    alter_primary_key: true,
    ...overrides,
});

describe('transactionMode', () => {
    describe('manualCommitSupport', () => {
        it('needs a driver that declares manual_commit', () => {
            expect(manualCommitSupport(capabilities({manual_commit: true}))).toBe('supported');
            expect(manualCommitSupport(capabilities({}))).toBe('unsupported');
            expect(manualCommitSupport(null)).toBe('unsupported');
        });

        it('is never offered on a read-only connection', () => {
            expect(manualCommitSupport(capabilities({manual_commit: true, readonly: true}))).toBe(
                'read-only',
            );
        });
    });

    describe('resolveTransactionMode', () => {
        it('prefers the tab, then the connection', () => {
            expect(resolveTransactionMode('auto', 'manual', undefined)).toBe('auto');
            expect(resolveTransactionMode(undefined, 'manual', undefined)).toBe('manual');
        });

        it('keeps auto-commit by default, production included', () => {
            expect(resolveTransactionMode(undefined, undefined, 'production')).toBe('auto');
            expect(defaultTransactionMode(undefined)).toBe('auto');
        });
    });

    describe('runsInManualCommit', () => {
        it('applies to SQL consoles on a supporting driver only', () => {
            expect(runsInManualCommit('console', 'manual', 'supported')).toBe(true);
            expect(runsInManualCommit('table', 'manual', 'supported')).toBe(false);
            expect(runsInManualCommit('console', 'manual', 'unsupported')).toBe(false);
            expect(runsInManualCommit('console', 'manual', 'read-only')).toBe(false);
            expect(runsInManualCommit('console', 'auto', 'supported')).toBe(false);
        });
    });

    it('counts a result entry rerun as a run in flight', () => {
        expect(tabIsRunning({isLoading: false, results: []})).toBe(false);
        const rerun = {isLoading: true} as QueryResultEntry;
        expect(tabIsRunning({isLoading: false, results: [rerun]})).toBe(true);
        expect(tabIsRunning({isLoading: true})).toBe(true);
    });
});
