import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {describe, expect, it} from 'vitest';
import {useCallback, useRef, useState} from 'react';
import {useDialogFocus} from '@/hooks/useDialogFocus';

const fallback = () => document.getElementById('fallback');

/** A tab whose close button opens a question that may close the tab. */
function ClosingTab() {
    const [asking, setAsking] = useState(false);
    const [tabOpen, setTabOpen] = useState(true);
    const dialogRef = useRef<HTMLDivElement>(null);
    const keepRef = useRef<HTMLButtonElement>(null);
    const focusKeep = useCallback(() => keepRef.current, []);
    useDialogFocus(asking, dialogRef, focusKeep, fallback);

    return (
        <>
            <button type="button" id="fallback">
                Next tab
            </button>
            {tabOpen && (
                <button type="button" onClick={() => setAsking(true)}>
                    Close tab
                </button>
            )}
            {asking && (
                <div ref={dialogRef} role="dialog">
                    <button type="button" ref={keepRef} onClick={() => setAsking(false)}>
                        Keep
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            setAsking(false);
                            setTabOpen(false);
                        }}
                    >
                        Close
                    </button>
                </div>
            )}
        </>
    );
}

function openQuestion() {
    const opener = screen.getByText('Close tab');
    opener.focus();
    fireEvent.click(opener);
    return opener;
}

describe('useDialogFocus', () => {
    it('focuses the chosen control when the dialog opens', () => {
        render(<ClosingTab />);
        openQuestion();
        expect(document.activeElement).toBe(screen.getByText('Keep'));
    });

    it('returns focus to the opener when it is still there', async () => {
        render(<ClosingTab />);
        const opener = openQuestion();
        fireEvent.click(screen.getByText('Keep'));
        await waitFor(() => expect(document.activeElement).toBe(opener));
    });

    it('moves focus to the fallback when the answer removed the opener', async () => {
        render(<ClosingTab />);
        openQuestion();
        fireEvent.click(screen.getByText('Close'));
        await waitFor(() => expect(document.activeElement).toBe(fallback()));
    });
});
