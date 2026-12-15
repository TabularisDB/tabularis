import {useState} from 'react';
import {act, fireEvent, render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {describe, expect, it, vi} from 'vitest';
import {Select} from '@/components/ui/Select';
import {Modal} from '@/components/ui/Modal';
import {chooseOption, openSelect, optionLabels} from '../../support/select';

// The global setup renders every icon as nothing; the check mark must be findable.
vi.mock('lucide-react', () => {
    const icon = (name: string) => () => <svg data-testid={`icon-${name}`} aria-hidden="true" />;
    return {
        Check: icon('check'),
        Search: icon('search'),
        ChevronDown: icon('chevron-down'),
        X: icon('x'),
    };
});

const FRUIT = ['apple', 'banana', 'cherry', 'blueberry'];

function Harness({
    onChange,
    initial = 'banana',
    ...props
}: Partial<React.ComponentProps<typeof Select>> & {initial?: string | null}) {
    const [value, setValue] = useState<string | null>(initial);
    return (
        <Select
            ariaLabel="Fruit"
            value={value}
            options={FRUIT}
            searchable={false}
            {...props}
            onChange={(next) => {
                setValue(next);
                onChange?.(next);
            }}
        />
    );
}

const trigger = () => screen.getByRole('button', {name: 'Fruit'});
const activeOption = () => {
    const id = screen.getByRole('listbox').getAttribute('aria-activedescendant');
    return id ? document.getElementById(id) : null;
};

describe('Select', () => {
    it('names the trigger and selects a labeled option', () => {
        const onChange = vi.fn();
        render(
            <Select
                ariaLabel="Connection string example"
                value={null}
                options={['mysql://localhost/shop']}
                labels={{'mysql://localhost/shop': 'Local MySQL'}}
                placeholder="Choose an example"
                searchable={false}
                onChange={onChange}
            />,
        );

        const trigger = screen.getByRole('button', {
            name: 'Connection string example',
        });
        expect(trigger).toHaveTextContent('Choose an example');
        expect(trigger).toHaveClass('focus-visible:outline-focus');

        fireEvent.click(trigger);
        fireEvent.click(screen.getByRole('option', {name: 'Local MySQL'}));
        expect(onChange).toHaveBeenCalledWith('mysql://localhost/shop');
    });

    describe('semantics', () => {
        it('exposes a listbox popup on the trigger and options with their selected state', () => {
            render(<Harness />);
            expect(trigger()).toHaveAttribute('aria-haspopup', 'listbox');
            expect(trigger()).toHaveAttribute('aria-expanded', 'false');
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

            openSelect(trigger());

            expect(trigger()).toHaveAttribute('aria-expanded', 'true');
            const listbox = screen.getByRole('listbox', {name: 'Fruit'});
            expect(trigger()).toHaveAttribute('aria-controls', listbox.id);
            const options = within(listbox).getAllByRole('option');
            expect(options.map((option) => option.getAttribute('aria-selected'))).toEqual([
                'false',
                'true',
                'false',
                'false',
            ]);
        });

        it('renders the menu in a portal under the body, above modals', () => {
            const {container} = render(<Harness />);
            openSelect(trigger());
            const listbox = screen.getByRole('listbox');
            expect(container).not.toContainElement(listbox);
            const menu = listbox.parentElement as HTMLElement;
            expect(menu.parentElement).toBe(document.body);
            expect(menu.className).toContain('z-[300]');
        });

        it('limits standard option labels to two lines', () => {
            const label = 'A long option label that should stay compact in the menu '.repeat(4);
            render(
                <Select ariaLabel="Choices" value={null} options={[label]} onChange={vi.fn()} />,
            );
            openSelect(screen.getByRole('button', {name: 'Choices'}));
            const option = screen.getByRole('option');
            expect(within(option).getByText(label.trim())).toHaveClass('line-clamp-2');
        });

        it('shows the label of the value, the placeholder for none, and a real empty option', () => {
            const {rerender} = render(
                <Select
                    ariaLabel="Level"
                    value={null}
                    options={['', 'WARN']}
                    labels={{'': 'All levels', WARN: 'Warnings'}}
                    placeholder="Pick"
                    onChange={vi.fn()}
                />,
            );
            expect(screen.getByRole('button', {name: 'Level'})).toHaveTextContent('Pick');
            rerender(
                <Select
                    ariaLabel="Level"
                    value=""
                    options={['', 'WARN']}
                    labels={{'': 'All levels', WARN: 'Warnings'}}
                    placeholder="Pick"
                    onChange={vi.fn()}
                />,
            );
            expect(screen.getByRole('button', {name: 'Level'})).toHaveTextContent('All levels');
        });

        it('applies a variant, mono and the active look without a native select', () => {
            const {container} = render(<Harness variant="toolbar" mono active />);
            expect(container.querySelector('select')).toBeNull();
            expect(trigger()).toHaveClass('text-xs', 'font-mono', 'text-accent');
            expect(trigger()).toHaveAttribute('data-active', 'true');
        });

        it('marks only the selected option with a check mark and the accent text', () => {
            render(<Harness />);
            openSelect(trigger());
            const options = screen.getAllByRole('option');
            const selected = options.filter(
                (option) => option.getAttribute('aria-selected') === 'true',
            );
            expect(selected).toHaveLength(1);
            expect(selected[0]).toHaveTextContent('banana');
            expect(selected[0].querySelector('svg')).not.toBeNull();
            expect(options.filter((option) => option.querySelector('svg'))).toEqual(selected);
        });

        it('tells the selected option from the one the pointer or keys are on', () => {
            render(<Harness />);
            openSelect(trigger());
            const [apple, banana] = screen.getAllByRole('option');
            // Selected (banana) is also the active row on open: no keyboard outline yet.
            expect(banana).not.toHaveClass('outline');

            fireEvent.mouseMove(apple);
            expect(apple).toHaveClass('bg-surface-tertiary');
            expect(apple).not.toHaveClass('outline');
            expect(apple.querySelector('svg')).toBeNull();
            expect(banana).toHaveClass('bg-surface-secondary', 'text-accent');

            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'ArrowUp'});
            expect(apple).toHaveClass('outline');
            expect(banana).not.toHaveClass('outline');
        });

        it('sets no native title on the trigger, the listbox or any option', () => {
            const {container} = render(<Harness />);
            expect(trigger()).not.toHaveAttribute('title');
            openSelect(trigger());
            expect(screen.getByRole('listbox')).not.toHaveAttribute('title');
            for (const option of screen.getAllByRole('option')) {
                expect(option).not.toHaveAttribute('title');
            }
            expect(container.querySelector('[title]')).toBeNull();
            expect(document.body.querySelector('[data-themed-select-menu] [title]')).toBeNull();
        });

        it('exposes the invalid state on the trigger only while there is an error', () => {
            const {rerender} = render(<Harness hasError />);
            expect(trigger()).toHaveAttribute('aria-invalid', 'true');
            rerender(<Harness />);
            expect(trigger()).not.toHaveAttribute('aria-invalid');
        });

        it('names the opened listbox after the label of the trigger when there is no ariaLabel', () => {
            render(
                <>
                    <label htmlFor="scope">Search scope</label>
                    <Select id="scope" value="a" options={['a', 'b']} onChange={vi.fn()} />
                </>,
            );
            openSelect(screen.getByRole('button', {name: /Search scope/}));
            expect(screen.getByRole('listbox', {name: 'Search scope'})).toBeInTheDocument();
        });

        it('lets a long option label wrap instead of truncating it', () => {
            render(<Harness options={['a-very-long-label-that-shares-a-prefix', 'short']} />);
            openSelect(trigger());
            for (const option of screen.getAllByRole('option')) {
                const label = option.querySelector('span.flex-1') as HTMLElement;
                expect(label).toHaveClass('break-words', 'line-clamp-2');
                expect(label).not.toHaveClass('truncate');
            }
        });

        it('keeps values named like Object.prototype members as plain options', () => {
            render(
                <Harness
                    initial="__proto__"
                    options={['__proto__', 'constructor', 'toString']}
                    labels={{toString: 'Own label'}}
                />,
            );
            expect(trigger()).toHaveTextContent('__proto__');
            openSelect(trigger());
            expect(optionLabels()).toEqual(['__proto__', 'constructor', 'Own label']);
        });

        it('searches a long list that contains such values without throwing', async () => {
            const user = userEvent.setup();
            const options = ['__proto__', ...Array.from({length: 10}, (_, i) => `t${i}`)];
            render(<Harness options={options} labels={{}} searchable />);
            openSelect(trigger());
            await user.keyboard('proto');
            expect(optionLabels()).toEqual(['__proto__']);
        });

        it('flags an error with the error border and ties the hint to the trigger', () => {
            render(<Harness hasError ariaDescribedBy="hint" />);
            expect(trigger()).toHaveClass('border-accent-error');
            expect(trigger()).toHaveAttribute('aria-describedby', 'hint');
        });
    });

    describe('mouse', () => {
        it('opens, picks an option, closes and gives focus back to the trigger', () => {
            const onChange = vi.fn();
            render(<Harness onChange={onChange} />);

            fireEvent.click(trigger());
            fireEvent.click(screen.getByRole('option', {name: 'cherry'}));

            expect(onChange).toHaveBeenCalledExactlyOnceWith('cherry');
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            expect(trigger()).toHaveTextContent('cherry');
            expect(trigger()).toHaveFocus();
        });

        it('does not report a pick of the value it already has', () => {
            const onChange = vi.fn();
            render(<Harness onChange={onChange} />);
            chooseOption(trigger(), 'banana');
            expect(onChange).not.toHaveBeenCalled();
        });

        it('toggles closed on a second click of the trigger', () => {
            render(<Harness />);
            fireEvent.click(trigger());
            fireEvent.click(trigger());
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
        });

        it('closes on a click outside without moving focus back', () => {
            render(
                <>
                    <Harness />
                    <button type="button">elsewhere</button>
                </>,
            );
            fireEvent.click(trigger());
            fireEvent.mouseDown(screen.getByRole('button', {name: 'elsewhere'}));
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
        });
    });

    describe('keyboard', () => {
        it.each(['Enter', ' ', 'ArrowDown', 'ArrowUp'])('opens the menu on %j', (key) => {
            render(<Harness />);
            fireEvent.keyDown(trigger(), {key});
            expect(screen.getByRole('listbox')).toBeInTheDocument();
            expect(trigger()).toHaveAttribute('aria-expanded', 'true');
        });

        it('starts on the selected option, or the first one without a value', () => {
            const {unmount} = render(<Harness />);
            fireEvent.keyDown(trigger(), {key: 'ArrowDown'});
            expect(activeOption()).toHaveTextContent('banana');
            unmount();

            render(<Harness initial={null} />);
            fireEvent.keyDown(trigger(), {key: 'ArrowDown'});
            expect(activeOption()).toHaveTextContent('apple');
        });

        it('moves with the arrow keys, Home and End, without wrapping', () => {
            render(<Harness />);
            openSelect(trigger());
            const list = screen.getByRole('listbox');

            fireEvent.keyDown(list, {key: 'ArrowDown'});
            expect(activeOption()).toHaveTextContent('cherry');
            fireEvent.keyDown(list, {key: 'End'});
            expect(activeOption()).toHaveTextContent('blueberry');
            fireEvent.keyDown(list, {key: 'ArrowDown'});
            expect(activeOption()).toHaveTextContent('blueberry');
            fireEvent.keyDown(list, {key: 'Home'});
            expect(activeOption()).toHaveTextContent('apple');
            fireEvent.keyDown(list, {key: 'ArrowUp'});
            expect(activeOption()).toHaveTextContent('apple');
        });

        it('picks the active option on Enter and on Space', () => {
            const onChange = vi.fn();
            render(<Harness onChange={onChange} />);

            openSelect(trigger());
            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'ArrowDown'});
            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'Enter'});
            expect(onChange).toHaveBeenLastCalledWith('cherry');
            expect(trigger()).toHaveFocus();

            openSelect(trigger());
            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'Home'});
            fireEvent.keyDown(screen.getByRole('listbox'), {key: ' '});
            expect(onChange).toHaveBeenLastCalledWith('apple');
        });

        it('skips disabled options and never picks one', () => {
            const onChange = vi.fn();
            render(<Harness onChange={onChange} disabledOptions={['cherry']} />);
            openSelect(trigger());
            const list = screen.getByRole('listbox');

            expect(screen.getByRole('option', {name: 'cherry'})).toHaveAttribute(
                'aria-disabled',
                'true',
            );
            fireEvent.keyDown(list, {key: 'ArrowDown'});
            expect(activeOption()).toHaveTextContent('blueberry');
            fireEvent.click(screen.getByRole('option', {name: 'cherry'}));
            expect(onChange).not.toHaveBeenCalled();
            expect(screen.getByRole('listbox')).toBeInTheDocument();
        });

        it('jumps to an option by typing its first letters', () => {
            render(<Harness initial="apple" />);
            openSelect(trigger());
            const list = screen.getByRole('listbox');

            fireEvent.keyDown(list, {key: 'b'});
            expect(activeOption()).toHaveTextContent('banana');
            fireEvent.keyDown(list, {key: 'l'});
            expect(activeOption()).toHaveTextContent('blueberry');
        });

        it('closes on Escape, keeps the value and returns focus to the trigger', () => {
            const onChange = vi.fn();
            render(<Harness onChange={onChange} />);
            openSelect(trigger());

            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'Escape'});

            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            expect(onChange).not.toHaveBeenCalled();
            expect(trigger()).toHaveFocus();
        });

        it('moves focus into the menu while it is open', () => {
            render(<Harness />);
            openSelect(trigger());
            expect(screen.getByRole('listbox')).toHaveFocus();
        });

        it('works with real key presses', async () => {
            const user = userEvent.setup();
            const onChange = vi.fn();
            render(<Harness onChange={onChange} />);

            await user.tab();
            expect(trigger()).toHaveFocus();
            await user.keyboard('{Enter}');
            await user.keyboard('{ArrowDown}{Enter}');

            expect(onChange).toHaveBeenCalledExactlyOnceWith('cherry');
            expect(trigger()).toHaveFocus();
        });
    });

    describe('inside a modal', () => {
        function ModalWithSelect({onClose}: {onClose: () => void}) {
            return (
                <Modal isOpen onClose={onClose}>
                    <div role="dialog" aria-modal="true" aria-label="Dialog">
                        <Harness />
                    </div>
                </Modal>
            );
        }

        it('closes only the menu on the first Escape and the modal on the next', () => {
            const onClose = vi.fn();
            render(<ModalWithSelect onClose={onClose} />);
            openSelect(trigger());

            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'Escape'});
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            expect(onClose).not.toHaveBeenCalled();

            fireEvent.keyDown(trigger(), {key: 'Escape'});
            expect(onClose).toHaveBeenCalledOnce();
        });

        it('does not let Escape reach listeners above the open menu', () => {
            const onKeyDown = vi.fn();
            render(
                // The key handler observes bubbling keys only.
                // eslint-disable-next-line jsx-a11y/no-static-element-interactions
                <div onKeyDown={onKeyDown}>
                    <Harness />
                </div>,
            );
            openSelect(trigger());
            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'Escape'});
            expect(onKeyDown).not.toHaveBeenCalled();
        });

        it('keeps Escape on the menu when the modal re-renders with a new onClose', () => {
            const first = vi.fn();
            const second = vi.fn();
            const {rerender} = render(<ModalWithSelect onClose={first} />);
            openSelect(trigger());

            // A parent re-render hands the modal a fresh callback while the menu is open.
            rerender(<ModalWithSelect onClose={second} />);

            fireEvent.keyDown(window, {key: 'Escape'});
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            expect(first).not.toHaveBeenCalled();
            expect(second).not.toHaveBeenCalled();

            fireEvent.keyDown(window, {key: 'Escape'});
            expect(second).toHaveBeenCalledOnce();
            expect(first).not.toHaveBeenCalled();
        });

        it('keeps Enter inside the menu instead of passing it to the dialog', () => {
            const onKeyDown = vi.fn();
            render(
                // eslint-disable-next-line jsx-a11y/no-static-element-interactions
                <div onKeyDown={onKeyDown}>
                    <Harness />
                </div>,
            );
            fireEvent.keyDown(trigger(), {key: 'Enter'});
            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'Enter'});
            expect(onKeyDown).not.toHaveBeenCalled();
        });

        it('lets a click inside the menu through without a surrounding mousedown closing it', () => {
            const onClose = vi.fn();
            render(
                <Modal isOpen onClose={onClose} closeOnBackdrop>
                    <div role="dialog" aria-modal="true" aria-label="Dialog">
                        <Harness />
                    </div>
                </Modal>,
            );
            openSelect(trigger());
            fireEvent.mouseDown(screen.getByRole('option', {name: 'cherry'}));
            fireEvent.click(screen.getByRole('option', {name: 'cherry'}));
            expect(onClose).not.toHaveBeenCalled();
            expect(trigger()).toHaveTextContent('cherry');
        });
    });

    describe('position', () => {
        const rects = (menuWidth: number) =>
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
                this: HTMLElement,
            ) {
                const isMenu = this.hasAttribute('data-themed-select-menu');
                const width = isMenu ? menuWidth : 100;
                const left = isMenu ? 0 : 1100;
                return {
                    x: left,
                    y: 0,
                    top: 0,
                    bottom: 30,
                    left,
                    right: left + width,
                    width,
                    height: 30,
                    toJSON: () => ({}),
                };
            });

        it('keeps the right edge of a wide menu inside the viewport', () => {
            const original = window.innerWidth;
            window.innerWidth = 1280;
            const spy = rects(320);
            try {
                render(<Harness />);
                openSelect(trigger());
                const menu = screen.getByRole('listbox').parentElement as HTMLElement;
                // 1280 - 320 (rendered width) - 8 (margin), not 1100.
                expect(menu.style.left).toBe('952px');
            } finally {
                spy.mockRestore();
                window.innerWidth = original;
            }
        });

        it('leaves a short menu where the trigger is', () => {
            const original = window.innerWidth;
            window.innerWidth = 1280;
            const spy = rects(100);
            try {
                render(<Harness />);
                openSelect(trigger());
                const menu = screen.getByRole('listbox').parentElement as HTMLElement;
                expect(menu.style.left).toBe('1100px');
            } finally {
                spy.mockRestore();
                window.innerWidth = original;
            }
        });
    });

    describe('disabled', () => {
        it('does not open by click or key', () => {
            render(<Harness disabled />);
            expect(trigger()).toBeDisabled();
            fireEvent.click(trigger());
            fireEvent.keyDown(trigger(), {key: 'ArrowDown'});
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            expect(trigger()).toHaveAttribute('aria-expanded', 'false');
        });
    });

    describe('search', () => {
        const MANY = Array.from({length: 12}, (_, i) => `item-${i + 1}`);

        it('shows a search box only for long lists unless told otherwise', () => {
            const {unmount} = render(
                <Select ariaLabel="Few" value={null} options={FRUIT} onChange={vi.fn()} />,
            );
            openSelect(screen.getByRole('button', {name: 'Few'}));
            expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
            unmount();

            render(<Select ariaLabel="Many" value={null} options={MANY} onChange={vi.fn()} />);
            openSelect(screen.getByRole('button', {name: 'Many'}));
            expect(screen.getByRole('combobox')).toHaveFocus();
        });

        it('filters by label, moves through the matches and picks one with Enter', async () => {
            const user = userEvent.setup();
            const onChange = vi.fn();
            render(
                <Select
                    ariaLabel="Many"
                    value={null}
                    options={MANY}
                    labels={{'item-12': 'Twelfth'}}
                    onChange={onChange}
                />,
            );
            openSelect(screen.getByRole('button', {name: 'Many'}));

            await user.keyboard('item-1');
            expect(optionLabels()).toEqual(['item-1', 'item-10', 'item-11']);
            await user.keyboard('{ArrowDown}{Enter}');
            expect(onChange).toHaveBeenCalledExactlyOnceWith('item-10');
        });

        it('says so when nothing matches', async () => {
            const user = userEvent.setup();
            render(
                <Select
                    ariaLabel="Many"
                    value={null}
                    options={MANY}
                    noResultsLabel="Nothing here"
                    onChange={vi.fn()}
                />,
            );
            openSelect(screen.getByRole('button', {name: 'Many'}));
            await user.keyboard('zzz');
            expect(screen.getByText('Nothing here')).toBeInTheDocument();
            expect(screen.queryByRole('option')).not.toBeInTheDocument();
        });

        it('selects nothing on Enter or Space after a search without matches', async () => {
            const user = userEvent.setup();
            const onChange = vi.fn();
            render(<Select ariaLabel="Many" value={null} options={MANY} onChange={onChange} />);
            openSelect(screen.getByRole('button', {name: 'Many'}));
            await user.keyboard('zzz{Enter}');
            expect(onChange).not.toHaveBeenCalled();
            expect(screen.getByRole('listbox')).toBeInTheDocument();

            fireEvent.keyDown(screen.getByRole('listbox'), {key: ' '});
            expect(onChange).not.toHaveBeenCalled();
            expect(screen.getByRole('listbox')).toBeInTheDocument();
        });

        it('still picks a real empty-string option with Enter', () => {
            const onChange = vi.fn();
            render(
                <Select
                    ariaLabel="Level"
                    value="WARN"
                    options={['', 'WARN']}
                    labels={{'': 'All levels'}}
                    searchable={false}
                    onChange={onChange}
                />,
            );
            fireEvent.keyDown(screen.getByRole('button', {name: 'Level'}), {key: 'Enter'});
            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'ArrowUp'});
            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'Enter'});
            expect(onChange).toHaveBeenCalledExactlyOnceWith('');
        });

        it('labels the search box and the empty state from the translations by default', async () => {
            const user = userEvent.setup();
            render(<Select ariaLabel="Many" value={null} options={MANY} onChange={vi.fn()} />);
            openSelect(screen.getByRole('button', {name: 'Many'}));
            expect(screen.getByRole('combobox', {name: 'common.search'})).toBeInTheDocument();
            await user.keyboard('zzz');
            expect(screen.getByText('common.noResults')).toBeInTheDocument();
        });

        it('closes on Escape from the search box', async () => {
            const user = userEvent.setup();
            render(<Select ariaLabel="Many" value={null} options={MANY} onChange={vi.fn()} />);
            openSelect(screen.getByRole('button', {name: 'Many'}));
            await user.keyboard('{Escape}');
            await act(async () => {});
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'Many'})).toHaveFocus();
        });
    });
});
