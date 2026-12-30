import {useCallback, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {
    ArrowLeftRight,
    ChevronDown,
    ChevronRight,
    GitCompareArrows,
    RefreshCw,
    Square,
} from 'lucide-react';
import clsx from 'clsx';
import type {CompareOptions, DataComparePlan} from '@/api/contract';
import type {CompareDatabases} from '@/hooks/useCompareDatabases';
import {useCompareTables} from '@/hooks/useCompareTables';
import {useDatabase} from '@/hooks/useDatabase';
import {useDriverManifests} from '@/hooks/useDriverManifests';
import {
    browsedDatabases,
    chosenColumns,
    comparableConnections,
    isCompareBlocked,
    swapSides,
    toggleIgnoredColumn,
    toggleKeyColumn,
    withSide,
    withSourceTable,
    type CompareConfig,
    type CompareSide,
    type CompareSideConfig,
} from '@/utils/dataCompare';
import {findDriverManifest} from '@/utils/driverCapabilities';
import {CompareColumns} from './CompareColumns';
import {CompareSidePicker} from './CompareSidePicker';
import {BUTTON, CHECKBOX, ICON_BUTTON, PRIMARY_BUTTON} from './compareStyles';

const TEXT_OPTIONS: readonly (keyof CompareOptions)[] = [
    'ignoreCase',
    'trimWhitespace',
    'emptyEqualsNull',
];

interface CompareSetupProps {
    config: CompareConfig;
    databases: Record<CompareSide, CompareDatabases>;
    plan: DataComparePlan | null;
    planning: boolean;
    isActive: boolean;
    running: boolean;
    cancelling: boolean;
    /** The result shown is the one of this setup. */
    isFresh: boolean;
    onChange: (change: (config: CompareConfig) => CompareConfig) => void;
    /** Asks the servers again, after a failure or a change to a table. */
    onReload: () => void;
    onRun: () => void;
    onCancel: () => void;
}

/** What is compared, by which key, and how. */
export function CompareSetup({
    config,
    databases,
    plan,
    planning,
    isActive,
    running,
    cancelling,
    isFresh,
    onChange,
    onReload,
    onRun,
    onCancel,
}: CompareSetupProps) {
    const {t} = useTranslation();
    const {connections} = useDatabase();
    const drivers = useDriverManifests();
    const [columnsOpen, setColumnsOpen] = useState(false);
    const choices = useMemo(
        () => comparableConnections(connections, drivers),
        [connections, drivers],
    );
    const onSource = useCallback(
        (change: Partial<CompareSideConfig>) => onChange((c) => withSide(c, 'source', change)),
        [onChange],
    );
    const onTarget = useCallback(
        (change: Partial<CompareSideConfig>) => onChange((c) => withSide(c, 'target', change)),
        [onChange],
    );
    const {reload: reloadSource, ...source} = useCompareTables(
        config.source,
        {active: isActive, needsDatabase: databases.source.required},
        '',
        onSource,
    );
    const {reload: reloadTarget, ...target} = useCompareTables(
        config.target,
        {active: isActive, needsDatabase: databases.target.required},
        config.source.table,
        onTarget,
    );
    // The database of the other side is the likely one.
    const defaultDatabase = (other: CompareSideConfig) => (connectionId: string) => {
        const connection = choices.find(({id}) => id === connectionId);
        const manifest = connection && findDriverManifest(connection.params.driver, drivers);
        const names = browsedDatabases(connection, manifest?.capabilities) ?? [];
        return names.includes(other.database) ? other.database : (names[0] ?? '');
    };

    const columns = plan && chosenColumns(plan, config);
    const keyNames = columns?.filter((column) => column.isKey).map((c) => c.sourceName);
    const comparedColumns = columns?.filter((column) => !column.ignored).length;

    return (
        <div className="flex shrink-0 flex-col gap-2">
            <div className="flex flex-wrap items-stretch gap-2">
                <CompareSidePicker
                    side="source"
                    value={config.source}
                    connections={choices}
                    databases={databases.source}
                    defaultDatabase={defaultDatabase(config.target)}
                    {...source}
                    disabled={running}
                    onChange={(change) =>
                        change.table !== undefined &&
                        change.connectionId === undefined &&
                        change.schema === undefined
                            ? onChange((c) => withSourceTable(c, change.table ?? '', target.tables))
                            : onSource(change)
                    }
                />
                <button
                    type="button"
                    className={`${ICON_BUTTON} self-center`}
                    disabled={running}
                    onClick={() => onChange((c) => swapSides(c, plan?.columns))}
                    aria-label={t('dataCompare.swap')}
                    title={t('dataCompare.swap')}
                >
                    <ArrowLeftRight size={16} />
                </button>
                <CompareSidePicker
                    side="target"
                    value={config.target}
                    connections={choices}
                    databases={databases.target}
                    defaultDatabase={defaultDatabase(config.source)}
                    {...target}
                    disabled={running}
                    onChange={onTarget}
                />
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <button
                    type="button"
                    className={BUTTON}
                    aria-expanded={columnsOpen && plan !== null}
                    disabled={!plan}
                    onClick={() => setColumnsOpen((open) => !open)}
                >
                    {columnsOpen && plan ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    {plan
                        ? t('dataCompare.columnsSummary', {
                              key: keyNames?.join(', ') || t('dataCompare.noKey'),
                              compared: comparedColumns,
                              total: plan.columns.length,
                          })
                        : t('dataCompare.columns')}
                </button>
                <fieldset
                    className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-secondary"
                    disabled={running}
                >
                    <legend className="sr-only">{t('dataCompare.textOptions')}</legend>
                    {TEXT_OPTIONS.map((option) => (
                        <label key={option} className="flex items-center gap-1.5">
                            <input
                                type="checkbox"
                                className={CHECKBOX}
                                checked={config.options[option]}
                                onChange={(event) => {
                                    const {checked} = event.target;
                                    onChange((c) => ({
                                        ...c,
                                        options: {...c.options, [option]: checked},
                                    }));
                                }}
                            />
                            {t(`dataCompare.${option}`)}
                        </label>
                    ))}
                </fieldset>
                <div className="ml-auto flex items-center gap-2">
                    <button
                        type="button"
                        className={ICON_BUTTON}
                        disabled={running || planning}
                        onClick={() => {
                            reloadSource();
                            reloadTarget();
                            onReload();
                        }}
                        aria-label={t('dataCompare.reload')}
                        title={t('dataCompare.reload')}
                    >
                        <RefreshCw size={14} className={clsx(planning && 'animate-spin')} />
                    </button>
                    {running ? (
                        <button
                            type="button"
                            className={BUTTON}
                            disabled={cancelling}
                            onClick={onCancel}
                        >
                            <Square size={13} fill="currentColor" />
                            {cancelling ? t('dataCompare.stopping') : t('dataCompare.stop')}
                        </button>
                    ) : (
                        <button
                            type="button"
                            className={isFresh ? BUTTON : PRIMARY_BUTTON}
                            disabled={isCompareBlocked(plan)}
                            onClick={onRun}
                        >
                            <GitCompareArrows size={15} />
                            {isFresh ? t('dataCompare.runAgain') : t('dataCompare.run')}
                        </button>
                    )}
                </div>
            </div>
            {columnsOpen && plan && columns && (
                <CompareColumns
                    plan={plan}
                    columns={columns}
                    disabled={running}
                    onToggleKey={(name) =>
                        onChange((c) => ({...c, keyColumns: toggleKeyColumn(plan, c, name)}))
                    }
                    onToggleCompared={(name) =>
                        onChange((c) => ({...c, ignoredColumns: toggleIgnoredColumn(c, name)}))
                    }
                />
            )}
        </div>
    );
}
