import {describe, it, expect, vi} from 'vitest';
import {render, screen, fireEvent} from '@testing-library/react';
import {IamMfaModal} from '@/components/modals/IamMfaModal';
import {useEscapeKey} from '@/hooks/useEscapeKey';

function StackedWrapper({
    showMfa,
    onBackgroundClose,
    onMfaClose,
    onSubmit,
    error,
}: {
    showMfa: boolean;
    onBackgroundClose: () => void;
    onMfaClose: () => void;
    onSubmit: (code: string) => void;
    error?: string | null;
}) {
    useEscapeKey(true, onBackgroundClose);
    return (
        <IamMfaModal
            isOpen={showMfa}
            request={{id: 1, connectionName: 'prod-mysql', awsProfile: 'rds'}}
            onSubmit={onSubmit}
            onClose={onMfaClose}
            error={error}
        />
    );
}

describe('IamMfaModal', () => {
    it('submits trimmed MFA code, shows retryable errors, and isolates Escape to the foreground modal', () => {
        const onSubmit = vi.fn();
        const onMfaClose = vi.fn();
        const onBackgroundClose = vi.fn();

        const {rerender} = render(
            <StackedWrapper
                showMfa={false}
                onBackgroundClose={onBackgroundClose}
                onMfaClose={onMfaClose}
                onSubmit={onSubmit}
                error="Network timeout"
            />,
        );

        rerender(
            <StackedWrapper
                showMfa
                onBackgroundClose={onBackgroundClose}
                onMfaClose={onMfaClose}
                onSubmit={onSubmit}
                error="Network timeout"
            />,
        );

        expect(screen.getByText('prod-mysql · rds')).toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('Network timeout');

        const input = screen.getByRole('textbox');
        expect(document.activeElement).toBe(input);

        const submitButton = screen.getByRole('button', {name: 'iamMfa.submit'});
        expect(submitButton).toBeDisabled();

        fireEvent.change(input, {target: {value: ' 482917 '}});
        expect(submitButton).not.toBeDisabled();

        fireEvent.click(submitButton);
        expect(onSubmit).toHaveBeenCalledWith('482917');

        fireEvent.keyDown(window, {key: 'Escape'});
        expect(onMfaClose).toHaveBeenCalledTimes(1);
        expect(onBackgroundClose).not.toHaveBeenCalled();
    });
});
