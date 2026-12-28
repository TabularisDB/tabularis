import {Component, lazy, Suspense} from 'react';
import type {ErrorInfo} from 'react';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {Loader2, MapPin} from 'lucide-react';
import type {ResultMapProps} from './ResultMap';
import {loadResultMap} from './loadResultMap';

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

const lazyResultMap = () => lazy(() => loadResultMap().then((m) => ({default: m.ResultMap})));

// `React.lazy` keeps a rejected load for good, so a retry swaps in a fresh one.
let ResultMap = lazyResultMap();

function ResultMapFallback() {
    return (
        <div className="flex-1 min-h-0 flex items-center justify-center" aria-busy="true">
            <span className="text-muted animate-[fade-in_150ms_ease-out_200ms_both]">
                <Loader2 size={20} aria-hidden="true" className="motion-safe:animate-spin" />
            </span>
        </div>
    );
}

function ResultMapLoadError({onRetry, onShowGrid}: {onRetry: () => void; onShowGrid?: () => void}) {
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
            <MapPin size={28} aria-hidden="true" className="text-muted" />
            <p className="text-sm font-medium text-secondary">{t('editor.resultMap.loadFailed')}</p>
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

/** Keeps a map that fails to load or render from taking the editor down with it. */
class ResultMapBoundary extends Component<ResultMapProps, {failed: boolean}> {
    state = {failed: false};

    static getDerivedStateFromError() {
        return {failed: true};
    }

    componentDidCatch(error: Error, info: ErrorInfo) {
        console.error('[ResultMap] failed to load or render:', error, info.componentStack);
    }

    retry = () => {
        ResultMap = lazyResultMap();
        this.setState({failed: false});
    };

    render() {
        if (this.state.failed) {
            return <ResultMapLoadError onRetry={this.retry} onShowGrid={this.props.onShowGrid} />;
        }
        return (
            <Suspense fallback={<ResultMapFallback />}>
                <ResultMap {...this.props} />
            </Suspense>
        );
    }
}

/** `ResultMap`, loaded on first use. */
export function LazyResultMap(props: ResultMapProps) {
    return <ResultMapBoundary {...props} />;
}
