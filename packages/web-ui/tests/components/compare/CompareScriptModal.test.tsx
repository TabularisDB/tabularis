import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {CompareScript, DataCompareResult} from '@/api/contract';
import {CompareScriptModal} from '@/components/compare/CompareScriptModal';
import {defaultSelection} from '@/utils/dataCompare';
import {result} from '../../support/dataCompare';

const mocks = vi.hoisted(() => ({call: vi.fn(), downloadFile: vi.fn(), writeText: vi.fn()}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, values?: Record<string, unknown>) =>
            values ? `${key} ${Object.values(values).join('|')}` : key,
    }),
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => mocks}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => mocks}));
vi.mock('@/components/ui/SqlPreview', () => ({
    SqlPreview: ({sql}: {sql: string}) => <pre data-testid="sql">{sql}</pre>,
}));

const compare = {compareId: 'run-1', sourceConnectionId: 'a', targetConnectionId: 'b'};
const script = (change: Partial<CompareScript> = {}): CompareScript => ({
    sql: 'UPDATE t;',
    deletes: 0,
    updates: 1,
    inserts: 1,
    leftOut: 0,
    totalBytes: 9,
    cut: false,
    ...change,
});
const onSelection = vi.fn();
const onOpen = vi.fn();

function show(change: Partial<DataCompareResult> = {}, manualCommit = false) {
    return render(
        <CompareScriptModal
            isOpen
            onClose={vi.fn()}
            compare={compare}
            result={result(change)}
            selection={defaultSelection()}
            onSelection={onSelection}
            target="Staging · customers"
            fileName="customers-changes.sql"
            manualCommit={manualCommit}
            onOpenInEditor={onOpen}
        />,
    );
}
const button = (name: string) => screen.getByRole('button', {name: `dataCompare.script.${name}`});

describe('CompareScriptModal', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.call.mockResolvedValue(script());
        mocks.downloadFile.mockResolvedValue(true);
        onOpen.mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {writeText: mocks.writeText.mockResolvedValue(undefined)},
        });
    });

    it('shows the beginning of the script and never runs it', async () => {
        show();
        expect(await screen.findByText('UPDATE t;')).toBeInTheDocument();
        expect(mocks.call).toHaveBeenCalledTimes(1);
        expect(mocks.call).toHaveBeenCalledWith('build_data_compare_script', {
            request: {
                compare,
                selection: defaultSelection(),
                transaction: true,
                maxBytes: 65_536,
            },
        });
    });

    it('builds the whole script to copy it when the preview is cut', async () => {
        mocks.call.mockResolvedValueOnce(script({cut: true, totalBytes: 2 * 1024 * 1024}));
        mocks.call.mockResolvedValueOnce(script({sql: 'EVERYTHING'}));
        show();
        await screen.findByText(/dataCompare\.script\.previewCut 2\.0/);
        fireEvent.click(button('copy'));
        await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('EVERYTHING'));
        expect(mocks.call.mock.calls[1][1].request).not.toHaveProperty('maxBytes');
        expect(await screen.findByText('dataCompare.script.copied')).toBeInTheDocument();
    });

    it('says when the clipboard refuses the script', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.writeText.mockRejectedValue(new Error('not allowed'));
        show();
        await screen.findByText('UPDATE t;');
        fireEvent.click(button('copy'));
        expect(await screen.findByRole('alert')).toHaveTextContent('objectDetails.copyFailed');
        expect(screen.queryByText('dataCompare.script.copied')).not.toBeInTheDocument();
    });

    it('takes the focus and keeps it inside', async () => {
        show();
        await waitFor(() => expect(button('open')).toBeEnabled());
        const close = screen.getByRole('button', {name: 'common.close'});
        expect(close).toHaveFocus();
        fireEvent.keyDown(close, {key: 'Tab', shiftKey: true});
        expect(button('open')).toHaveFocus();
    });

    it('leaves a very large script to a file', async () => {
        mocks.call.mockResolvedValueOnce(script({cut: true, totalBytes: 9 * 1024 * 1024}));
        mocks.call.mockResolvedValueOnce(script({sql: 'EVERYTHING'}));
        show();
        await screen.findByText(/dataCompare\.script\.tooLarge/);
        // Nothing opens in a console, so how the console would run it does not matter.
        expect(screen.queryByText(/anualCommit/)).not.toBeInTheDocument();
        expect(button('open')).toBeDisabled();
        expect(button('copy')).toBeDisabled();
        fireEvent.click(button('save'));
        await waitFor(() => expect(mocks.downloadFile).toHaveBeenCalled());
        const [{fileName, contents}] = mocks.downloadFile.mock.calls[0];
        expect(fileName).toBe('customers-changes.sql');
        expect(new TextDecoder().decode(contents)).toBe('EVERYTHING');
    });

    it('switches kinds and the transaction', async () => {
        show();
        await screen.findByText('UPDATE t;');
        fireEvent.click(screen.getByRole('checkbox', {name: /dataCompare\.script\.delete/}));
        expect(onSelection).toHaveBeenCalledWith({
            ...defaultSelection(),
            delete: {all: true, except: []},
        });
        fireEvent.click(screen.getByRole('checkbox', {name: 'dataCompare.script.transaction'}));
        await waitFor(() =>
            expect(mocks.call.mock.calls.at(-1)?.[1].request.transaction).toBe(false),
        );
    });

    it('opens in manual commit without its own transaction', async () => {
        show({}, true);
        await screen.findByText('dataCompare.script.manualCommit');
        await waitFor(() => expect(button('open')).toBeEnabled());
        mocks.call.mockResolvedValueOnce(script({sql: 'WITHOUT BEGIN'}));
        fireEvent.click(button('open'));
        await waitFor(() => expect(onOpen).toHaveBeenCalledWith('WITHOUT BEGIN', true));
        expect(mocks.call.mock.calls.at(-1)?.[1].request.transaction).toBe(false);
    });

    it('warns where a console would run on after a failure', async () => {
        show();
        await screen.findByText('dataCompare.script.noManualCommit');
        await waitFor(() => expect(button('open')).toBeEnabled());
        fireEvent.click(button('open'));
        await waitFor(() => expect(onOpen).toHaveBeenCalledWith('UPDATE t;', false));
    });

    it('warns about deletes, values it cannot write and a read-only target', async () => {
        mocks.call.mockResolvedValue(script({deletes: 6, leftOut: 2}));
        show({script: 'readOnlyConnection'});
        expect(await screen.findByText('dataCompare.script.deleteWarning 6')).toBeInTheDocument();
        expect(screen.getByText('dataCompare.script.leftOut 2')).toBeInTheDocument();
        expect(screen.getByText('dataCompare.script.readOnlyConnection')).toBeInTheDocument();
        expect(screen.queryByText('dataCompare.script.noManualCommit')).not.toBeInTheDocument();
    });

    it('has nothing to open when no row is selected', async () => {
        mocks.call.mockResolvedValue(script({sql: '', updates: 0, inserts: 0, totalBytes: 0}));
        show();
        expect(await screen.findByText('dataCompare.script.empty')).toBeInTheDocument();
        for (const name of ['open', 'copy', 'save']) expect(button(name)).toBeDisabled();
    });

    it('offers a script whose first line is longer than the preview', async () => {
        mocks.call.mockResolvedValueOnce(script({sql: '', cut: true, totalBytes: 2 * 1024 * 1024}));
        mocks.call.mockResolvedValueOnce(script({sql: 'EVERYTHING'}));
        show();
        await screen.findByText(/dataCompare\.script\.previewCut 2\.0/);
        expect(screen.queryByText('dataCompare.script.empty')).not.toBeInTheDocument();
        fireEvent.click(button('copy'));
        await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('EVERYTHING'));
    });

    it('stays open and says why when the console cannot be opened', async () => {
        onOpen.mockRejectedValue(new Error('connection refused'));
        show();
        await screen.findByText('UPDATE t;');
        fireEvent.click(button('open'));
        expect(await screen.findByRole('alert')).toHaveTextContent('connection refused');
        expect(button('open')).toBeEnabled();
    });
});
