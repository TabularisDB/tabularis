import {describe, expect, it} from 'vitest';
import {
    findTypeaheadIndex,
    firstEnabledIndex,
    isInsideSelectMenu,
    lastEnabledIndex,
    nextEnabledIndex,
    SELECT_MENU_ATTRIBUTE,
} from '@/utils/selectNavigation';

describe('selectNavigation', () => {
    describe('nextEnabledIndex', () => {
        const disabled = [false, true, false, true, true];

        it('moves to the next enabled option in either direction', () => {
            expect(nextEnabledIndex(disabled, 0, 1)).toBe(2);
            expect(nextEnabledIndex(disabled, 2, -1)).toBe(0);
        });

        it('stays put at the ends and when nothing enabled is left', () => {
            expect(nextEnabledIndex(disabled, 0, -1)).toBe(0);
            expect(nextEnabledIndex(disabled, 2, 1)).toBe(2);
            expect(nextEnabledIndex([], 0, 1)).toBe(0);
        });
    });

    describe('firstEnabledIndex and lastEnabledIndex', () => {
        it('find the enabled edges', () => {
            const disabled = [true, false, false, true];
            expect(firstEnabledIndex(disabled)).toBe(1);
            expect(lastEnabledIndex(disabled)).toBe(2);
        });

        it('return -1 when every option is disabled or the list is empty', () => {
            expect(firstEnabledIndex([true, true])).toBe(-1);
            expect(lastEnabledIndex([true, true])).toBe(-1);
            expect(firstEnabledIndex([])).toBe(-1);
            expect(lastEnabledIndex([])).toBe(-1);
        });
    });

    describe('findTypeaheadIndex', () => {
        const labels = ['Apple', 'Banana', 'Blueberry', 'Cherry', 'Bilberry'];
        const none = labels.map(() => false);

        it('matches a prefix case-insensitively from the option after the current one', () => {
            expect(findTypeaheadIndex(labels, none, 'b', 0)).toBe(1);
            expect(findTypeaheadIndex(labels, none, 'bl', 1)).toBe(2);
            expect(findTypeaheadIndex(labels, none, 'CH', 0)).toBe(3);
        });

        it('cycles through the options starting with a repeated letter', () => {
            expect(findTypeaheadIndex(labels, none, 'b', 1)).toBe(2);
            expect(findTypeaheadIndex(labels, none, 'bb', 4)).toBe(1);
        });

        it('starts at the first option when nothing is active', () => {
            expect(findTypeaheadIndex(labels, none, 'b', -1)).toBe(1);
            expect(findTypeaheadIndex(labels, none, 'bi', -1)).toBe(4);
        });

        it('skips disabled options and reports no match as -1', () => {
            expect(findTypeaheadIndex(labels, [false, true, false, false, false], 'b', 0)).toBe(2);
            expect(findTypeaheadIndex(labels, none, 'z', 0)).toBe(-1);
            expect(findTypeaheadIndex(labels, none, '', 0)).toBe(-1);
            expect(findTypeaheadIndex([], [], 'a', 0)).toBe(-1);
        });
    });

    describe('isInsideSelectMenu', () => {
        it('is true for a node inside an element marked as a select menu', () => {
            const menu = document.createElement('div');
            menu.setAttribute(SELECT_MENU_ATTRIBUTE, '');
            const option = document.createElement('button');
            menu.appendChild(option);
            document.body.appendChild(menu);
            expect(isInsideSelectMenu(option)).toBe(true);
            menu.remove();
        });

        it('is false for other nodes and for null', () => {
            expect(isInsideSelectMenu(document.body)).toBe(false);
            expect(isInsideSelectMenu(null)).toBe(false);
        });
    });
});
