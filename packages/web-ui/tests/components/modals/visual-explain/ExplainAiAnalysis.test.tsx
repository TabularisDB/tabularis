import {render, screen} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {ExplainPlan} from '@tabularis/explain';

import {ExplainAiAnalysis} from '@/components/modals/visual-explain/ExplainAiAnalysis';

const {callMock} = vi.hoisted(() => ({callMock: vi.fn()}));

vi.mock('react-i18next', async (importOriginal) => ({
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: {language: 'en', resolvedLanguage: 'en'},
    }),
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {aiProvider: 'openai', aiModel: 'test-model', language: 'auto'},
    }),
}));

vi.mock('@/hooks/useTabularisClient', () => {
    const client = {call: (...args: unknown[]) => callMock(...args)};
    return {useTabularisClient: () => client};
});

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({openExternalUrl: vi.fn()}),
}));

const plan = {
    original_query: 'SELECT * FROM users',
    raw_output: 'Seq Scan on users',
} as unknown as ExplainPlan;

describe('ExplainAiAnalysis', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders the analysis as Markdown', async () => {
        callMock.mockResolvedValue(
            '## Bottlenecks\n\nA **sequential scan** on `users`.\n\n1. add an index\n2. filter early',
        );

        const {container} = render(<ExplainAiAnalysis plan={plan} />);

        expect(await screen.findByText('Bottlenecks')).toBeInTheDocument();
        expect(container.querySelector('strong')?.textContent).toBe('sequential scan');
        expect(container.querySelector('code')?.textContent).toBe('users');
        expect(container.querySelectorAll('ol > li')).toHaveLength(2);
        expect(container.textContent).not.toContain('**');
    });

    it('drops raw HTML and remote images from the analysis', async () => {
        callMock.mockResolvedValue(
            'before <script>window.__pwned = 1</script> ![plan](https://example.com/x.png) after',
        );

        const {container} = render(<ExplainAiAnalysis plan={plan} />);

        expect(await screen.findByText(/before/)).toBeInTheDocument();
        expect(container.querySelector('script, img')).toBeNull();
        expect(container.textContent).toContain('[plan]');
    });
});
