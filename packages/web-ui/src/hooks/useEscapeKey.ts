import {useEffect, useRef} from 'react';
import {isTextCompositionKeyEvent} from '@/utils/keyboardEvents';

const modalStack: symbol[] = [];

export const useEscapeKey = (isOpen: boolean, onClose: () => void) => {
    const id = useRef(Symbol());
    // The latest callback, read when Escape is pressed. Re-registering on every
    // new `onClose` would push this layer back on top of the stack, above a
    // picker or dialog that opened after it, and Escape would close the wrong one.
    const onCloseRef = useRef(onClose);
    useEffect(() => {
        onCloseRef.current = onClose;
    });

    useEffect(() => {
        if (!isOpen) return;

        const modalId = id.current;
        modalStack.push(modalId);

        const handleKeyDown = (e: KeyboardEvent) => {
            if (
                e.key === 'Escape' &&
                !isTextCompositionKeyEvent(e) &&
                modalStack[modalStack.length - 1] === modalId
            ) {
                e.preventDefault();
                onCloseRef.current();
            }
        };

        window.addEventListener('keydown', handleKeyDown, true);

        return () => {
            const idx = modalStack.lastIndexOf(modalId);
            if (idx !== -1) modalStack.splice(idx, 1);
            window.removeEventListener('keydown', handleKeyDown, true);
        };
    }, [isOpen]);
};
