import {useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {
    AlertTriangle,
    BookOpenText,
    ChevronDown,
    ChevronRight,
    Clock3,
    Database,
    LayoutDashboard,
    Layers2,
    ScanSearch,
} from 'lucide-react';
import clsx from 'clsx';
import type {ExplainPlan} from '../types';
import type {ExplainMetrics} from '../metrics';
import {
    formatCost,
    formatRatio,
    formatTime,
    getExplainDriverLegend,
    getExplainPlanSummary,
} from '../plan';

interface ExplainOverviewBarProps {
    plan: ExplainPlan;
    metrics: ExplainMetrics;
    onSelectNode: (nodeId: string) => void;
}

export function ExplainOverviewBar({plan, metrics, onSelectNode}: ExplainOverviewBarProps) {
    const {t} = useTranslation();
    const summary = useMemo(() => getExplainPlanSummary(plan, metrics), [plan, metrics]);
    const legend = useMemo(() => getExplainDriverLegend(plan), [plan]);
    const [overviewExpanded, setOverviewExpanded] = useState(true);

    const findings = [
        summary.highestCostNode && {
            key: 'highest-cost',
            label: t('editor.visualExplain.highestSelfCost'),
            value: formatCost(summary.highestCostNode.value),
            description: formatNodeLabel(
                summary.highestCostNode.nodeType,
                summary.highestCostNode.relation,
            ),
            nodeId: summary.highestCostNode.nodeId,
            icon: Layers2,
            tone: 'blue' as const,
        },
        summary.slowestNode && {
            key: 'slowest-step',
            label: t('editor.visualExplain.slowestSelfStep'),
            value: formatTime(summary.slowestNode.value),
            description: formatNodeLabel(
                summary.slowestNode.nodeType,
                summary.slowestNode.relation,
            ),
            nodeId: summary.slowestNode.nodeId,
            icon: Clock3,
            tone: 'amber' as const,
        },
        summary.largestRowMismatchNode?.ratio != null && {
            key: 'estimate-gap',
            label: t('editor.visualExplain.largestEstimateGap'),
            value: formatRatio(summary.largestRowMismatchNode.value),
            description: t(
                summary.largestRowMismatchNode.ratio >= 1
                    ? 'editor.visualExplain.overEstimate'
                    : 'editor.visualExplain.underEstimate',
            ),
            nodeId: summary.largestRowMismatchNode.nodeId,
            icon: AlertTriangle,
            tone: 'red' as const,
        },
        summary.sequentialScans > 0 && {
            key: 'sequential-scans',
            label: t('editor.visualExplain.sequentialScans'),
            value: String(summary.sequentialScans),
            description: t('editor.visualExplain.scanOperations'),
            nodeId: summary.highestCostNode?.nodeId ?? plan.root.id,
            icon: ScanSearch,
            tone: 'amber' as const,
        },
        summary.tempOperations > 0 && {
            key: 'temp-operations',
            label: t('editor.visualExplain.tempOperations'),
            value: String(summary.tempOperations),
            description: t('editor.visualExplain.sortOrTempOperations'),
            nodeId: summary.slowestNode?.nodeId ?? plan.root.id,
            icon: Database,
            tone: 'purple' as const,
        },
    ].filter(Boolean);

    return (
        <div className="border-b border-default bg-base/40 px-4 py-2">
            <div className="rounded-xl border border-default bg-surface-secondary/20 overflow-hidden">
                <button
                    onClick={() => setOverviewExpanded((prev) => !prev)}
                    className="w-full flex items-center gap-3 px-3 py-2.5 hover:bg-surface-secondary/35 transition-colors"
                >
                    <div className="p-1.5 rounded-md bg-accent-info/10 text-accent-info">
                        <LayoutDashboard size={13} />
                    </div>
                    <div className="min-w-0 text-start">
                        <div className="text-[11px] uppercase tracking-[0.14em] text-muted font-semibold">
                            {t('editor.visualExplain.overview')}
                        </div>
                        <div className="text-xs text-secondary">
                            {findings.length} {t('editor.visualExplain.topIssues').toLowerCase()}
                            {legend.length > 0
                                ? ` • ${legend.length} ${t('editor.visualExplain.driverNotes').toLowerCase()}`
                                : ''}
                        </div>
                    </div>
                    <div className="ms-auto flex items-center gap-2 text-[11px] text-muted">
                        <span>
                            {overviewExpanded
                                ? t('editor.visualExplain.hideOverview')
                                : t('editor.visualExplain.showOverview')}
                        </span>
                        {overviewExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </div>
                </button>

                {overviewExpanded && (
                    <div className="px-3 pb-3 space-y-3">
                        <div className="flex flex-wrap gap-2">
                            {findings.length === 0 ? (
                                <div className="text-xs text-secondary">
                                    {t('editor.visualExplain.noIssues')}
                                </div>
                            ) : (
                                findings.map((finding) => {
                                    if (!finding) {
                                        return null;
                                    }

                                    const Icon = finding.icon;

                                    return (
                                        <button
                                            key={finding.key}
                                            onClick={() => onSelectNode(finding.nodeId)}
                                            className={clsx(
                                                'min-w-[170px] flex items-start gap-2 rounded-xl border px-3 py-2 text-start text-primary transition-colors',
                                                getToneClass(finding.tone).card,
                                            )}
                                        >
                                            <Icon
                                                size={14}
                                                className={clsx(
                                                    'mt-0.5 shrink-0',
                                                    getToneClass(finding.tone).icon,
                                                )}
                                            />
                                            <div className="min-w-0">
                                                <div className="text-[10px] uppercase tracking-[0.14em] text-secondary">
                                                    {finding.label}
                                                </div>
                                                <div className="text-sm font-semibold leading-tight mt-1">
                                                    <bdi>{finding.value}</bdi>
                                                </div>
                                                <div className="text-[11px] text-secondary mt-1">
                                                    {finding.description}
                                                </div>
                                            </div>
                                        </button>
                                    );
                                })
                            )}
                        </div>

                        {legend.length > 0 && (
                            <div className="rounded-xl border border-default bg-base/45 px-3 py-2.5">
                                <div className="flex items-center gap-2 mb-2">
                                    <div className="p-1.5 rounded-md bg-accent-info/10 text-accent-info">
                                        <BookOpenText size={13} />
                                    </div>
                                    <span className="text-[11px] uppercase tracking-[0.14em] text-muted font-semibold">
                                        {t('editor.visualExplain.driverNotes')}
                                    </span>
                                </div>
                                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                                    {legend.map((entry) => (
                                        <div
                                            key={entry}
                                            className="flex items-start gap-2 text-xs text-secondary leading-relaxed max-w-[720px]"
                                        >
                                            <span className="mt-[6px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent-info/80" />
                                            <span>{t(entry)}</span>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}

function formatNodeLabel(nodeType: string, relation: string | null): string {
    return relation ? `${nodeType} · ${relation}` : nodeType;
}

/**
 * Card tint and icon color per tone. Text stays neutral (text-primary/secondary): the
 * contrast audit checks it on the 10% accent tint (`tint:` pairs in themeContrast.ts),
 * and hover strengthens the border instead of the tint so the text keeps its contrast.
 */
function getToneClass(tone: 'blue' | 'amber' | 'red' | 'purple'): {card: string; icon: string} {
    switch (tone) {
        case 'blue':
            return {
                card: 'border-accent-info/35 bg-accent-info/10 hover:border-accent-info/70',
                icon: 'text-accent-info',
            };
        case 'amber':
            return {
                card: 'border-accent-warning/35 bg-accent-warning/10 hover:border-accent-warning/70',
                icon: 'text-accent-warning',
            };
        case 'red':
            return {
                card: 'border-accent-error/35 bg-accent-error/10 hover:border-accent-error/70',
                icon: 'text-accent-error',
            };
        case 'purple':
            return {
                card: 'border-accent-secondary/35 bg-accent-secondary/10 hover:border-accent-secondary/70',
                icon: 'text-accent-secondary',
            };
    }
}
