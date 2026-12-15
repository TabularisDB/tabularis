import {useCallback, useRef, useState, type MouseEvent, type PointerEvent} from 'react';
import {useMediaQuery} from './useMediaQuery';

const TAP_SLOP = 8;
const TOUCH_CONTEXT_MENU_WINDOW_MS = 500;

type TouchGesture = {
    id: number;
    x: number;
    y: number;
    moved: boolean;
    endedAt: number | null;
};

export function useGridTouch(width: number) {
    const coarsePointer = useMediaQuery('(pointer: coarse)');
    const [lastClickWasTouch, setLastClickWasTouch] = useState(false);
    const touchActivation = useRef(false);
    const compactLayout = coarsePointer || (width > 0 && width <= 640);
    const shouldOpenDraft = useCallback(
        () => compactLayout || touchActivation.current,
        [compactLayout],
    );
    const touch = useRef<TouchGesture | null>(null);

    const trackMovement = (event: PointerEvent) => {
        const gesture = touch.current;
        if (!gesture || gesture.id !== event.pointerId || gesture.endedAt !== null) return;
        if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > TAP_SLOP) {
            gesture.moved = true;
        }
    };

    const hasTouchPointer = (event: MouseEvent) =>
        'pointerType' in event.nativeEvent && event.nativeEvent.pointerType === 'touch';

    const isTouchClick = (event: MouseEvent) =>
        hasTouchPointer(event) || (event.detail > 0 && touch.current !== null);

    const suppress = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
    };

    return {
        compact: compactLayout || lastClickWasTouch,
        isTouchClick,
        shouldOpenDraft,
        handlers: {
            onPointerDownCapture(event: PointerEvent) {
                if (event.pointerType !== 'touch') {
                    touch.current = null;
                } else if (touch.current?.endedAt === null) {
                    // A second finger is a gesture, not a new tap.
                    touch.current.moved = true;
                } else {
                    touch.current = {
                        id: event.pointerId,
                        x: event.clientX,
                        y: event.clientY,
                        moved: false,
                        endedAt: null,
                    };
                }
            },
            onPointerMoveCapture: trackMovement,
            onPointerUpCapture(event: PointerEvent) {
                trackMovement(event);
                if (touch.current?.id === event.pointerId) touch.current.endedAt = event.timeStamp;
            },
            onPointerCancelCapture(event: PointerEvent) {
                if (touch.current?.id === event.pointerId) {
                    touch.current.moved = true;
                    touch.current.endedAt = event.timeStamp;
                }
            },
            onClickCapture(event: MouseEvent) {
                touchActivation.current = isTouchClick(event);
                if (touchActivation.current) {
                    if (touch.current?.moved) suppress(event);
                    else setLastClickWasTouch(true);
                } else if (event.detail > 0) {
                    setLastClickWasTouch(false);
                }
            },
            onDoubleClickCapture(event: MouseEvent) {
                // Compatibility dblclick can be a MouseEvent even after a touch click.
                if (isTouchClick(event)) suppress(event);
            },
            onContextMenuCapture(event: MouseEvent) {
                // Touch uses the explicit actions button. After pointerup, a
                // keyboard contextmenu has no touch pointer or click count.
                const endedAt = touch.current?.endedAt;
                const compatibilityEvent =
                    endedAt != null &&
                    event.detail > 0 &&
                    event.timeStamp - endedAt <= TOUCH_CONTEXT_MENU_WINDOW_MS;
                if (endedAt === null || hasTouchPointer(event) || compatibilityEvent) {
                    suppress(event);
                }
            },
        },
    };
}
