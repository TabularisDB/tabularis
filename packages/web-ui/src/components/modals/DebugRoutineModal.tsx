import {useCallback, useEffect, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {
    ArrowDownToDot,
    ArrowUpFromDot,
    Bug,
    CornerUpRight,
    Eye,
    Loader2,
    Play,
    RefreshCw,
    Square,
    TriangleAlert,
    Variable,
} from 'lucide-react';
import {Chip} from '@/components/ui/Chip';
import {ThemeDialogButton} from '@/components/ui/ThemeDialogButton';
import {Inspector, ValueRow} from './routineDebug/Inspector';
import {SourcePane} from './routineDebug/SourcePane';
import {ThemeDialog} from '@/components/ui/ThemeDialog';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {useDatabase} from '@/hooks/useDatabase';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';
import {useProductionGuard} from '@/hooks/useProductionGuard';
import type {RoutineInfo} from '@/contexts/DatabaseContext';
import type {DebugCommand, DebugResponse} from '@/types/routineDebug';
import {isCallParameter, isOutputOnly, type RoutineParameterInfo} from '@/utils/routineCall';

const executionTones = {
    paused: 'warning',
    running: 'primary',
    completed: 'success',
    failed: 'danger',
    unknown: 'neutral',
    cancelled: 'neutral',
} as const;

interface Props {
    connectionId: string;
    routine: RoutineInfo;
    schema: string;
    database: string;
    onClose: () => void;
}

export const DebugRoutineModal = ({connectionId, routine, schema, database, onClose}: Props) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const {activeCapabilities} = useDatabase();
    const syntax = resolveSqlSyntax(activeCapabilities);
    const guardProductionWrite = useProductionGuard();
    const [parameters, setParameters] = useState<RoutineParameterInfo[] | null>(null);
    const [values, setValues] = useState<Record<number, string | null>>({});
    const [response, setResponse] = useState<DebugResponse | null>(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [hasStarted, setHasStarted] = useState(false);
    const started = useRef(false);
    const sessionId = useRef<string | null>(null);
    const sessionConnectionId = useRef(connectionId);
    const pending = useRef(0);
    const mounted = useRef(false);
    const latestClient = useRef(client);
    const snapshot = response?.kind === 'session' ? response.session : null;
    const paused = snapshot?.execution === 'paused';
    const released = snapshot?.resources === 'released';
    const source = response?.kind === 'preview' ? response.source : snapshot?.source;
    useEffect(() => {
        let active = true;
        client
            .call('get_routine_parameters', {
                connectionId,
                routineName: routine.name,
                schema,
                database,
                ...(routine.identity_args != null ? {identityArgs: routine.identity_args} : {}),
            })
            .then((result) => {
                if (active)
                    setParameters(result.filter((p) => isCallParameter(p) && !isOutputOnly(p)));
            })
            .catch((err: unknown) => {
                if (active) setError(String(err));
            });
        return () => {
            active = false;
        };
    }, [client, connectionId, routine.name, routine.identity_args, schema, database]);

    useEffect(() => {
        latestClient.current = client;
    }, [client]);

    const stopSession = useCallback((id: string, owningConnectionId: string) => {
        void latestClient.current
            .call('routine_debug', {
                connectionId: owningConnectionId,
                version: 1,
                command: {action: 'stop', session_id: id},
            })
            .catch((err: unknown) =>
                console.error('Routine debugger cleanup could not confirm resource release:', err),
            );
    }, []);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            const id = sessionId.current;
            sessionId.current = null;
            if (id) stopSession(id, sessionConnectionId.current);
        };
    }, [stopSession]);

    const send = async (command: DebugCommand) => {
        pending.current += 1;
        setBusy(true);
        setError('');
        try {
            const next = await client.call('routine_debug', {connectionId, version: 1, command});
            if (!mounted.current) {
                if (next.kind === 'preview') stopSession(next.preview_id, connectionId);
                return;
            }
            if (next.kind === 'preview') {
                sessionId.current = next.preview_id;
                sessionConnectionId.current = connectionId;
            }
            if (next.kind === 'session' && next.session.resources === 'released')
                sessionId.current = null;
            setResponse((previous) =>
                previous?.kind === 'session' &&
                next.kind === 'session' &&
                previous.session.revision > next.session.revision
                    ? previous
                    : next,
            );
            return next;
        } catch (err) {
            if (mounted.current) setError(`${t('routineDebug.uncertain')} ${String(err)}`);
        } finally {
            pending.current -= 1;
            if (mounted.current) setBusy(pending.current > 0);
        }
    };

    const close = () => {
        if (sessionId.current && started.current && !released) {
            void send({action: 'stop', session_id: sessionId.current}).then((next) => {
                if (next?.kind === 'session' && next.session.resources === 'released') onClose();
            });
            return;
        }
        onClose();
    };

    const preview = response?.kind === 'preview' ? response : null;
    const disabled = busy || !paused || released;
    const actionClass =
        'inline-flex items-center justify-center gap-1.5 rounded-md px-2.5 py-2 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch pointer-coarse:min-w-touch';
    const run = async (mode?: 'into' | 'over' | 'out') => {
        if (!(await guardProductionWrite(connectionId)) || !sessionId.current) return;
        await send(
            mode
                ? {action: 'step', mode, session_id: sessionId.current}
                : {action: 'continue', session_id: sessionId.current},
        );
    };
    const warning = (
        <div className="flex items-start gap-3 rounded-lg border border-default bg-base p-3 text-xs leading-relaxed text-secondary">
            <TriangleAlert size={16} aria-hidden className="mt-0.5 shrink-0 text-accent-warning" />
            <p>{t('routineDebug.warning')}</p>
        </div>
    );
    const controls = hasStarted && !released && (
        <div className="flex flex-wrap items-center gap-1 border-b border-default bg-elevated px-3 py-2 max-md:gap-0.5 max-md:px-1.5">
            <button
                type="button"
                className={`${actionClass} md:me-1 bg-accent-success text-on-accent-success enabled:hover:underline`}
                disabled={disabled}
                onClick={() => void run()}
                aria-label={t('routineDebug.continue')}
                title={t('routineDebug.continue')}
            >
                <Play size={15} fill="currentColor" aria-hidden />
                <span className="max-md:sr-only">{t('routineDebug.continue')}</span>
            </button>
            {(
                [
                    ['into', ArrowDownToDot],
                    ['over', CornerUpRight],
                    ['out', ArrowUpFromDot],
                ] as const
            ).map(([mode, Icon]) => (
                <button
                    type="button"
                    key={mode}
                    className={`${actionClass} text-primary enabled:hover:bg-surface-secondary`}
                    disabled={disabled}
                    onClick={() => void run(mode)}
                    title={t(`routineDebug.${mode}`)}
                    aria-label={t(`routineDebug.${mode}`)}
                >
                    <Icon size={16} aria-hidden className="text-accent" />
                    <span className="max-lg:sr-only">{t(`routineDebug.${mode}`)}</span>
                </button>
            ))}
            <button
                type="button"
                className={`${actionClass} ms-auto text-secondary enabled:hover:bg-surface-secondary`}
                disabled={busy}
                aria-label={t('routineDebug.status')}
                title={t('routineDebug.status')}
                onClick={() => {
                    if (sessionId.current)
                        void send({action: 'status', session_id: sessionId.current});
                }}
            >
                <RefreshCw size={15} aria-hidden />
                <span className="max-lg:sr-only">{t('routineDebug.status')}</span>
            </button>
            <button
                type="button"
                className={`${actionClass} border border-accent-error text-primary hover:bg-surface-secondary`}
                aria-label={t('routineDebug.stop')}
                title={t('routineDebug.stop')}
                onClick={() => {
                    if (sessionId.current)
                        void send({action: 'stop', session_id: sessionId.current});
                }}
            >
                <Square size={13} fill="currentColor" className="text-accent-error" aria-hidden />
                <span className="max-lg:sr-only">{t('routineDebug.stop')}</span>
            </button>
        </div>
    );
    const alert = (error || snapshot?.error) && (
        <div className="max-h-[20dvh] overflow-auto border-s-4 border-accent-error bg-elevated px-4 py-3 text-sm [overflow-wrap:anywhere]">
            <div role="alert" className="whitespace-pre-wrap">
                {error || snapshot?.error}
            </div>
            {error && hasStarted && !released && (
                <ThemeDialogButton className="mt-2" onClick={onClose}>
                    {t('routineDebug.closeUnconfirmed')}
                </ThemeDialogButton>
            )}
        </div>
    );

    return (
        <ThemeDialog
            isOpen
            onClose={close}
            icon={<Bug size={21} aria-hidden />}
            widthClass={`max-md:[&_h2]:text-sm ${response ? 'w-[1200px]' : 'w-[580px]'}`}
            title={`${t('routineDebug.title')} · ${schema}.${routine.name}`}
            subtitle={[database, routine.routine_type, routine.identity_args]
                .filter(Boolean)
                .join('  /  ')}
            footer={
                !response ? (
                    <>
                        <ThemeDialogButton className="pointer-coarse:min-h-touch" onClick={close}>
                            {t('common.cancel')}
                        </ThemeDialogButton>
                        <ThemeDialogButton
                            variant="primary"
                            className="pointer-coarse:min-h-touch"
                            icon={<Eye size={16} aria-hidden />}
                            busy={busy}
                            disabled={parameters === null}
                            onClick={() =>
                                void send({
                                    action: 'preview',
                                    target: {
                                        database,
                                        schema,
                                        name: routine.name,
                                        routine_type: routine.routine_type,
                                        identity_args: routine.identity_args ?? '',
                                    },
                                    arguments: (parameters ?? []).map(
                                        ({ordinal_position: position}) => ({
                                            position,
                                            value:
                                                values[position] === undefined
                                                    ? ''
                                                    : values[position],
                                        }),
                                    ),
                                })
                            }
                        >
                            {t('routineDebug.preview')}
                        </ThemeDialogButton>
                    </>
                ) : preview ? (
                    <ThemeDialogButton
                        variant="primary"
                        className="pointer-coarse:min-h-touch"
                        icon={<Play size={16} aria-hidden />}
                        disabled={hasStarted}
                        busy={busy && !hasStarted}
                        onClick={async () => {
                            if (
                                !sessionId.current ||
                                started.current ||
                                !(await guardProductionWrite(connectionId))
                            )
                                return;
                            if (!sessionId.current || started.current) return;
                            started.current = true;
                            setHasStarted(true);
                            await send({
                                action: 'start',
                                preview_id: sessionId.current,
                                session_id: sessionId.current,
                            });
                        }}
                    >
                        {t('routineDebug.start')}
                    </ThemeDialogButton>
                ) : undefined
            }
        >
            {!response ? (
                <>
                    {warning}
                    {alert}
                    {parameters === null && !error && (
                        <p role="status" className="text-sm text-secondary">
                            {t('routines.loadingParameters')}
                        </p>
                    )}
                    {parameters?.length === 0 && (
                        <p className="text-sm text-muted">{t('sidebar.noParameters')}</p>
                    )}
                    {parameters?.map(
                        ({name, mode, data_type, ordinal_position: position}, index) => (
                            <div key={position} className="flex items-end gap-3">
                                <label className="min-w-0 flex-1 text-sm font-mono">
                                    <span className="flex flex-wrap items-center gap-2 break-all">
                                        {name}
                                        <Chip>{mode}</Chip>
                                        <span className="font-mono text-xs text-muted">
                                            {data_type}
                                        </span>
                                    </span>
                                    <input
                                        autoFocus={!index}
                                        value={values[position] ?? ''}
                                        disabled={values[position] === null || busy}
                                        onChange={(event) =>
                                            setValues({...values, [position]: event.target.value})
                                        }
                                        className="mt-2 w-full rounded-lg border border-strong bg-base px-3 py-2 font-mono text-primary focus:border-focus focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50 pointer-coarse:min-h-touch"
                                    />
                                </label>
                                <label className="flex items-center gap-2 py-2 font-mono text-xs text-secondary pointer-coarse:min-h-touch">
                                    <input
                                        type="checkbox"
                                        className="size-4 accent-accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                        checked={values[position] === null}
                                        disabled={busy}
                                        onChange={(event) =>
                                            setValues({
                                                ...values,
                                                [position]: event.target.checked ? null : '',
                                            })
                                        }
                                    />
                                    NULL
                                    <span className="sr-only">
                                        {' '}
                                        <bdi>{name}</bdi>
                                    </span>
                                </label>
                            </div>
                        ),
                    )}
                </>
            ) : (
                <div className="-m-6 flex flex-col text-primary">
                    <div className="sticky top-0 z-10 shrink-0 bg-elevated">
                        {controls}
                        {(busy || snapshot) && (
                            <div
                                role="status"
                                className="flex flex-wrap items-center gap-x-5 gap-y-1 border-b border-default bg-base px-4 py-2 text-xs text-secondary"
                            >
                                {snapshot && (
                                    <>
                                        <Chip
                                            shape="pill"
                                            dot={
                                                snapshot.execution === 'running'
                                                    ? 'pulse'
                                                    : 'static'
                                            }
                                            tone={executionTones[snapshot.execution]}
                                        >
                                            <span className="sr-only">
                                                {t('routineDebug.execution')}{' '}
                                            </span>
                                            {t(`routineDebug.${snapshot.execution}`)}
                                        </Chip>
                                        <span>
                                            {t('routineDebug.transaction')}{' '}
                                            <strong className="ms-1 font-medium text-primary">
                                                {t(`routineDebug.${snapshot.transaction}`)}
                                            </strong>
                                        </span>
                                        <span>
                                            {t('routineDebug.resources')}{' '}
                                            <strong className="ms-1 font-medium text-primary">
                                                {t(`routineDebug.${snapshot.resources}`)}
                                            </strong>
                                        </span>
                                    </>
                                )}
                                {busy && (
                                    <span className="inline-flex items-center gap-2">
                                        <Loader2 size={14} className="animate-spin" aria-hidden />
                                        {t('routineDebug.stale')}
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                    {alert}
                    <div
                        className={`grid min-w-0 divide-default md:min-h-48 md:grid-cols-[minmax(0,1fr)_minmax(19rem,34%)] md:divide-x max-md:divide-y ${preview ? 'md:h-[min(60dvh,calc(90dvh-11rem),38rem)]' : 'md:h-[min(64dvh,calc(90dvh-12rem),42rem)]'}`}
                    >
                        {source && (
                            <SourcePane
                                source={source}
                                syntax={syntax.declared || syntax.dialect ? syntax : 'generic'}
                                snapshot={snapshot}
                                disabled={disabled}
                                onChange={(breakpoints) => {
                                    if (sessionId.current)
                                        void send({
                                            action: 'set_breakpoints',
                                            session_id: sessionId.current,
                                            breakpoints,
                                        });
                                }}
                            />
                        )}
                        {preview && (
                            <aside className="min-h-0 min-w-0 space-y-3 overflow-auto pb-4 [overflow-wrap:anywhere]">
                                <h3 className="flex items-center gap-2 border-b border-default px-4 py-3 text-sm font-semibold">
                                    <Variable size={16} className="text-accent" aria-hidden />
                                    {t('editor.parameters')}
                                </h3>
                                {preview.arguments.length ? (
                                    <dl>
                                        {preview.arguments.map(({position, value}) => {
                                            const parameter = parameters?.find(
                                                (p) => p.ordinal_position === position,
                                            );
                                            return (
                                                <ValueRow
                                                    key={position}
                                                    name={parameter?.name ?? `#${position}`}
                                                    type={parameter?.data_type}
                                                    data={{state: 'available', value}}
                                                />
                                            );
                                        })}
                                    </dl>
                                ) : (
                                    <p className="px-4 text-xs text-muted">
                                        {t('sidebar.noParameters')}
                                    </p>
                                )}
                                <div className="px-4">{warning}</div>
                                {preview.warnings.map((message, index) => (
                                    <p
                                        key={index}
                                        className="px-4 text-xs leading-relaxed text-secondary"
                                    >
                                        {message}
                                    </p>
                                ))}
                            </aside>
                        )}
                        {snapshot && (
                            <Inspector
                                key={released ? 'released' : 'active'}
                                snapshot={snapshot}
                                disabled={disabled}
                                onStack={() => {
                                    if (sessionId.current)
                                        void send({
                                            action: 'read_stack',
                                            session_id: sessionId.current,
                                        });
                                }}
                                onInspect={async (frame_id, names) => {
                                    if (
                                        (await guardProductionWrite(connectionId)) &&
                                        sessionId.current
                                    )
                                        await send({
                                            action: 'read_variables',
                                            session_id: sessionId.current,
                                            frame_id,
                                            names,
                                        });
                                }}
                            />
                        )}
                    </div>
                </div>
            )}
        </ThemeDialog>
    );
};
