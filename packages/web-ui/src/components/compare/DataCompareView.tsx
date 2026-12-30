import {useCallback, useEffect, useLayoutEffect, useMemo, useRef} from 'react';
import {useTranslation} from 'react-i18next';
import {GitCompareArrows, Info, Loader2, TriangleAlert} from 'lucide-react';
import type {CompareIssue} from '@/api/contract';
import {InlineBanner} from '@/components/ui/InlineBanner';
import {useCompareDatabases} from '@/hooks/useCompareDatabases';
import {useComparePlan} from '@/hooks/useComparePlan';
import {useCompareSession} from '@/hooks/useCompareSession';
import {useDatabase} from '@/hooks/useDatabase';
import {useDriverManifests} from '@/hooks/useDriverManifests';
import {useOpenConsole} from '@/hooks/useOpenConsole';
import {useSettings} from '@/hooks/useSettings';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {Tab} from '@/types/editor';
import {
    compareIssueKey,
    compareTabTitle,
    createCompareConfig,
    isCompareBlocked,
    isCompareReady,
    sameComparison,
    type CompareConfig,
    type CompareSideConfig,
} from '@/utils/dataCompare';
import {
    cancelCompare,
    getCompareSession,
    startCompare,
    updateCompareSession,
} from '@/utils/dataCompareStore';
import {isMultiDatabaseCapable, isSchemaBasedMultiDbCapable} from '@/utils/database';
import {findDriverManifest} from '@/utils/driverCapabilities';
import {getNullDisplayLabel} from '@/utils/nullDisplay';
import {manualCommitSupport} from '@/utils/transactionMode';
import {CompareResults} from './CompareResults';
import {CompareSetup} from './CompareSetup';

interface DataCompareViewProps {
    tab: Tab;
    updateTab: (id: string, change: Partial<Tab>) => void;
    isActive: boolean;
    isPaneFocused?: boolean;
}

/** The tab that compares the rows of two tables. */
export function DataCompareView({
    tab,
    updateTab,
    isActive,
    isPaneFocused = true,
}: DataCompareViewProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const {connections} = useDatabase();
    const drivers = useDriverManifests();
    const {settings} = useSettings();
    const openConsole = useOpenConsole();
    const session = useCompareSession(tab.id);
    const config = useMemo(() => tab.compareConfig ?? createCompareConfig(), [tab.compareConfig]);
    const databases = {
        source: useCompareDatabases(config.source.connectionId, isActive),
        target: useCompareDatabases(config.target.connectionId, isActive),
    };
    const ready = isCompareReady(config, databases);
    const {
        plan,
        error: planError,
        loading: planning,
        reload: reloadPlan,
        unchecked,
        answer: planAnswer,
    } = useComparePlan(config, {active: isActive, ready});
    const running = session.run !== null;
    const defaultTitle = t('dataCompare.tabTitle');

    // Both sides can complete themselves in the same moment, so a change starts
    // from the latest config and not from the one of the last render.
    const latest = useRef(config);
    useLayoutEffect(() => {
        latest.current = config;
    }, [config]);
    const change = useCallback(
        (update: (config: CompareConfig) => CompareConfig) => {
            const next = update(latest.current);
            latest.current = next;
            updateTab(tab.id, {
                compareConfig: next,
                title: compareTabTitle(next, defaultTitle),
            });
            // How the run of another setup ended says nothing about this one.
            const {error, cancelled} = getCompareSession(tab.id);
            if (error !== null || cancelled) {
                updateCompareSession(tab.id, {error: null, cancelled: false});
            }
        },
        [defaultTitle, tab.id, updateTab],
    );

    // The spinner of the tab.
    useEffect(() => {
        if ((tab.isLoading ?? false) !== running) updateTab(tab.id, {isLoading: running});
    }, [running, tab.id, tab.isLoading, updateTab]);

    const capabilitiesOf = (side: CompareSideConfig) => {
        const driver = connections.find((c) => c.id === side.connectionId)?.params.driver;
        return driver ? findDriverManifest(driver, drivers)?.capabilities : undefined;
    };

    // `read` is what the comparison read. The connection can have another
    // database by now.
    const databaseOf = (side: CompareSideConfig, read?: string) => {
        const capabilities = capabilitiesOf(side);
        // Elsewhere it is a file, or nothing.
        const hasNamedDatabase =
            isMultiDatabaseCapable(capabilities) || isSchemaBasedMultiDbCapable(capabilities);
        return side.database || (hasNamedDatabase && read) || '';
    };

    const describe = (side: CompareSideConfig, read?: string) => {
        const connection = connections.find((c) => c.id === side.connectionId);
        const table = [databaseOf(side, read), side.schema, side.table].filter(Boolean).join('.');
        return `${connection?.name ?? ''} · ${table}`;
    };

    const openScript = async (sql: string, manualCommit: boolean) => {
        if (!session.result) return;
        const {config: compared, value} = session.result;
        const {target} = compared;
        const {connectionId, schema, table} = target;
        const database = databaseOf(target, value.reference.targetDatabase);
        // Where a connection browses databases without schemas, a tab names
        // its database as the schema.
        const flat = isMultiDatabaseCapable(capabilitiesOf(target));
        await openConsole({
            connectionId,
            tab: {
                title: t('dataCompare.script.tabTitle', {table}),
                query: sql,
                ...(manualCommit && {transactionMode: 'manual' as const}),
                ...(flat
                    ? database && {schema: database}
                    : {...(schema && {schema}), ...(database && {database})}),
            },
        });
    };

    const issue = ({code, column}: CompareIssue) =>
        t(compareIssueKey({code}), {code, column: column ?? ''});
    const {result, run} = session;
    const isStale = result !== null && !sameComparison(result.config, config);
    const shownWarnings = new Set(plan?.warnings.map(issue));

    const mounted = useRef(false);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const start = async () => {
        const asked = latest.current;
        if (unchecked) {
            // The click that leaves a filter comes before the check of it. What
            // the filter could do has to be read before it is run.
            const checked = await planAnswer();
            const isNew = (item: CompareIssue) =>
                item.code === 'filterCanWrite' && !shownWarnings.has(issue(item));
            if (!mounted.current || latest.current !== asked || !checked) return;
            if (isCompareBlocked(checked) || checked.warnings.some(isNew)) return;
        }
        await startCompare(client, tab.id, asked);
        reloadPlan();
    };

    const errors = [...new Set([planError, session.error])].filter((error) => error !== null);

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
            <CompareSetup
                config={config}
                databases={databases}
                plan={plan}
                planning={planning}
                isActive={isActive}
                running={running}
                cancelling={run?.cancelling ?? false}
                isFresh={result !== null && !isStale}
                onChange={change}
                onReload={() => {
                    databases.source.reload();
                    databases.target.reload();
                    reloadPlan();
                }}
                onRun={() => void start()}
                onCancel={() => void cancelCompare(client, tab.id)}
            />
            {errors.map((error) => (
                <InlineBanner
                    key={error}
                    tone="red"
                    role="alert"
                    icon={<TriangleAlert size={14} />}
                >
                    <span className="whitespace-pre-wrap break-words">{error}</span>
                </InlineBanner>
            ))}
            {plan && plan.issues.length > 0 && (
                <InlineBanner tone="red" role="alert" icon={<TriangleAlert size={14} />}>
                    {plan.issues.map((item) => (
                        <p key={`${item.code}-${item.column ?? ''}`}>{issue(item)}</p>
                    ))}
                </InlineBanner>
            )}
            {plan && plan.warnings.length > 0 && (
                <InlineBanner tone="amber" icon={<TriangleAlert size={14} />}>
                    {plan.warnings.map((item) => (
                        <p key={`${item.code}-${item.column ?? ''}`}>{issue(item)}</p>
                    ))}
                </InlineBanner>
            )}
            {isStale && !running && (
                <InlineBanner tone="neutral" role="status" icon={<Info size={14} />}>
                    {t('dataCompare.stale')}
                </InlineBanner>
            )}
            {session.cancelled && !running && (
                <InlineBanner tone="neutral" role="status" icon={<Info size={14} />}>
                    {t('dataCompare.cancelled')}
                </InlineBanner>
            )}
            {run && (
                <InlineBanner tone="neutral" icon={<Loader2 size={14} className="animate-spin" />}>
                    {run.cancelling
                        ? t('dataCompare.stopping')
                        : run.progress?.phase === 'checkingMissing'
                          ? t('dataCompare.checkingMissing')
                          : t('dataCompare.progress', {
                                source: (run.progress?.source_rows ?? 0).toLocaleString(),
                                target: (run.progress?.target_rows ?? 0).toLocaleString(),
                                differences: (run.progress?.differences ?? 0).toLocaleString(),
                            })}
                </InlineBanner>
            )}
            {/* Next to the progress of another setup, the old result would look like its own. */}
            {result && !(isStale && running) ? (
                <CompareResults
                    key={result.value.reference.compareId}
                    tabId={tab.id}
                    session={session}
                    result={result}
                    titles={{
                        source: describe(
                            result.config.source,
                            result.value.reference.sourceDatabase,
                        ),
                        target: describe(
                            result.config.target,
                            result.value.reference.targetDatabase,
                        ),
                    }}
                    warnings={result.value.warnings
                        .filter((warning) => !shownWarnings.has(issue(warning)))
                        .map(issue)}
                    scriptBlocked={isStale || running}
                    nullLabel={getNullDisplayLabel(settings.nullDisplay, t('dataGrid.null'))}
                    ownsShortcuts={isActive && isPaneFocused}
                    manualCommit={
                        result.value.script === 'available' &&
                        manualCommitSupport(capabilitiesOf(result.config.target)) === 'supported'
                    }
                    onOpenScript={openScript}
                />
            ) : running ? null : (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 py-12 text-center">
                    <GitCompareArrows size={32} aria-hidden="true" className="text-muted" />
                    <h2 className="text-sm font-semibold text-primary">
                        {ready ? t('dataCompare.readyTitle') : t('dataCompare.emptyTitle')}
                    </h2>
                    <p className="max-w-md text-xs text-secondary">{t('dataCompare.emptyHint')}</p>
                </div>
            )}
        </div>
    );
}
