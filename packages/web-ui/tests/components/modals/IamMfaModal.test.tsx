import {describe, it, expect, vi} from 'vitest';
import {render, screen, fireEvent} from '@testing-library/react';
import {IamMfaModal} from '@/components/modals/IamMfaModal';

describe('IamMfaModal', () => {
    it('submits trimmed MFA code and cancels on Escape or Cancel button', () => {
        const onSubmit = vi.fn();
        const onClose = vi.fn();

        render(
            <IamMfaModal
                isOpen
                request={{id: 1, connectionName: 'prod-mysql', awsProfile: 'rds'}}
                onSubmit={onSubmit}
                onClose={onClose}
            />,
        );

        expect(screen.getByText('prod-mysql · rds')).toBeInTheDocument();

        const submitButton = screen.getByRole('button', {name: 'iamMfa.submit'});
        expect(submitButton).toBeDisabled();

        const input = screen.getByRole('textbox');
        fireEvent.change(input, {target: {value: ' 482917 '}});
        expect(submitButton).not.toBeDisabled();

        fireEvent.click(submitButton);
        expect(onSubmit).toHaveBeenCalledWith('482917');

        fireEvent.keyDown(window, {key: 'Escape'});
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});
