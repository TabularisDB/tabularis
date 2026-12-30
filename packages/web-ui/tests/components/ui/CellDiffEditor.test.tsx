import {beforeEach, describe, expect, it, vi} from 'vitest';
import {render, screen} from '@testing-library/react';
import {CellDiffEditor} from '@/components/ui/CellDiffEditor';
import type {Theme} from '@/types/theme';

interface MonacoDiffMockProps {
    modified?: string;
    options?: Record<string, unknown>;
    onMount?: (editor: unknown, monaco: unknown) => void;
}

const lastProps: {current: MonacoDiffMockProps | null} = {current: null};

vi.mock('@/components/ui/LazyMonaco', () => ({
    MonacoDiffEditor: (props: MonacoDiffMockProps) => {
        lastProps.current = props;
        return (
            <textarea
                data-testid="monaco-diff-editor"
                value={props.modified ?? ''}
                readOnly={props.options?.readOnly === true}
                onChange={() => undefined}
            />
        );
    },
}));

vi.mock('@/themes/themeUtils', () => ({
    loadMonacoTheme: vi.fn(),
}));

const mockEditorTheme: {current: Theme} = {
    current: {id: 'tabularis-dark'} as unknown as Theme,
};

vi.mock('@/hooks/useEditorTheme', () => ({
    useEditorTheme: () => mockEditorTheme.current,
}));

describe('CellDiffEditor', () => {
    beforeEach(() => {
        lastProps.current = null;
        vi.clearAllMocks();
    });

    it.each(['json', 'sql'] as const)(
        'keeps wrapping enabled by default for %s diffs without a wrap prop',
        (language) => {
            render(
                <CellDiffEditor
                    original="before"
                    modified="after"
                    language={language}
                    readOnly
                    renderSideBySide={language === 'sql'}
                />,
            );

            expect(lastProps.current?.options).toMatchObject({
                wordWrap: 'on',
                diffWordWrap: 'on',
            });
        },
    );

    it('keeps the diff visible and updates editability without remounting', () => {
        const {rerender} = render(<CellDiffEditor original="before" modified="after" />);
        const editor = screen.getByTestId('monaco-diff-editor');
        expect(editor).not.toHaveAttribute('readonly');

        rerender(<CellDiffEditor original="before" modified="after" readOnly />);
        expect(screen.getByTestId('monaco-diff-editor')).toBe(editor);
        expect(editor).toHaveAttribute('readonly');
        expect(editor).toHaveValue('after');

        rerender(<CellDiffEditor original="before" modified="after" />);
        expect(editor).not.toHaveAttribute('readonly');
    });

    it.each([false, true])(
        'updates both diff wrapping options without remounting the mocked editor (side-by-side: %s)',
        (renderSideBySide) => {
            const props = {
                original: 'original content',
                modified: 'modified content',
                language: 'json' as const,
                renderSideBySide,
            };
            const {rerender} = render(<CellDiffEditor {...props} />);
            const editor = screen.getByTestId('monaco-diff-editor') as HTMLTextAreaElement;

            expect(lastProps.current?.options).toMatchObject({
                wordWrap: 'on',
                diffWordWrap: 'on',
            });
            // These textarea values only show that the mocked editor node is reused after rerender.
            editor.focus();
            editor.scrollTop = 16;
            editor.setSelectionRange(1, 6);

            rerender(<CellDiffEditor {...props} wrapLines={false} />);

            expect(lastProps.current?.options).toMatchObject({
                wordWrap: 'off',
                diffWordWrap: 'off',
            });
            expect(screen.getByTestId('monaco-diff-editor')).toBe(editor);
            expect(editor.scrollTop).toBe(16);
            expect(editor.selectionStart).toBe(1);
            expect(editor.selectionEnd).toBe(6);
            expect(editor).toHaveValue('modified content');
        },
    );

    it('takes the models out of the editor before they are disposed', () => {
        const steps: string[] = [];
        const model = (name: string) => ({dispose: () => steps.push(`dispose ${name}`)});
        const {unmount} = render(<CellDiffEditor original="before" modified="after" />);
        lastProps.current?.onMount?.(
            {
                getModel: () => ({original: model('original'), modified: model('modified')}),
                setModel: (value: unknown) => steps.push(`set ${String(value)}`),
            },
            {},
        );
        unmount();
        expect(steps).toEqual(['set null', 'dispose original', 'dispose modified']);
    });
});
