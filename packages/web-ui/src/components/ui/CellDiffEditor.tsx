import {useEffect, useLayoutEffect, useRef} from 'react';
import type {DiffOnMount} from '@monaco-editor/react';
import {MonacoDiffEditor as DiffEditor} from './LazyMonaco';
import type * as MonacoTypes from 'monaco-editor';
import {useEditorTheme} from '@/hooks/useEditorTheme';
import {loadMonacoTheme} from '@/themes/themeUtils';
import {getMonacoThemeId} from '@/themes/themeRuntime';

interface CellDiffEditorProps {
    original: string;
    modified: string;
    onChange?: (next: string) => void;
    height?: string | number;
    readOnly?: boolean;
    renderSideBySide?: boolean;
    language?: 'json' | 'plaintext' | 'sql';
    wrapLines?: boolean;
}

export const CellDiffEditor = ({
    original,
    modified,
    onChange,
    height = '100%',
    readOnly = false,
    renderSideBySide = false,
    language = 'json',
    wrapLines = true,
}: CellDiffEditorProps) => {
    const editorTheme = useEditorTheme();
    const monacoRef = useRef<typeof MonacoTypes | null>(null);

    useEffect(() => {
        if (monacoRef.current) {
            loadMonacoTheme(editorTheme, monacoRef.current);
        }
    }, [editorTheme]);

    const editorRef = useRef<MonacoTypes.editor.IStandaloneDiffEditor | null>(null);

    // The wrapper disposes the models while the editor still shows them, which
    // Monaco reports as an error. Taking them out first avoids that.
    useLayoutEffect(
        () => () => {
            const models = editorRef.current?.getModel();
            if (!models) return;
            editorRef.current?.setModel(null);
            models.original.dispose();
            models.modified.dispose();
        },
        [renderSideBySide],
    );

    const handleMount: DiffOnMount = (editor, monaco) => {
        monacoRef.current = monaco;
        editorRef.current = editor;
        loadMonacoTheme(editorTheme, monaco);

        if (onChange) {
            editor.getModifiedEditor().onDidChangeModelContent(() => {
                onChange(editor.getModifiedEditor().getValue());
            });
        }
    };

    return (
        <DiffEditor
            key={renderSideBySide ? 'sbs' : 'inline'}
            height={height}
            language={language}
            theme={getMonacoThemeId(editorTheme.id)}
            original={original}
            modified={modified}
            onMount={handleMount}
            options={{
                originalEditable: false,
                readOnly,
                renderSideBySide,
                useInlineViewWhenSpaceIsLimited: false,
                minimap: {enabled: false},
                lineNumbers: 'on',
                automaticLayout: true,
                scrollBeyondLastLine: false,
                wordWrap: wrapLines ? 'on' : 'off',
                wrappingIndent: 'indent',
                diffWordWrap: wrapLines ? 'on' : 'off',
                renderOverviewRuler: false,
            }}
        />
    );
};
