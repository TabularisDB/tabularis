import {Component} from 'react';
import type {ErrorInfo, ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import type {TFunction} from 'i18next';

interface SlotErrorBoundaryProps {
    pluginId: string;
    slotName: string;
    children: ReactNode;
}

interface InnerProps extends SlotErrorBoundaryProps {
    t: TFunction;
}

interface SlotErrorBoundaryState {
    hasError: boolean;
    error: Error | null;
}

class SlotErrorBoundaryInner extends Component<InnerProps, SlotErrorBoundaryState> {
    state: SlotErrorBoundaryState = {hasError: false, error: null};

    static getDerivedStateFromError(error: Error): SlotErrorBoundaryState {
        return {hasError: true, error};
    }

    componentDidCatch(error: Error, info: ErrorInfo) {
        console.error(
            `[PluginSlot] Plugin "${this.props.pluginId}" crashed in slot "${this.props.slotName}":`,
            error,
            info.componentStack,
        );
    }

    render() {
        if (this.state.hasError) {
            return (
                <div
                    className="text-[10px] text-accent-error bg-accent-error/5 border border-accent-error/15 rounded px-2 py-1"
                    title={this.state.error?.message}
                >
                    {this.props.t('settings.plugins.slotError', {
                        pluginId: this.props.pluginId,
                        defaultValue: 'Plugin error: {{pluginId}}',
                    })}
                </div>
            );
        }

        return this.props.children;
    }
}

export function SlotErrorBoundary(props: SlotErrorBoundaryProps) {
    const {t} = useTranslation();
    return <SlotErrorBoundaryInner {...props} t={t} />;
}
