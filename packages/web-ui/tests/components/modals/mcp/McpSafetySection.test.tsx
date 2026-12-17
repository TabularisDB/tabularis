import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {McpSafetySection} from '@/components/modals/mcp/McpSafetySection';
import {useSettings} from '@/hooks/useSettings';

const {mockInvoke, mockShowAlert} = vi.hoisted(() => ({
    mockInvoke: vi.fn().mockResolvedValue([]),
    mockShowAlert: vi.fn(),
}));

vi.mock('@/hooks/useTabularisClient', () => import('../../../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../../../support/tauriBackedHooks'));
vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: mockShowAlert}),
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: mockInvoke,
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

describe('McpSafetySection output format', () => {
    const updateSetting = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        mockInvoke.mockResolvedValue([]);
    });

    it('uses JSON when no persisted preference exists', () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {},
            updateSetting,
        } as never);

        render(<McpSafetySection />);

        expect(screen.getByRole('button', {name: 'JSON'}).className).toContain('bg-accent-primary');
    });

    it('persists TOON as the default output format', () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {mcpOutputFormat: 'json'},
            updateSetting,
        } as never);

        render(<McpSafetySection />);
        fireEvent.click(screen.getByRole('button', {name: 'TOON'}));

        expect(updateSetting).toHaveBeenCalledWith('mcpOutputFormat', 'toon');
    });
});

describe('McpSafetySection connection access', () => {
    const updateSetting = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        mockInvoke.mockResolvedValue([
            {id: 'prod-1', name: 'Production'},
            {id: 'stage-1', name: 'Staging'},
        ]);
    });

    it('toggles default disabled mode and opts connections out by default', async () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {
                mcpDisabledDefault: false,
                mcpDisabledConnections: [],
            },
            updateSetting,
        } as never);

        render(<McpSafetySection />);

        const defaultToggle = screen.getByLabelText('mcp.safety.connectionAccessDefault');
        fireEvent.click(defaultToggle);
        expect(updateSetting).toHaveBeenCalledWith('mcpDisabledDefault', true);

        await waitFor(() => {
            expect(screen.getByText('mcp.safety.disabledConnectionsList')).toBeInTheDocument();
        });

        const checkboxes = screen.getAllByRole('checkbox', {name: 'Production'});
        fireEvent.click(checkboxes[0]);
        expect(updateSetting).toHaveBeenCalledWith('mcpDisabledConnections', ['prod-1']);
    });

    it('switches to opt-in mode without inheriting disabled connections', async () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {
                mcpDisabledDefault: true,
                mcpDisabledConnections: ['prod-1'],
                mcpAllowedConnections: ['stage-1'],
            },
            updateSetting,
        } as never);

        render(<McpSafetySection />);

        await waitFor(() => {
            expect(screen.getByText('mcp.safety.allowedConnectionsList')).toBeInTheDocument();
        });

        const prodCheckbox = screen.getAllByRole('checkbox', {name: 'Production'})[0];
        const stageCheckbox = screen.getAllByRole('checkbox', {name: 'Staging'})[0];
        expect(prodCheckbox).not.toBeChecked();
        expect(stageCheckbox).toBeChecked();

        fireEvent.click(prodCheckbox);
        expect(updateSetting).toHaveBeenCalledWith('mcpAllowedConnections', ['stage-1', 'prod-1']);
    });

    it('reports an error when saving an MCP access setting fails', async () => {
        const failingUpdate = vi.fn().mockRejectedValue(new Error('save failed'));
        vi.mocked(useSettings).mockReturnValue({
            settings: {
                mcpDisabledDefault: false,
                mcpDisabledConnections: [],
            },
            updateSetting: failingUpdate,
        } as never);

        render(<McpSafetySection />);

        const defaultToggle = screen.getByLabelText('mcp.safety.connectionAccessDefault');
        fireEvent.click(defaultToggle);

        await waitFor(() => {
            expect(mockShowAlert).toHaveBeenCalledWith('Error: save failed', {kind: 'error'});
        });
    });

    it('reports an error and allows retrying when loading connections fails', async () => {
        mockInvoke
            .mockRejectedValueOnce(new Error('connections offline'))
            .mockResolvedValueOnce([{id: 'prod-1', name: 'Production'}]);
        vi.mocked(useSettings).mockReturnValue({
            settings: {
                mcpDisabledDefault: false,
                mcpDisabledConnections: [],
            },
            updateSetting,
        } as never);

        render(<McpSafetySection />);

        await waitFor(() => {
            expect(mockShowAlert).toHaveBeenCalledWith('Error: connections offline', {
                kind: 'error',
            });
            expect(screen.getByRole('alert')).toHaveTextContent('Error: connections offline');
        });

        fireEvent.click(screen.getByRole('button', {name: 'sidebar.retry'}));

        await waitFor(() => {
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
            expect(screen.getAllByRole('checkbox', {name: 'Production'})[0]).toBeInTheDocument();
        });
    });
});
