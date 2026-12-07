import {beforeEach, describe, expect, it, vi} from 'vitest';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {LogsTab} from '@/components/settings/LogsTab';

// Kept apart from LogsTab.test.tsx: that suite stubs the setting controls and
// icons, while these assertions need the real rendered markup.
const mocks = vi.hoisted(() => {
    const call = vi.fn();
    return {
        call,
        client: {call},
        chooseSaveTarget: vi.fn(),
        updateSetting: vi.fn(),
        showAlert: vi.fn(),
    };
});
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => mocks.client}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({
        negotiation: {environment: 'tauri'},
        supports: () => true,
        chooseSaveTarget: mocks.chooseSaveTarget,
    }),
}));
vi.mock('lucide-react', async () => await vi.importActual('lucide-react'));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: (key: string) => key})}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {loggingEnabled: true, maxLogEntries: 1000},
        updateSetting: mocks.updateSetting,
    }),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.showAlert})}));

beforeEach(() => {
    vi.clearAllMocks();
    mocks.call.mockImplementation(async (command: string) => {
        if (command === 'get_logs')
            return ['INFO', 'ERROR', 'WARN', 'DEBUG'].map((level) => ({
                timestamp: '12:00',
                level,
                message: `${level} message`,
            }));
        if (command === 'get_log_settings')
            return {enabled: true, max_size: 1000, current_count: 4};
        throw new Error(`Unexpected command: ${command}`);
    });
});

describe('LogsTab theme controls', () => {
    it('uses theme tokens for refresh, filters, toggle and semantic log levels', async () => {
        render(<LogsTab />);
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'settings.refreshLogs'})).toBeEnabled(),
        );
        expect(screen.getByRole('button', {name: 'settings.refreshLogs'})).toHaveClass(
            'bg-accent-primary',
            'hover:bg-accent-primary/90',
            'text-inverse',
        );
        expect(screen.getByRole('button', {name: 'settings.filterByLevel'})).toHaveClass(
            'focus-visible:outline-focus',
        );
        expect(screen.getByRole('checkbox').nextElementSibling).toHaveClass(
            'peer-checked:bg-accent-primary',
        );
        for (const [level, tone] of Object.entries({
            INFO: 'info',
            ERROR: 'error',
            WARN: 'warning',
            DEBUG: 'success',
        })) {
            expect(await screen.findByText(level, {selector: 'span'})).toHaveClass(
                `text-accent-${tone}`,
            );
        }
        expect(
            mocks.call.mock.calls.every(
                ([command]) => command === 'get_logs' || command === 'get_log_settings',
            ),
        ).toBe(true);
    });
});

describe('LogsTab export', () => {
    it('writes the logs to the chosen file and confirms the export', async () => {
        mocks.chooseSaveTarget.mockResolvedValue({reference: '/tmp/tabularis.log'});
        const loadLogs = mocks.call.getMockImplementation();
        mocks.call.mockImplementation(async (command: string, args?: unknown) =>
            command === 'export_logs' ? undefined : loadLogs?.(command, args),
        );
        render(<LogsTab />);

        fireEvent.click(await screen.findByRole('button', {name: 'settings.exportLogs'}));

        await waitFor(() =>
            expect(mocks.showAlert).toHaveBeenCalledWith(
                'settings.exportLogsSuccess',
                expect.objectContaining({kind: 'info'}),
            ),
        );
        expect(mocks.call).toHaveBeenCalledWith('export_logs', {filePath: '/tmp/tabularis.log'});
    });

    it('does nothing when the save dialog is cancelled', async () => {
        mocks.chooseSaveTarget.mockResolvedValue(null);
        render(<LogsTab />);

        fireEvent.click(await screen.findByRole('button', {name: 'settings.exportLogs'}));

        await waitFor(() => expect(mocks.chooseSaveTarget).toHaveBeenCalled());
        expect(mocks.call).not.toHaveBeenCalledWith('export_logs', expect.anything());
        expect(mocks.showAlert).not.toHaveBeenCalled();
    });
});

describe('LogsTab errors', () => {
    // Tauri rejects a failed command with its error string.
    const failCommand = (command: string, error: string) => {
        const loadLogs = mocks.call.getMockImplementation();
        mocks.call.mockImplementation(async (name: string, args?: unknown) => {
            if (name === command) throw error;
            return loadLogs?.(name, args);
        });
    };
    const expectErrorAlert = (message: string) =>
        waitFor(() =>
            expect(mocks.showAlert).toHaveBeenCalledWith(message, {
                title: 'common.error',
                kind: 'error',
            }),
        );

    it('shows the error when exporting fails', async () => {
        mocks.chooseSaveTarget.mockResolvedValue({reference: '/read-only/tabularis.log'});
        failCommand('export_logs', 'Permission denied (os error 13)');
        render(<LogsTab />);

        fireEvent.click(await screen.findByRole('button', {name: 'settings.exportLogs'}));

        await expectErrorAlert('Permission denied (os error 13)');
        expect(mocks.showAlert).not.toHaveBeenCalledWith(
            'settings.exportLogsSuccess',
            expect.anything(),
        );
    });

    it('shows the error when clearing fails', async () => {
        failCommand('clear_logs', 'Failed to clear logs');
        render(<LogsTab />);

        fireEvent.click(await screen.findByRole('button', {name: 'settings.clearLogs'}));
        fireEvent.click(screen.getAllByRole('button', {name: 'settings.clearLogs'}).at(-1)!);

        await expectErrorAlert('Failed to clear logs');
    });

    it('shows the error and keeps the setting when turning logging off fails', async () => {
        failCommand('set_log_enabled', 'Failed to change logging');
        render(<LogsTab />);

        fireEvent.click(await screen.findByRole('checkbox'));

        await expectErrorAlert('Failed to change logging');
        expect(mocks.updateSetting).not.toHaveBeenCalled();
    });

    it('shows the error and keeps the setting when changing the maximum fails', async () => {
        failCommand('set_log_max_size', 'Failed to resize the log buffer');
        render(<LogsTab />);

        fireEvent.change(await screen.findByRole('spinbutton'), {target: {value: '500'}});

        await expectErrorAlert('Failed to resize the log buffer');
        expect(mocks.updateSetting).not.toHaveBeenCalled();
    });
});
