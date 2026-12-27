import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {createInstance} from 'i18next';
import {PluginInstallErrorModal} from '@/components/modals/PluginInstallErrorModal';
import {PluginStartErrorModal} from '@/components/modals/PluginStartErrorModal';
import en from '@/i18n/locales/en.json';

const i18n = createInstance();
await i18n.init({lng: 'en', resources: {en: {translation: en}}});
vi.mock('react-i18next', () => ({useTranslation: () => ({t: i18n.t.bind(i18n)})}));

vi.mock('lucide-react', async () => await vi.importActual('lucide-react'));

const NODE_ERROR = 'NODE_RUNTIME_UNAVAILABLE: Could not download Node.js: offline.';
const button = (name: string) => screen.queryByRole('button', {name});

describe('PluginInstallErrorModal', () => {
    const props = {isOpen: true, onClose: vi.fn(), pluginId: 'neon', operation: 'install'} as const;

    it('explains a missing Node.js and offers the ways out', () => {
        const onRetry = vi.fn();
        const onChooseNode = vi.fn();
        render(
            <PluginInstallErrorModal
                {...props}
                error={NODE_ERROR}
                onRetry={onRetry}
                onChooseNode={onChooseNode}
            />,
        );
        expect(screen.getByText('Could not download Node.js: offline.')).toBeInTheDocument();
        expect(
            screen.getByText(en.settings.plugins.nodeRuntime.hintConnection),
        ).toBeInTheDocument();
        expect(screen.getByText(en.settings.plugins.nodeRuntime.hintInstall)).toBeInTheDocument();
        fireEvent.click(button('Try again')!);
        expect(onRetry).toHaveBeenCalledTimes(1);
        fireEvent.click(button('Choose Node.js…')!);
        expect(onChooseNode).toHaveBeenCalledTimes(1);
    });

    it('offers only a retry for other install errors', () => {
        render(
            <PluginInstallErrorModal
                {...props}
                error="Checksum mismatch"
                onRetry={vi.fn()}
                onChooseNode={vi.fn()}
            />,
        );
        expect(button('Try again')).toBeInTheDocument();
        expect(button('Choose Node.js…')).not.toBeInTheDocument();
        expect(
            screen.queryByText(en.settings.plugins.nodeRuntime.hintInstall),
        ).not.toBeInTheDocument();
    });
});

describe('PluginStartErrorModal', () => {
    const props = {
        isOpen: true,
        onClose: vi.fn(),
        pluginId: 'neon',
        onConfigureInterpreter: vi.fn(),
    };

    it('starts a plugin without Node.js again', () => {
        const onRetry = vi.fn();
        render(<PluginStartErrorModal {...props} error={NODE_ERROR} onRetry={onRetry} />);
        expect(screen.getByText('Could not download Node.js: offline.')).toBeInTheDocument();
        expect(
            screen.queryByText(en.settings.plugins.startError.interpreterHint),
        ).not.toBeInTheDocument();
        fireEvent.click(button('Try again')!);
        expect(onRetry).toHaveBeenCalledTimes(1);
        fireEvent.click(button('Choose Node.js…')!);
        expect(props.onConfigureInterpreter).toHaveBeenCalledTimes(1);
    });

    it('keeps the interpreter hint for other errors', () => {
        render(<PluginStartErrorModal {...props} error="python3: not found" onRetry={vi.fn()} />);
        expect(
            screen.getByText(en.settings.plugins.startError.interpreterHint),
        ).toBeInTheDocument();
        expect(button('Try again')).not.toBeInTheDocument();
    });
});
