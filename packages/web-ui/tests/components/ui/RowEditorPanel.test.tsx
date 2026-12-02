import {registerActivePlatformCapabilities} from '../../../src/platform/activeCapabilities';
import type {PlatformCapabilities} from '../../../src/platform/capabilities';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {fireEvent, screen, waitFor, within} from '@testing-library/react';
import {RowEditorPanel} from '@/components/ui/RowEditorPanel';
import {USE_DEFAULT_SENTINEL} from '@/utils/dataGrid';
import {useDatabase} from '../../../src/hooks/useDatabase';
import {renderWithSlotProbe} from '../../fixtures/pluginSlotProbe';
import {
    getPluginProbeFrames,
    getPluginProbeFrameModules,
    pluginSlotProbeContexts,
    resetPluginSlotProbe,
} from '../../fixtures/pluginSlotProbeTransport';

vi.mock('../../../src/plugins/sandbox/connectFrame', async () => {
    const actual = await vi.importActual<
        typeof import('../../../src/plugins/sandbox/connectFrame')
    >('../../../src/plugins/sandbox/connectFrame');
    const transport = await import('../../fixtures/pluginSlotProbeTransport');
    return {
        ...actual,
        connectFrame: transport.connectFrameMock,
        pluginFrameUrl: transport.pluginFrameUrlMock,
    };
});

registerActivePlatformCapabilities({
    pluginFrameBaseUrl: () => '/api/v1/sandbox/plugins/',
} as unknown as PlatformCapabilities);

vi.mock('../../../src/hooks/useDatabase', () => ({useDatabase: vi.fn()}));

const row = {id: 7};
const props = {
    onClose: vi.fn(),
    rowData: row,
    rowIndex: 0,
    isInsertion: false,
    columns: [{name: 'id', type: 'integer'}],
    onChange: vi.fn(),
    connectionId: 'pg-pane',
    tableName: 'users',
    schema: 'tenant',
    database: 'shop',
};
const slots = ['row-editor-sidebar.header.actions', 'row-editor-sidebar.field.after'] as const;

function setDatabase(activeDriver: string, includeTarget = true) {
    vi.mocked(useDatabase).mockReturnValue({
        activeDriver,
        activeConnectionId: 'mysql-pane',
        connectionDataMap: includeTarget ? {'pg-pane': {driver: 'postgres'}} : {},
    } as ReturnType<typeof useDatabase>);
}

describe('RowEditorPanel compact form', () => {
    const columns = [{name: 'label'}, {name: 'comment'}, {name: 'generated', isGenerated: true}];
    const rowData = {label: 'before', comment: 'a note', generated: 'server value'};

    beforeEach(() => {
        vi.clearAllMocks();
        setDatabase('sqlite');
    });

    it('stages only changed fields and preserves NULL and DEFAULT for an existing record', async () => {
        await renderWithSlotProbe(
            <RowEditorPanel
                {...props}
                compact
                columns={columns}
                rowData={rowData}
                defaultValueColumns={['label']}
                nullableColumns={['comment']}
            />,
            [],
        );
        const stage = screen.getByRole('button', {name: 'rowEditor.stageChanges'});
        expect(stage).toBeDisabled();
        expect(
            within(screen.getByRole('group', {name: 'generated'})).getByRole('textbox'),
        ).toBeDisabled();
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.setDefault'}));
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.setNull'}));
        expect(props.onChange).not.toHaveBeenCalled();
        fireEvent.click(stage);
        expect(props.onChange.mock.calls).toEqual([
            ['label', USE_DEFAULT_SENTINEL],
            ['comment', null],
        ]);
        expect(props.onClose).toHaveBeenCalledOnce();
    });

    it('uses the insertion default, preserves a draft on widening, and allows resetting or cancelling it', async () => {
        const panel = (
            <RowEditorPanel
                {...props}
                compact
                isInsertion
                columns={columns}
                rowData={rowData}
                defaultValueColumns={['label']}
            />
        );
        const {rerender} = await renderWithSlotProbe(panel, []);
        const label = within(screen.getByRole('group', {name: 'label'})).getByRole('textbox');
        fireEvent.change(label, {target: {value: 'a draft'}});
        rerender(
            <RowEditorPanel
                {...props}
                isInsertion
                columns={columns}
                rowData={rowData}
                defaultValueColumns={['label']}
            />,
        );
        expect(label).toHaveValue('a draft');
        expect(props.onChange).not.toHaveBeenCalled();
        rerender(panel);
        fireEvent.click(screen.getByRole('button', {name: 'rowEditor.resetDraft'}));
        expect(label).toHaveValue('before');
        fireEvent.change(label, {target: {value: 'discard this'}});
        fireEvent.click(screen.getByRole('button', {name: 'rowEditor.cancel'}));
        expect(props.onChange).not.toHaveBeenCalled();
        expect(props.onClose).toHaveBeenCalledOnce();

        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.setDefault'}));
        fireEvent.click(screen.getByRole('button', {name: 'rowEditor.stageChanges'}));
        expect(props.onChange.mock.calls).toEqual([['label', null]]);
    });

    it('shows all fields but disables edits and staging for a read-only result', async () => {
        await renderWithSlotProbe(
            <RowEditorPanel
                {...props}
                compact
                readOnly
                columns={columns}
                rowData={rowData}
                defaultValueColumns={['label']}
                nullableColumns={['comment']}
            />,
            [],
        );
        expect(screen.getAllByRole('textbox')).toHaveLength(3);
        for (const input of screen.getAllByRole('textbox')) expect(input).toBeDisabled();
        expect(screen.getByRole('button', {name: 'dataGrid.setNull'})).toBeDisabled();
        expect(screen.queryByRole('button', {name: 'rowEditor.stageChanges'})).toBeNull();
        expect(props.onChange).not.toHaveBeenCalled();
    });
});

describe('RowEditorPanel plugin context', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetPluginSlotProbe();
        setDatabase('mysql');
    });

    const contextsFor = (driver: unknown) =>
        pluginSlotProbeContexts.filter((context) => context.driver === driver);

    it('renders PostgreSQL plugins for the row connection while MySQL is globally active', async () => {
        await renderWithSlotProbe(<RowEditorPanel {...props} />, [...slots]);
        await waitFor(() => expect(contextsFor('postgres').length).toBeGreaterThanOrEqual(2));
        const probes = contextsFor('postgres');
        for (const probe of probes) {
            expect(probe).toMatchObject({
                driver: 'postgres',
                connectionId: 'pg-pane',
                schema: 'tenant',
                tableName: 'users',
                database: 'shop',
                rowData: row,
                rowIndex: 0,
                isInsertion: false,
            });
        }
        expect(contextsFor('mysql')).toHaveLength(0);
        const frames = getPluginProbeFrames();
        expect(getPluginProbeFrameModules()).toEqual(
            expect.arrayContaining(['postgres.js', 'unfiltered.js']),
        );
        expect(frames.length).toBeGreaterThan(0);
        expect(frames.every((frame) => frame.getAttribute('sandbox') === 'allow-scripts')).toBe(
            true,
        );
    });

    it('keeps the row connection context when global focus changes', async () => {
        const {rerender} = await renderWithSlotProbe(<RowEditorPanel {...props} />, [...slots]);
        await waitFor(() => expect(contextsFor('postgres').length).toBeGreaterThanOrEqual(2));
        setDatabase('sqlite');
        rerender(<RowEditorPanel {...props} />);
        expect(contextsFor('postgres').length).toBeGreaterThanOrEqual(2);
        expect(contextsFor('mysql')).toHaveLength(0);
        expect(getPluginProbeFrameModules()).toEqual(
            expect.arrayContaining(['postgres.js', 'unfiltered.js']),
        );
    });

    it('hides driver-filtered plugins when the row connection disappears', async () => {
        const {rerender} = await renderWithSlotProbe(<RowEditorPanel {...props} />, [...slots]);
        await waitFor(() => expect(contextsFor('postgres').length).toBeGreaterThanOrEqual(2));
        setDatabase('mysql', false);
        rerender(<RowEditorPanel {...props} />);
        await waitFor(() => {
            const modules = getPluginProbeFrameModules();
            expect(modules).toEqual(['unfiltered.js', 'unfiltered.js']);
        });
    });

    it('does not borrow the active driver when the row has no connection', async () => {
        await renderWithSlotProbe(<RowEditorPanel {...props} connectionId={null} />, [...slots]);
        await waitFor(() => expect(contextsFor(null).length).toBeGreaterThanOrEqual(2));
        const probes = contextsFor(null);
        for (const probe of probes) {
            expect(probe).toMatchObject({driver: null, connectionId: null});
        }
        expect(getPluginProbeFrameModules()).toEqual(['unfiltered.js', 'unfiltered.js']);
    });
});
