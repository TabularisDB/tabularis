import {render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {AiChatModelPicker} from '@/components/ui/AiChatModelPicker';
import {useAiChatModels} from '@/hooks/useAiChatModels';

vi.unmock('lucide-react');
const fixtures = vi.hoisted(() => ({
    providers: [
        {
            id: 'local',
            name: 'Local',
            settings: [],
            ai_assistant: {authentication: 'none', default_models: ['shared']},
        },
    ],
    client: {
        call: vi.fn(async (command: string) => {
            switch (command) {
                case 'get_ai_models':
                    return {};
                case 'get_chatgpt_session':
                    return {
                        activeProfileId: 'profile',
                        profiles: [{id: 'profile', connected: true, sharing: true}],
                    };
                case 'get_chatgpt_models':
                    return [
                        {
                            slug: 'shared',
                            displayName: 'Shared',
                            supportedReasoningLevels: [{effort: 'low'}, {effort: 'high'}],
                            defaultReasoningLevel: 'low',
                        },
                        {
                            slug: 'other',
                            displayName: 'Other',
                            supportedReasoningLevels: [{effort: 'medium'}],
                            defaultReasoningLevel: 'medium',
                        },
                        {slug: 'plain', displayName: 'Plain'},
                    ];
            }
        }),
    },
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => fixtures.client}));
vi.mock('@/hooks/useAiProviders', () => ({
    useAiProviders: () => ({providers: fixtures.providers}),
}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({negotiation: {environment: 'tauri'}}),
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {aiProvider: 'chatgpt', aiModel: ''}}),
}));

function Harness() {
    const models = useAiChatModels();
    return (
        <>
            <AiChatModelPicker
                models={models}
                portalTarget={null}
                disabled={false}
                onChange={() => {}}
            />
            <output>{models.reasoningEffort ?? 'unset'}</output>
        </>
    );
}
const trigger = () => screen.findByRole('button', {name: /ai.chatModel ·/});
const option = (name: string) => screen.getByRole('option', {name});
describe('AiChatModelPicker', () => {
    beforeEach(() => localStorage.clear());
    it('keeps focus in the menu when changing models removes the focused reasoning level', async () => {
        const user = userEvent.setup();
        render(<Harness />);
        await user.click(await trigger());
        await user.click(screen.getByRole('radio', {name: /modelPicker.high/}));
        await user.click(option('ChatGPT · Other'));
        expect(screen.getByRole('combobox')).toHaveFocus();
        await user.keyboard('{Escape}');
        expect(await trigger()).toHaveFocus();
    });
    it('uses the catalog default implicitly and isolates efforts by provider and model', async () => {
        const user = userEvent.setup();
        render(<Harness />);
        await user.click(await trigger());
        expect(screen.getByRole('radio', {name: /modelPicker.low/})).toBeChecked();
        expect(screen.getByRole('status')).toHaveTextContent('unset');
        await user.click(screen.getByRole('radio', {name: /modelPicker.high/}));
        expect(screen.getByRole('status')).toHaveTextContent('high');
        await user.click(option('ChatGPT · Other'));
        expect(screen.getByRole('status')).toHaveTextContent('unset');
        expect(screen.getAllByRole('radio')).toHaveLength(1);
        await user.click(option('Local · shared'));
        expect(screen.getByRole('status')).toHaveTextContent('unset');
        await user.click(await trigger());
        expect(screen.queryByRole('radiogroup')).toBeNull();
        await user.click(option('ChatGPT · Shared'));
        expect(screen.getByRole('status')).toHaveTextContent('high');
        await user.click(option('ChatGPT · Plain'));
        await user.click(await trigger());
        expect(screen.queryByRole('radiogroup')).toBeNull();
    });
    it('filters by provider, persists favorites and applies shortcuts to the filtered list', async () => {
        const user = userEvent.setup();
        const view = render(<Harness />);
        await user.click(await trigger());
        await user.click(screen.getByRole('button', {name: /modelPicker.favoriteModel /}));
        view.unmount();
        render(<Harness />);
        await user.click(await trigger());
        await user.click(screen.getByRole('button', {name: 'ai.modelPicker.favoriteModels'}));
        expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1);
        expect(option('ChatGPT · Shared')).toHaveAttribute('aria-selected', 'true');
        await user.click(screen.getByRole('button', {name: 'Local'}));
        expect(screen.getAllByRole('option')).toHaveLength(1);
        expect(screen.getByRole('combobox')).toHaveFocus();
        await user.keyboard('{Control>}1{/Control}');
        expect(await trigger()).toHaveAccessibleName(/Local · shared/);
        expect(await trigger()).toHaveFocus();
    });

    it('opens a long catalog on the active provider and supports a global search', async () => {
        const user = userEvent.setup();
        const extra = Array.from({length: 8}, (_, index) => 'local-' + index);
        fixtures.client.call.mockResolvedValueOnce({local: extra});
        render(<Harness />);
        await user.click(await trigger());
        expect(screen.getByRole('button', {name: 'ChatGPT'})).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        expect(screen.getAllByRole('option')).toHaveLength(3);
        await user.click(screen.getByRole('button', {name: 'ai.modelPicker.allModels'}));
        await user.type(screen.getByRole('combobox'), 'local-7');
        expect(screen.getAllByRole('option')).toHaveLength(1);
        await user.keyboard('{Enter}');
        expect(await trigger()).toHaveAccessibleName(/Local · local-7/);
    });
});
