import {useEffect, useRef} from 'react';
import type {BeforeMount, OnValidate} from '@monaco-editor/react';
import {MonacoEditor} from './LazyMonaco';
import type * as MonacoTypes from 'monaco-editor';
import {useEditorTheme} from '@/hooks/useEditorTheme';
import {loadMonacoTheme} from '@/themes/themeUtils';
import {getMonacoThemeId} from '@/themes/themeRuntime';

interface CellCodeEditorProps {
    value: string;
    onChange: (text: string) => void;
    onValidate?: (markers: MonacoTypes.editor.IMarker[]) => void;
    height?: string | number;
    readOnly?: boolean;
    language?: 'json' | 'xml' | 'plaintext';
    wrapLines?: boolean;
}

export const CellCodeEditor = ({
    value,
    onChange,
    onValidate,
    height = '100%',
    readOnly = false,
    language = 'json',
    wrapLines = true,
}: CellCodeEditorProps) => {
    const editorTheme = useEditorTheme();
    const monacoRef = useRef<typeof MonacoTypes | null>(null);

    useEffect(() => {
        if (monacoRef.current) {
            loadMonacoTheme(editorTheme, monacoRef.current);
        }
    }, [editorTheme]);

    const handleBeforeMount: BeforeMount = (monaco) => {
        monacoRef.current = monaco;
        loadMonacoTheme(editorTheme, monaco);
    };

    const handleChange = (next: string | undefined) => {
        onChange(next ?? '');
    };

    const handleValidate: OnValidate = (markers) => {
        onValidate?.(markers);
    };

    return (
        <MonacoEditor
            height={height}
            language={language}
            theme={getMonacoThemeId(editorTheme.id)}
            value={value}
            beforeMount={handleBeforeMount}
            onChange={handleChange}
            onValidate={handleValidate}
            options={{
                readOnly,
                minimap: {enabled: false},
                lineNumbers: 'on',
                automaticLayout: true,
                formatOnPaste: language === 'json',
                scrollBeyondLastLine: false,
                wordWrap: wrapLines ? 'on' : 'off',
                wrappingIndent: 'indent',
            }}
        />
    );
};
