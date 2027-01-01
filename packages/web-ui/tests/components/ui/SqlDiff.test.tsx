import {render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {describe, expect, it, vi} from 'vitest';
import {SqlDiff} from '@/components/ui/SqlDiff';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options: {count: number}) => `${key} ${options.count}`,
    }),
}));
vi.mock('@/utils/sqlHighlight', () => ({useColorizedSql: () => null}));

const before = Array.from({length: 40}, (_, line) => `line ${line}`);
const after = before.map((text, line) => (line === 9 || line === 30 ? `${text} changed` : text));

const shown = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('code'), (code) => code.textContent);

describe('SqlDiff', () => {
    it('expands each folded section on its own by keyboard and keeps focus', async () => {
        const user = userEvent.setup();
        const {container} = render(<SqlDiff before={before.join('\n')} after={after.join('\n')} />);
        const [leading, middle, trailing] = screen.getAllByRole('button');
        expect(middle).toHaveAccessibleName('ai.showUnchangedLines 14');
        expect(middle).toHaveAttribute('aria-expanded', 'false');
        expect(shown(container)).toEqual(expect.arrayContaining(['line 9', 'line 9 changed']));
        expect(shown(container)).not.toContain('line 20');

        middle.focus();
        await user.keyboard('{Enter}');
        expect(middle).toHaveFocus();
        expect(middle).toHaveAttribute('aria-expanded', 'true');
        expect(middle).toHaveAccessibleName('ai.hideUnchangedLines 14');
        expect(shown(container)).toContain('line 20');
        expect(leading).toHaveAttribute('aria-expanded', 'false');
        expect(trailing).toHaveAttribute('aria-expanded', 'false');

        await user.click(leading);
        await user.click(trailing);
        expect(shown(container).filter((text) => !text?.endsWith('changed'))).toEqual(before);

        await user.click(middle);
        expect(shown(container)).not.toContain('line 20');
        expect(leading).toHaveAttribute('aria-expanded', 'true');
        expect(trailing).toHaveAttribute('aria-expanded', 'true');
    });

    it('shows a fully unchanged query without folding', () => {
        const {container} = render(
            <SqlDiff before={before.join('\n')} after={before.join('\n')} />,
        );
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(shown(container)).toEqual(before);
    });
});
