/**
 * Pure helpers behind the keyboard behaviour of the themed `Select` dropdown:
 * moving through the options while skipping disabled ones, and typeahead.
 */

/** Index of the next enabled option from `from` in the direction of `step`,
 * clamped to the list (no wrap, like a native select). Returns `from` when
 * there is nothing enabled that way. */
export const nextEnabledIndex = (
    disabled: readonly boolean[],
    from: number,
    step: 1 | -1,
): number => {
    for (let i = from + step; i >= 0 && i < disabled.length; i += step) {
        if (!disabled[i]) return i;
    }
    return from;
};

/** First enabled option, or -1 when every option is disabled (or none exist). */
export const firstEnabledIndex = (disabled: readonly boolean[]): number =>
    disabled.findIndex((isDisabled) => !isDisabled);

/** Last enabled option, or -1 when every option is disabled (or none exist). */
export const lastEnabledIndex = (disabled: readonly boolean[]): number => {
    for (let i = disabled.length - 1; i >= 0; i--) {
        if (!disabled[i]) return i;
    }
    return -1;
};

/**
 * Typeahead: the enabled option whose label starts with `query`, searching
 * from the option after `from` and wrapping around. A single repeated letter
 * ("s", "s") cycles through the options starting with it. Returns -1 when
 * nothing matches.
 */
export const findTypeaheadIndex = (
    labels: readonly string[],
    disabled: readonly boolean[],
    query: string,
    from: number,
): number => {
    const needle = query.toLowerCase();
    if (needle === '' || labels.length === 0) return -1;
    const cycling = needle.split('').every((char) => char === needle[0]);
    const prefix = cycling ? needle[0] : needle;
    // A growing buffer ("ab") re-checks the current option first; a single
    // repeated letter moves on to the next one.
    const start = Math.max(from, 0);
    const offset = cycling && from >= 0 ? 1 : 0;
    for (let step = 0; step < labels.length; step++) {
        const index = (start + offset + step) % labels.length;
        if (!disabled[index] && labels[index].toLowerCase().startsWith(prefix)) {
            return index;
        }
    }
    return -1;
};

/**
 * Attribute on every open menu. A surrounding editor that closes when focus
 * leaves it (`onBlur`) uses it to tell "focus moved into the select menu" from
 * "focus left": the menu lives in a portal, outside the editor's DOM.
 */
export const SELECT_MENU_ATTRIBUTE = 'data-themed-select-menu';

/** True when `node` sits inside an open select menu (see `SELECT_MENU_ATTRIBUTE`). */
export const isInsideSelectMenu = (node: EventTarget | null): boolean =>
    node instanceof Element && node.closest(`[${SELECT_MENU_ATTRIBUTE}]`) !== null;
