import {Component, lazy, Suspense} from 'react';
import type {ErrorInfo} from 'react';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {Loader2, TableProperties} from 'lucide-react';
import type {ResultPivotProps} from '@/components/vbi/ResultPivot';
import {loadResultPivot} from './loadResultPivot';

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

const lazyResultPivot = () => lazy(() => loadResultPivot().then((m) => ({default: m.ResultPivot})));

// `React.lazy` keeps a rejected load for good, so a retry swaps in a fresh one.
let ResultPivot = lazyResultPivot();

function ResultPivotFallback() {
    return (
        <div className="flex-1 min-h-0 flex items-center justify-center" aria-busy="true">
            <span className="text-muted animate-[fade-in_150ms_ease-out_200ms_both]">
                <Loader2 size={20} aria-hidden="true" className="motion-safe:animate-spin" />
            </span>
        </div>
    );
}

function ResultPivotLoadError({
    onRetry,
    onShowGrid,
}: {
    onRetry: () => void;
    onShowGrid?: () => void;
}) {
    const {t} = useTranslation();
    const button = clsx(
        'mt-1 px-2.5 py-1 text-xs rounded border border-strong text-secondary hover:text-primary hover:bg-surface-secondary transition-colors',
        FOCUS_RING,
    );
    return (
        <div
            role="alert"
            className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 px-6 text-center"
        >
            <TableProperties size={28} aria-hidden="true" className="text-muted" />
            <p className="text-sm font-medium text-secondary">
                {t('editor.resultPivot.loadFailed')}
            </p>
            <div className="flex gap-2">
                <button type="button" onClick={onRetry} className={button}>
                    {t('editor.resultChart.retry')}
                </button>
                {onShowGrid && (
                    <button type="button" onClick={onShowGrid} className={button}>
                        {t('editor.resultChart.showGrid')}
                    </button>
                )}
            </div>
        </div>
    );
}

/** Keeps a pivot/VBI explorer that fails to load or render from taking the editor down. */
class ResultPivotBoundary extends Component<ResultPivotProps, {failed: boolean}> {
    state = {failed: false};

    static getDerivedStateFromError() {
        return {failed: true};
    }

    componentDidCatch(error: Error, info: ErrorInfo) {
        console.error('[ResultPivot] failed to load or render:', error, info.componentStack);
    }

    retry = () => {
        ResultPivot = lazyResultPivot();
        this.setState({failed: false});
    };

    render() {
        if (this.state.failed) {
            return <ResultPivotLoadError onRetry={this.retry} onShowGrid={this.props.onShowGrid} />;
        }
        return (
            <Suspense fallback={<ResultPivotFallback />}>
                <ResultPivot {...this.props} />
            </Suspense>
        );
    }
}

/** `ResultPivot`, loaded on first use. */
export function LazyResultPivot(props: ResultPivotProps) {
    return <ResultPivotBoundary {...props} />;
}
