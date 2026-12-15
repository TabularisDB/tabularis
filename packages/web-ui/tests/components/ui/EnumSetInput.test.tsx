import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {EnumSetInput} from '@/components/ui/EnumSetInput';

describe('EnumSetInput Escape', () => {
    it.each(['open', 'closed'])('cancels the %s grid editor exactly once', (state) => {
        const onCancel = vi.fn();
        const onClose = vi.fn();
        const onCommitValue = vi.fn();
        const onChange = vi.fn();
        const parentKeyDown = vi.fn();
        render(
            <div role="presentation" onKeyDown={parentKeyDown}>
                <EnumSetInput
                    variant="grid"
                    autoOpen={state === 'open'}
                    value="pending"
                    options={['pending', 'active']}
                    onChange={onChange}
                    onClose={onClose}
                    onCancel={onCancel}
                    onCommitValue={onCommitValue}
                />
            </div>,
        );
        const trigger = screen.getAllByRole('button', {name: 'pending'})[0];
        const target = state === 'open' ? screen.getByRole('button', {name: 'active'}) : trigger;
        target.focus();
        fireEvent.keyDown(target, {key: 'Escape'});

        expect(onCancel).toHaveBeenCalledOnce();
        expect(onClose).not.toHaveBeenCalled();
        expect(onCommitValue).not.toHaveBeenCalled();
        expect(onChange).not.toHaveBeenCalled();
        expect(parentKeyDown).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', {name: 'active'})).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
    });

    it('closes the open picker without moving focus from another field', () => {
        render(
            <>
                <EnumSetInput value="pending" options={['pending', 'active']} onChange={vi.fn()} />
                <input aria-label="Another field" />
            </>,
        );
        fireEvent.click(screen.getByRole('button', {name: 'pending'}));
        expect(screen.getByRole('button', {name: 'active'})).toBeInTheDocument();
        const input = screen.getByRole('textbox', {name: 'Another field'});
        input.focus();
        fireEvent.keyDown(input, {key: 'Escape'});
        expect(screen.queryByRole('button', {name: 'active'})).not.toBeInTheDocument();
        expect(input).toHaveFocus();
    });
});
