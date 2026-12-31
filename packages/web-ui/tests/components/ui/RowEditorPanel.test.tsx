import {registerActivePlatformCapabilities} from '../../../src/platform/activeCapabilities';
import type {PlatformCapabilities} from '../../../src/platform/capabilities';
import type {EditorProps} from '@monaco-editor/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {RightSidebar} from '@/components/layout/RightSidebar';
import {RowEditorPanel} from '@/components/ui/RowEditorPanel';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import {DEFAULT_SETTINGS, SettingsContext} from '@/contexts/SettingsContext';
import {useRightSidebar} from '@/hooks/useRightSidebar';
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

vi.unmock('lucide-react');
vi.mock('../../../src/hooks/useDatabase', () => ({useDatabase: vi.fn()}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/hooks/useEditorTheme', () => ({useEditorTheme: () => ({id: 'tabularis-dark'})}));

// Monaco is not a native form control; the containing fieldset does not disable it.
vi.mock('@/components/ui/LazyMonaco', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/components/ui/LazyMonaco')>()),
    MonacoEditor: ({options, onChange, value}: EditorProps) => (
        <div
            role="textbox"
            contentEditable={!options?.readOnly}
            aria-readonly={!!options?.readOnly}
            suppressContentEditableWarning
            onInput={(event) => {
                const {data} = event.nativeEvent as InputEvent;
                if (!options?.readOnly && data !== null)
                    onChange?.(data, {} as Parameters<NonNullable<EditorProps['onChange']>>[1]);
            }}
        >
            {value}
        </div>
    ),
}));

const row = {id: 7};
const props = {
    onClose: vi.fn(),
    rowData: row,
    rowIndex: 0,
    extensionsEnabled: true,
    isInsertion: false,
    columns: [{name: 'id', type: 'integer'}],
    onChange: vi.fn(() => true),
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

    it.each([false, true])(
        'drops a rejected draft on full reversion but allows retry with a remaining difference (%s)',
        async (retry) => {
            const onDraftChange = vi.fn();
            const panel = (
                <RowEditorPanel
                    {...props}
                    compact
                    columns={columns}
                    rowData={rowData}
                    onDraftChange={onDraftChange}
                />
            );
            const {rerender} = await renderWithSlotProbe(panel, []);
            const label = () =>
                within(screen.getByRole('group', {name: 'label'})).getByRole('textbox');
            const comment = within(screen.getByRole('group', {name: 'comment'})).getByRole(
                'textbox',
            );
            const stage = screen.getByRole('button', {name: 'rowEditor.stageChanges'});
            fireEvent.change(label(), {target: {value: 'rejected'}});
            fireEvent.change(comment, {target: {value: 'accepted'}});
            rerender(
                <RowEditorPanel
                    {...panel.props}
                    columns={[{name: 'label', isGenerated: true}, ...columns.slice(1)]}
                />,
            );
            fireEvent.click(stage);
            expect(props.onChange.mock.calls).toEqual([['comment', 'accepted']]);
            expect(screen.getByRole('alert')).toHaveTextContent('dataGrid.pasteNotEditable');
            expect(onDraftChange).toHaveBeenLastCalledWith(true);
            rerender(panel);
            expect(label()).toBeEnabled();

            if (retry) {
                fireEvent.change(comment, {target: {value: 'temporary'}});
                fireEvent.change(comment, {target: {value: 'accepted'}});
                fireEvent.change(label(), {target: {value: 'retry'}});
                expect(screen.getByRole('alert')).toHaveTextContent('dataGrid.pasteNotEditable');
                expect(onDraftChange).toHaveBeenLastCalledWith(true);
                fireEvent.click(stage);
                expect(props.onChange.mock.calls).toEqual([
                    ['comment', 'accepted'],
                    ['label', 'retry'],
                ]);
                expect(props.onClose).toHaveBeenCalledOnce();
            } else {
                fireEvent.change(label(), {target: {value: rowData.label}});
                expect.soft(onDraftChange).toHaveBeenLastCalledWith(false);
                expect(screen.queryByRole('alert')).not.toBeInTheDocument();
                expect(stage).toBeDisabled();
                fireEvent.change(comment, {target: {value: 'fresh draft'}});
                expect(screen.queryByRole('alert')).not.toBeInTheDocument();
                expect(stage).toBeEnabled();
            }
        },
    );

    it.each([
        ['generated', true, false],
        ['read-only', false, true],
        ['editable', false, false],
    ])('honors %s JSON and long text fields in Monaco', async (_label, isGenerated, readOnly) => {
        const initial = {payload: '{"value":1}', note: 'line one\nline two'};
        const updated = {payload: '{"value":2}', note: 'line three\nline four'};
        await renderWithSlotProbe(
            <RowEditorPanel
                {...props}
                compact
                readOnly={readOnly}
                columns={[
                    {name: 'payload', type: 'json', isGenerated},
                    {name: 'note', type: 'text', isGenerated},
                ]}
                rowData={initial}
            />,
            [],
        );

        const locked = readOnly || isGenerated;
        for (const [name, type] of [
            ['payload', 'json'],
            ['note', 'text'],
        ] as const) {
            const field = within(screen.getByRole('group', {name: `${name}(${type})`}));
            const editor = field.getByRole('textbox');
            expect.soft(editor).toHaveAttribute('contenteditable', String(!locked));
            expect.soft(editor).toHaveAttribute('aria-readonly', String(locked));
            fireEvent.input(editor, {data: updated[name], inputType: 'insertText'});
            if (name === 'payload') {
                expect
                    .soft(JSON.parse(editor.textContent ?? ''))
                    .toEqual(JSON.parse(locked ? initial[name] : updated[name]));
            } else {
                expect.soft(editor.textContent).toBe(locked ? initial[name] : updated[name]);
            }
        }
        expect(props.onChange).not.toHaveBeenCalled();
        const stage = screen.queryByRole('button', {name: 'rowEditor.stageChanges'});
        if (readOnly) expect(stage).not.toBeInTheDocument();
        else if (isGenerated) expect(stage).toBeDisabled();
        else {
            expect(stage).toBeEnabled();
            fireEvent.click(stage!);
            expect(props.onChange.mock.calls).toEqual([
                ['payload', {value: 2}],
                ['note', updated.note],
            ]);
        }
    });

    it('dismisses an open SET picker when the field becomes read-only', async () => {
        const panel = (
            <RowEditorPanel
                {...props}
                columns={[{name: 'tags', type: "set('news','tech')"}]}
                rowData={{tags: 'news'}}
            />
        );
        const {rerender} = await renderWithSlotProbe(panel, []);
        fireEvent.click(screen.getByRole('button', {name: 'news'}));
        expect(screen.getByRole('button', {name: 'tech'})).toBeVisible();

        rerender(<RowEditorPanel {...panel.props} readOnly />);
        expect(screen.getByRole('button', {name: 'news'})).toBeDisabled();
        expect(screen.queryByRole('button', {name: 'tech'})).not.toBeInTheDocument();
        rerender(panel);
        expect(screen.queryByRole('button', {name: 'tech'})).not.toBeInTheDocument();
        expect(props.onChange).not.toHaveBeenCalled();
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

describe.each([
    {name: 'status', type: "enum('pending','active')", initial: 'pending', option: 'active'},
    {name: 'tags', type: "set('news','tech')", initial: 'news', option: 'tech'},
])('RightSidebar touch row editor with $type', ({name, type, initial, option}) => {
    afterEach(() => vi.unstubAllGlobals());

    it.each(['staging', 'a second Escape'])('preserves the draft until %s', async (finish) => {
        setDatabase('mysql');
        vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), {matches: false}));
        const onChange = vi.fn(() => true);
        const isSet = name === 'tags';

        function OpenRecord() {
            const {openRowEditor, onChangeRef} = useRightSidebar();
            return (
                <button
                    type="button"
                    onClick={() => {
                        onChangeRef.current = onChange;
                        openRowEditor({
                            rowData: {name: 'Before', [name]: initial},
                            rowIndex: 0,
                            isInsertion: false,
                            columns: [{name: 'name'}, {name, type}],
                            touchMode: true,
                        });
                    }}
                >
                    Open record
                </button>
            );
        }

        render(
            <SettingsContext.Provider
                value={{
                    settings: DEFAULT_SETTINGS,
                    updateSetting: vi.fn(),
                    updateSettings: vi.fn(),
                    isLoading: false,
                    isLanguageReady: true,
                    isLanguageSettled: true,
                }}
            >
                <RightSidebarProvider>
                    <OpenRecord />
                    <RightSidebar />
                </RightSidebarProvider>
            </SettingsContext.Provider>,
        );
        const opener = screen.getByRole('button', {name: 'Open record'});
        opener.focus();
        fireEvent.click(opener);
        const sidebar = screen.getByRole('complementary');
        const nameInput = await within(sidebar).findByRole('textbox');
        expect(nameInput).toHaveValue('Before');
        fireEvent.change(nameInput, {target: {value: 'Draft name'}});

        const picker = within(sidebar).getByRole('button', {name: initial});
        fireEvent.click(picker);
        const optionButton = screen.getByRole('button', {name: option});
        expect(sidebar).not.toContainElement(optionButton);
        optionButton.focus();
        if (isSet) fireEvent.click(optionButton);
        expect(optionButton).toHaveFocus();
        fireEvent.keyDown(optionButton, {key: 'Escape'});

        expect(sidebar).toBeInTheDocument();
        expect(optionButton).not.toBeInTheDocument();
        expect(picker).toHaveFocus();
        expect(nameInput).toHaveValue('Draft name');
        expect(onChange).not.toHaveBeenCalled();
        const stage = within(sidebar).getByRole('button', {name: 'rowEditor.stageChanges'});
        expect(stage).toBeEnabled();

        if (finish === 'staging') {
            fireEvent.click(stage);
            expect(onChange.mock.calls).toEqual([
                ['name', 'Draft name'],
                ...(isSet ? [['tags', 'news,tech']] : []),
            ]);
        } else {
            fireEvent.keyDown(picker, {key: 'Escape'});
            expect(onChange).not.toHaveBeenCalled();
        }
        expect(sidebar).not.toBeInTheDocument();
        expect(opener).toHaveFocus();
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

    it('unmounts both slots when the same record becomes read-only', async () => {
        const {rerender} = await renderWithSlotProbe(<RowEditorPanel {...props} compact />, [
            ...slots,
        ]);
        await waitFor(() => expect(contextsFor('postgres').length).toBeGreaterThanOrEqual(2));
        resetPluginSlotProbe();

        rerender(
            <RowEditorPanel {...props} compact readOnly rowData={{id: 7, secret: 'unrelated'}} />,
        );
        expect(getPluginProbeFrames()).toHaveLength(0);
        expect(pluginSlotProbeContexts).toHaveLength(0);
    });

    it('sends only staged values to editable slots while a compact draft is open', async () => {
        const {rerender} = await renderWithSlotProbe(<RowEditorPanel {...props} compact />, [
            ...slots,
        ]);
        await waitFor(() => expect(contextsFor('postgres').length).toBeGreaterThanOrEqual(2));
        resetPluginSlotProbe();

        fireEvent.change(screen.getByRole('textbox'), {target: {value: 'private draft'}});
        expect(screen.getByRole('textbox')).toHaveValue('private draft');
        expect(props.onChange).not.toHaveBeenCalled();
        // Retain the same row snapshot, but force a guest context update after drafting.
        rerender(<RowEditorPanel {...props} compact schema="new-schema" />);
        await waitFor(() => {
            const current = contextsFor('postgres').filter(
                (probe) => probe.schema === 'new-schema',
            );
            expect(current.length).toBeGreaterThanOrEqual(2);
            for (const probe of current) expect(probe.rowData).toEqual(row);
        });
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
