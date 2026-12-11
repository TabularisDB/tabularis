import {renderHook} from '@testing-library/react';
import {afterEach, expect, it, vi} from 'vitest';
import {useGridTouch} from '@/hooks/useGridTouch';
import {MEDIA_QUERIES} from '@/utils/responsive';

afterEach(() => vi.unstubAllGlobals());

it.each([
    [0, false, false],
    [640, false, true],
    [641, false, false],
    [1280, true, true],
] as const)(
    'selects the grid editor for width %i and coarse pointer %s',
    (width, coarse, draft) => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: coarse && query === MEDIA_QUERIES.coarsePointer,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }));
        const {result} = renderHook(() => useGridTouch(width));
        expect(result.current.shouldOpenDraft()).toBe(draft);
    },
);
