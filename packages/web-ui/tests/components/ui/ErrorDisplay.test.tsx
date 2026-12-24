import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {TFunction} from 'i18next';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {ErrorDisplay} from '@/components/ui/ErrorDisplay';

const labels: Record<string, string> = {
    'common.copy': 'Copy',
    'common.error': 'Error',
    'common.copied': 'Copied!',
    'sidebar.copyError': 'Copy error message',
    'editor.hideErrorDetails': 'Hide details',
    'editor.showErrorDetails': 'Show details',
    'editor.fixWithAi': 'Fix with AI',
};

const t = ((key: string) => labels[key] ?? key) as TFunction;

describe('ErrorDisplay', () => {
    const writeText = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        Object.assign(navigator, {
            clipboard: {writeText},
        });
    });

    it('renders selectable error text and a copy button', () => {
        render(<ErrorDisplay error="query failed" t={t} />);

        expect(screen.getByText('query failed').parentElement).toHaveTextContent(
            'Error: query failed',
        );
        expect(screen.getByTitle('Copy error message')).toBeInTheDocument();
        expect(screen.getByText('query failed').closest('.select-text')).toBeTruthy();
    });

    it('hides Fix with AI unless a handler is provided', () => {
        render(<ErrorDisplay error="query failed" t={t} />);

        expect(screen.queryByRole('button', {name: /fix with ai/i})).not.toBeInTheDocument();
    });

    it('calls onFixWithAi when Fix with AI is clicked', () => {
        const onFixWithAi = vi.fn();
        render(<ErrorDisplay error="query failed" t={t} onFixWithAi={onFixWithAi} />);

        fireEvent.click(screen.getByRole('button', {name: /fix with ai/i}));

        expect(onFixWithAi).toHaveBeenCalledTimes(1);
    });

    it('copies the complete error including hidden details', async () => {
        const error = 'query failed\n\nstack trace line 1\nstack trace line 2';
        render(<ErrorDisplay error={error} t={t} />);

        fireEvent.click(screen.getByRole('button', {name: /copy/i}));

        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith(error);
        });
        expect(await screen.findByText('Copied!')).toBeInTheDocument();
    });

    it('toggles detailed error output', () => {
        render(
            <ErrorDisplay
                error={'query failed\n\nserver detail line 1\nserver detail line 2'}
                t={t}
            />,
        );

        expect(screen.queryByText(/server detail/)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Show details'}));

        expect(screen.getByText(/server detail line 1/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Hide details'}));

        expect(screen.queryByText(/server detail/)).not.toBeInTheDocument();
    });
});
