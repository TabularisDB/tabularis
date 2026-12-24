import {useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Braces, Eye, CornerDownLeft, Layers, RefreshCw} from 'lucide-react';
import type {DebugRead, DebugSnapshot, DebugVariable} from '@/types/routineDebug';
import {ReadNotice} from './ReadNotice';

const heading = 'flex items-center gap-2 px-4 py-3 text-sm font-semibold text-primary';
const focus =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

export function ValueRow({
    name,
    type,
    data,
}: {
    name: string;
    type?: string;
    data: DebugRead<unknown>;
}) {
    const value = 'value' in data ? data.value : undefined;
    return (
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-default px-4 py-2 first:border-0">
            <dt className="min-w-0 break-words font-mono text-xs font-medium">
                {name}
                {type && (
                    <span className="inline-block ms-2 text-[11px] font-normal text-muted">
                        {type}
                    </span>
                )}
            </dt>
            <dd className="min-w-0 max-w-full select-text whitespace-pre-wrap break-words font-mono text-sm font-semibold text-accent">
                {value === null ? (
                    <span className="text-semantic-null">NULL</span>
                ) : (
                    JSON.stringify(value)
                )}
            </dd>
            {data.state !== 'available' && (
                <dd className="-mx-4 w-full">
                    <ReadNotice data={data} />
                </dd>
            )}
        </div>
    );
}

function Values({data}: {data: DebugRead<DebugVariable[]>}) {
    const {t} = useTranslation();
    return (
        <>
            <ReadNotice data={data} />
            {'value' in data &&
                (data.value.length ? (
                    <dl>
                        {data.value.map(({name, data_type, value}, index) => (
                            <ValueRow key={index} name={name} type={data_type} data={value} />
                        ))}
                    </dl>
                ) : (
                    <p className="px-4 py-2 text-xs text-muted">{t('common.noResults')}</p>
                ))}
        </>
    );
}

interface Props {
    snapshot: DebugSnapshot;
    disabled: boolean;
    onStack: () => void;
    onInspect: (frame: string, names: string[]) => void;
}

export function Inspector({snapshot, disabled, onStack, onInspect}: Props) {
    const {t} = useTranslation();
    const [watch, setWatch] = useState('');
    const {stack, variables, outputs} = snapshot;
    const finished = snapshot.resources === 'released';
    const result = (
        <section className="pb-3">
            <h3 className={heading}>
                <CornerDownLeft size={16} className="shrink-0 text-accent" aria-hidden />
                {t('routineDebug.outputs')}
            </h3>
            <Values data={outputs} />
        </section>
    );
    return (
        <aside className="min-h-0 min-w-0 divide-y divide-default overflow-auto bg-elevated [overflow-wrap:anywhere] max-md:overflow-visible">
            {finished && result}
            <section className="pb-3">
                <div className="flex items-center justify-between pe-3">
                    <h3 className={heading}>
                        <Layers size={16} className="shrink-0 text-accent" aria-hidden />
                        {t('routineDebug.stack')}
                    </h3>
                    {!finished && (
                        <button
                            type="button"
                            className={`inline-flex shrink-0 items-center gap-1.5 rounded-md p-2 text-xs text-accent enabled:hover:bg-surface-secondary disabled:opacity-50 pointer-coarse:min-h-touch pointer-coarse:min-w-touch ${focus}`}
                            disabled={disabled}
                            onClick={onStack}
                            aria-label={`${t('sidebar.refresh')} · ${t('routineDebug.stack')}`}
                            title={t('routineDebug.stack')}
                        >
                            <RefreshCw size={14} aria-hidden />
                            {t('sidebar.refresh')}
                        </button>
                    )}
                </div>
                <ReadNotice data={stack} />
                {!finished && (
                    <label className="block px-4 pb-2 text-xs text-secondary">
                        {t('routineDebug.watches')}
                        <input
                            value={watch}
                            onChange={(e) => setWatch(e.target.value)}
                            spellCheck={false}
                            className={`mt-2 w-full rounded-md border border-strong bg-base px-3 py-2 font-mono text-sm text-primary focus:border-focus pointer-coarse:min-h-touch ${focus}`}
                        />
                    </label>
                )}
                {'value' in stack && (
                    <ol className="mx-4 space-y-1 text-xs">
                        {stack.value.map(({name, frame_id, location}, index) => (
                            <li
                                key={frame_id}
                                className="flex items-center gap-2 border-b border-default py-1 last:border-0"
                            >
                                <span className="font-mono text-muted">#{index + 1}</span>
                                <span
                                    className="min-w-0 flex-1 select-text font-mono"
                                    title={'reason' in location ? location.reason : undefined}
                                >
                                    {name === '.' ? '—' : name}
                                    {'value' in location && (
                                        <span
                                            className="ms-1 text-muted"
                                            title={location.value.source_id}
                                        >
                                            :{location.value.line}
                                        </span>
                                    )}
                                </span>
                                {!finished && (
                                    <button
                                        type="button"
                                        className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border border-strong bg-base px-2 py-1.5 text-accent enabled:hover:bg-surface-secondary disabled:opacity-50 pointer-coarse:min-h-touch ${focus}`}
                                        disabled={disabled || stack.state === 'stale'}
                                        aria-label={`${t('routineDebug.variables')}: #${index + 1} ${name}`}
                                        onClick={() =>
                                            onInspect(
                                                frame_id,
                                                watch
                                                    .split(',')
                                                    .map((s) => s.trim())
                                                    .filter(Boolean),
                                            )
                                        }
                                    >
                                        <Eye size={14} aria-hidden />
                                        {t('routineDebug.variables')}
                                    </button>
                                )}
                            </li>
                        ))}
                    </ol>
                )}
            </section>
            <section className="pb-3">
                <h3 className={heading}>
                    <Braces size={16} className="shrink-0 text-accent" aria-hidden />
                    {t('routineDebug.variables')}
                </h3>
                <Values data={variables} />
            </section>
            {!finished && result}
        </aside>
    );
}
