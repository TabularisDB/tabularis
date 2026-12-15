import {VIM_STATUS_LINE_HEIGHT} from '@/utils/editorLayout';
import {useState, useCallback} from 'react';
import {useTranslation} from 'react-i18next';
import type {OnMount} from '@monaco-editor/react';
import {SqlEditorWrapper} from '@/components/ui/SqlEditorWrapper';
import {useSettings} from '@/hooks/useSettings';
import {NotebookAiButtons} from './NotebookAiButtons';
import {CellSectionHeader} from './CellSectionHeader';

interface SqlCellEditorProps {
    cellId: string;
    content: string;
    onContentChange: (content: string) => void;
    onRun: () => void;
    connectionId: string;
    schema?: string;
    collapsed?: boolean;
    onToggleCollapse: () => void;
}

export function SqlCellEditor({
    cellId,
    content,
    onContentChange,
    onRun,
    connectionId,
    schema,
    collapsed,
    onToggleCollapse,
}: SqlCellEditorProps) {
    const {settings} = useSettings();
    const {t} = useTranslation();
    const [editorHeight, setEditorHeight] = useState(60);
    const onMount: OnMount = useCallback((editor) => {
        const sync = () => setEditorHeight(Math.max(60, editor.getContentHeight()));
        editor.onDidContentSizeChange(sync);
        sync();
    }, []);

    return (
        <div className="min-w-0 max-w-full">
            <CellSectionHeader
                label={t('editor.notebook.sectionQuery')}
                collapsed={!!collapsed}
                onToggle={onToggleCollapse}
                divider={false}
            />
            {!collapsed && (
                <div
                    className="notebook-sql-editor relative min-w-0 max-w-full"
                    style={{
                        height:
                            editorHeight + (settings.editorVimMode ? VIM_STATUS_LINE_HEIGHT : 0),
                    }}
                >
                    <SqlEditorWrapper
                        height="100%"
                        initialValue={content}
                        onChange={onContentChange}
                        onRun={onRun}
                        onMount={onMount}
                        editorKey={`notebook-${cellId}`}
                        options={{
                            padding: {top: 8, bottom: 8},
                            lineNumbers: 'off',
                            scrollbar: {alwaysConsumeMouseWheel: false},
                        }}
                    />
                    {settings.aiEnabled && (
                        <NotebookAiButtons
                            content={content}
                            onInsert={onContentChange}
                            connectionId={connectionId}
                            schema={schema}
                        />
                    )}
                </div>
            )}
        </div>
    );
}
