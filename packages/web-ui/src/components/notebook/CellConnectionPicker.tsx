import {useMemo} from 'react';
import {useTranslation} from 'react-i18next';
import {useDatabase} from '@/hooks/useDatabase';
import type {CellConnectionProblem} from '@/utils/notebookCellConnection';
import {CompactSelect, type CompactSelectOption} from './CompactSelect';

interface CellConnectionPickerProps {
    /** The cell's own connection; absent when it runs on the notebook connection. */
    connectionId?: string;
    /** Other open connections the cell can run on. */
    options: ReadonlyArray<{id: string; name: string}>;
    problem?: CellConnectionProblem;
    /** `''` runs the cell on the notebook connection again. */
    onChange: (connectionId: string) => void;
}

/** Picks the connection one SQL cell runs on, next to its database picker. */
export function CellConnectionPicker({
    connectionId,
    options,
    problem,
    onChange,
}: CellConnectionPickerProps) {
    const {t} = useTranslation();
    const {connections} = useDatabase();
    const selectOptions = useMemo(() => {
        const list: CompactSelectOption[] = [
            {value: '', label: t('editor.notebook.connection.notebook')},
            ...options.map(({id, name}) => ({value: id, label: name})),
        ];
        // Keep a closed or deleted connection visible: the cell does not run elsewhere.
        if (connectionId && !options.some(({id}) => id === connectionId)) {
            const name = connections?.find(({id}) => id === connectionId)?.name;
            list.push({
                value: connectionId,
                label:
                    problem === 'missing' || !name
                        ? t('editor.notebook.connection.missing')
                        : t('editor.notebook.connection.closed', {name}),
                disabled: true,
            });
        }
        return list;
    }, [connectionId, connections, options, problem, t]);

    return (
        <CompactSelect
            value={connectionId ?? ''}
            onChange={onChange}
            options={selectOptions}
            ariaLabel={t('editor.notebook.connection.label')}
            invalid={!!problem}
            className="max-w-[160px]"
        />
    );
}
