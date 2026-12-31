import {fireEvent, render, screen} from '@testing-library/react';
import {expect, it, vi} from 'vitest';
import {TagSelector} from '@/components/modals/NewConnectionModal/TagSelector';
import {PALETTE} from '@/components/modals/NewConnectionModal/palette';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: {color?: string}) =>
            options?.color ? `${key} ${options.color}` : key,
    }),
}));
vi.mock('@/hooks/useConnectionTags', () => ({
    useConnectionTags: () => ({
        tags: [],
        createTag: vi.fn(),
        updateTag: vi.fn(),
        deleteTag: vi.fn(),
    }),
}));

it('offers every color when creating a tag', () => {
    render(<TagSelector selectedIds={[]} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', {name: 'tags.new'}));
    for (const color of PALETTE) {
        expect(
            screen.getByRole('button', {name: `connectionAppearance.a11y.tagColor ${color}`}),
        ).toBeVisible();
    }
});
