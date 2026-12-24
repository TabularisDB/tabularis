import {useRef} from 'react';
import {createPortal} from 'react-dom';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {useVisualViewportOverlay} from '@/hooks/useVisualViewport';

interface ModalProps {
    isOpen: boolean;
    onClose: () => void;
    children: React.ReactNode;
    overlayClassName?: string;
    closeOnBackdrop?: boolean;
    /**
     * Set to false for dialogs where closing is itself a decision (for example
     * the AI approval panel, where closing denies the pending request), so a
     * stray Escape does not act. Nested dialogs opened above it still close on
     * Escape.
     */
    closeOnEscape?: boolean;
    /**
     * When true, the dialog expands to fill the compact viewport (<48rem) so
     * complex forms and multi-step workflows have maximum room while keeping
     * desktop sizing unchanged.
     */
    fullScreenOnCompact?: boolean;
}

export const Modal = ({
    isOpen,
    onClose,
    children,
    overlayClassName = 'fixed inset-0 bg-black/50 flex items-center justify-center z-[100] backdrop-blur-sm',
    closeOnBackdrop = false,
    closeOnEscape = true,
    fullScreenOnCompact = false,
}: ModalProps) => {
    const overlayRef = useRef<HTMLDivElement>(null);
    useEscapeKey(isOpen && closeOnEscape, onClose);
    useVisualViewportOverlay(isOpen, overlayRef);

    if (!isOpen) return null;

    return createPortal(
        // Backdrop only: the dialog inside carries the semantics, Escape closes it
        // via useEscapeKey, and clicks on the child never reach this check.
        <div
            ref={overlayRef}
            role="presentation"
            data-modal-overlay=""
            data-modal-fullscreen={fullScreenOnCompact ? 'true' : undefined}
            className={overlayClassName}
            onMouseDown={(event) => {
                if (closeOnBackdrop && event.target === event.currentTarget) {
                    onClose();
                }
            }}
        >
            {children}
        </div>,
        document.body,
    );
};
