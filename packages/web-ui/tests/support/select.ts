import {fireEvent, screen, within} from '@testing-library/react';

/**
 * Helpers for the themed `Select` (a button that opens a `role="listbox"` menu
 * in a portal), which replaced the native `<select>` and its `selectOptions`.
 */

/** Opens the menu of a select trigger. */
export const openSelect = (trigger: HTMLElement): HTMLElement => {
    fireEvent.click(trigger);
    return screen.getByRole('listbox');
};

/** Picks an option by its visible label: opens the menu, clicks the option. */
export const chooseOption = (trigger: HTMLElement, name: string | RegExp): void => {
    const listbox = openSelect(trigger);
    fireEvent.click(within(listbox).getByRole('option', {name}));
};

/** Visible labels of the options of an open menu, in order. */
export const optionLabels = (): string[] =>
    within(screen.getByRole('listbox'))
        .getAllByRole('option')
        .map((option) => option.textContent ?? '');

/** Every select trigger under `root`, in document order. For selects that have no accessible name. */
export const selectTriggers = (root: ParentNode = document): HTMLElement[] =>
    Array.from(root.querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]'));
