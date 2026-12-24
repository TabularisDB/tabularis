import {useRef} from 'react';
import type React from 'react';
import {useTranslation} from 'react-i18next';
import {ArrowRight, GitBranch, RefreshCw, TriangleAlert} from 'lucide-react';
import clsx from 'clsx';
import type {ServerSession} from '@/api/contract';
import type {BlockingChainTrace, BlockingIndex} from '@/utils/blockingChains';
import {forwardArrowKey} from '@/utils/direction';

interface BlockingChainPanelProps {
    trace: BlockingChainTrace;
    index: BlockingIndex;
    onSelectSession: (session: ServerSession) => void;
}

export function BlockingChainPanel({trace, index, onSelectSession}: BlockingChainPanelProps) {
    const {t} = useTranslation();
    const linkRefs = useRef<Array<HTMLButtonElement | null>>([]);

    const hasUpstream = trace.directBlockers.length > 0;
    const hasDownstream = trace.directBlocked.length > 0;
    if (!hasUpstream && !hasDownstream) {
        return null;
    }

    const handleChainKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const buttons = linkRefs.current.filter((el): el is HTMLButtonElement => el !== null);
        if (buttons.length < 2) return;
        const currentIdx = buttons.findIndex((btn) => btn === document.activeElement);
        if (currentIdx === -1) return;
        event.preventDefault();
        const nextIdx =
            event.key === forwardArrowKey()
                ? (currentIdx + 1) % buttons.length
                : (currentIdx - 1 + buttons.length) % buttons.length;
        buttons[nextIdx].focus();
    };

    let buttonCursor = 0;

    const nodesById = new Map(trace.nodes.map((node) => [node.sessionId, node]));
    const isLinearChain =
        trace.nodes.length > 1 &&
        trace.nodes.every((node, idx) => {
            if (idx === trace.nodes.length - 1) return node.directBlockers.length === 0;
            const next = trace.nodes[idx + 1];
            return node.directBlockers.length === 1 && node.directBlockers[0] === next.sessionId;
        });

    const renderNodeChip = (sessionId: string, keyPrefix?: string) => {
        const node = nodesById.get(sessionId);
        const isCurrent = sessionId === trace.startSessionId;
        const session = node?.session ?? index.sessionsById.get(sessionId) ?? null;
        const isHead = node?.isHead ?? false;
        const isCycleMember = node?.isCycleMember ?? false;
        const isMissing = node?.isMissing ?? session === null;
        const refIdx = session && !isCurrent ? buttonCursor++ : -1;
        const chipKey = keyPrefix ? `${keyPrefix}-${sessionId}` : sessionId;

        if (session && !isCurrent) {
            return (
                <button
                    key={chipKey}
                    ref={(el) => {
                        if (refIdx >= 0) linkRefs.current[refIdx] = el;
                    }}
                    type="button"
                    onClick={() => onSelectSession(session)}
                    aria-label={t('serverSessions.blocking.inspectSession', {
                        id: sessionId,
                    })}
                    className={clsx(
                        'inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
                        isHead
                            ? 'bg-accent-warning/15 border-accent-warning/40 text-accent-warning hover:bg-accent-warning/25'
                            : isCycleMember
                              ? 'bg-accent-error/15 border-accent-error/40 text-accent-error hover:bg-accent-error/25'
                              : 'bg-base border-default text-primary hover:bg-surface-secondary',
                    )}
                >
                    <span>#{sessionId}</span>
                    {isHead && (
                        <span className="font-sans text-[10px] font-medium">
                            ({t('serverSessions.blocking.headTag')})
                        </span>
                    )}
                </button>
            );
        }

        return (
            <span
                key={chipKey}
                className={clsx(
                    'inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono border',
                    isCurrent
                        ? 'bg-accent-primary/15 border-accent-primary/40 text-accent font-semibold'
                        : 'bg-surface-secondary/60 border-default text-muted',
                )}
            >
                <span>#{sessionId}</span>
                {isMissing && (
                    <span className="font-sans text-[10px]">
                        ({t('serverSessions.blocking.missingSession')})
                    </span>
                )}
            </span>
        );
    };

    const edgeRows = trace.nodes.filter((node) => node.directBlockers.length > 0);
    linkRefs.current = [];

    return (
        <section
            aria-label={t('serverSessions.blocking.sectionLabel')}
            className="px-4 py-3 border-b border-default bg-elevated/60 space-y-2.5 text-xs"
        >
            <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-primary">
                    <GitBranch size={13} className="text-accent" />
                    <span>{t('serverSessions.blocking.chainTitle')}</span>
                </span>
                {trace.hasCycle && (
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-accent-error/15 text-accent-error border border-accent-error/30 font-medium">
                        <RefreshCw size={11} />
                        {t('serverSessions.blocking.cycleBadge')}
                    </span>
                )}
                {trace.headIds.length > 0 && (
                    <span className="text-muted">
                        {t('serverSessions.blocking.headLabel')}{' '}
                        {trace.headIds.map((headId, i) => {
                            const target = index.sessionsById.get(headId);
                            return (
                                <span key={headId}>
                                    {i > 0 && ', '}
                                    {target ? (
                                        <button
                                            type="button"
                                            onClick={() => onSelectSession(target)}
                                            className="font-mono text-accent underline decoration-accent/40 hover:decoration-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus rounded px-0.5"
                                        >
                                            #{headId}
                                        </button>
                                    ) : (
                                        <span className="font-mono text-secondary">#{headId}</span>
                                    )}
                                </span>
                            );
                        })}
                    </span>
                )}
            </div>

            {hasUpstream && (
                /* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Left/Right arrow navigation across chain links */
                <div
                    role="group"
                    aria-label={t('serverSessions.blocking.upstreamGroupLabel')}
                    onKeyDown={handleChainKeyDown}
                    className={
                        isLinearChain
                            ? 'flex flex-wrap items-center gap-1.5'
                            : 'flex flex-col gap-1.5'
                    }
                >
                    {isLinearChain
                        ? trace.nodes.map((node, idx) => (
                              <div
                                  key={node.sessionId}
                                  className="inline-flex items-center gap-1.5"
                              >
                                  {idx > 0 && (
                                      <ArrowRight
                                          size={12}
                                          aria-hidden="true"
                                          className="text-muted shrink-0"
                                      />
                                  )}
                                  {renderNodeChip(node.sessionId)}
                              </div>
                          ))
                        : edgeRows.map((node) => (
                              <div
                                  key={node.sessionId}
                                  className="flex flex-wrap items-center gap-1.5"
                              >
                                  {renderNodeChip(node.sessionId, `from-${node.sessionId}`)}
                                  <ArrowRight
                                      size={12}
                                      aria-hidden="true"
                                      className="text-muted shrink-0"
                                  />
                                  <div className="inline-flex flex-wrap items-center gap-1.5">
                                      {node.directBlockers.map((blockerId) =>
                                          renderNodeChip(blockerId, `to-${node.sessionId}`),
                                      )}
                                  </div>
                              </div>
                          ))}
                </div>
            )}

            {trace.hasCycle && (
                <div className="flex items-start gap-1.5 text-accent-error">
                    <TriangleAlert size={12} className="shrink-0 mt-0.5" />
                    <span>{t('serverSessions.blocking.cycleNotice')}</span>
                </div>
            )}

            {trace.missingBlockerIds.length > 0 && (
                <div className="text-muted">
                    {t('serverSessions.blocking.missingNotice', {
                        ids: trace.missingBlockerIds.map((id) => `#${id}`).join(', '),
                    })}
                </div>
            )}

            {hasDownstream && (
                <div className="flex flex-wrap items-center gap-1.5 text-secondary">
                    <span className="text-muted">
                        {t('serverSessions.blocking.blockingSessionsLabel')}
                    </span>
                    {trace.directBlocked.map((waiterId) => {
                        const target = index.sessionsById.get(waiterId);
                        return target ? (
                            <button
                                key={waiterId}
                                type="button"
                                onClick={() => onSelectSession(target)}
                                className="px-1.5 py-0.5 rounded font-mono bg-base border border-default text-primary hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            >
                                #{waiterId}
                            </button>
                        ) : (
                            <span
                                key={waiterId}
                                className="px-1.5 py-0.5 rounded font-mono bg-surface-secondary/60 border border-default text-muted"
                            >
                                #{waiterId}
                            </span>
                        );
                    })}
                </div>
            )}
        </section>
    );
}
