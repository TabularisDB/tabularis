import {useCallback, useEffect, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {useLocalAdminAccess} from '@/hooks/useLocalAdminAccess';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {listenTeamShare} from '@/hooks/useTeamShare';
import {useToast} from '@/hooks/useToast';
import {
    shouldOpenUnlockPrompt,
    TEAM_SHARE_UNLOCK_REQUEST,
    type TeamShareStatus,
    type UnlockPromptTrigger,
} from '@/utils/teamShare';
import {TeamShareUnlockModal} from './TeamShareUnlockModal';

/**
 * Asks for the team share master password, and reports what a sync resolved.
 *
 * The master password is deliberately not persisted, so the shared credentials
 * are unavailable until it is typed — that is the whole point of the feature,
 * and why this prompt comes back on every launch. Once dismissed it stays
 * closed until the user explicitly asks for something that needs the share
 * (connecting to a shared connection): the backend also reports locked
 * lookups nobody asked for, and reopening on each would make dismissing
 * pointless.
 *
 * Mounted once at the App level, so it shows over whatever page is open.
 */
export function TeamShareGate() {
    const {t} = useTranslation();
    const {showToast} = useToast();
    const client = useTabularisClient();
    const allowed = useLocalAdminAccess();
    const [status, setStatus] = useState<TeamShareStatus | null>(null);
    const [isPromptOpen, setIsPromptOpen] = useState(false);
    // A ref, not state: the listeners below read it without being re-created.
    const dismissedRef = useRef(false);

    const consider = useCallback(
        (trigger: UnlockPromptTrigger) => {
            client
                .call('get_team_share_status', undefined)
                .then((current) => {
                    setStatus(current);
                    if (shouldOpenUnlockPrompt(current, trigger, dismissedRef.current)) {
                        setIsPromptOpen(true);
                    }
                })
                .catch((e: unknown) => {
                    console.error('Failed to read the team share status:', e);
                });
        },
        [client],
    );

    useEffect(() => {
        if (!allowed) return;
        consider('startup');

        // Something reached for a shared connection while the vault was
        // locked. An edit, export or duplicate is the user asking; a lookup
        // may not be.
        const stopLocked = listenTeamShare(client, 'team-share-locked', (payload) =>
            consider(payload?.explicit ? 'explicit' : 'locked'),
        );

        // Unlocked from settings, or left: the prompt has nothing left to ask.
        const stopStatus = listenTeamShare(client, 'team-share-status', (next) => {
            setStatus(next);
            if (next.unlocked || !next.configured) {
                dismissedRef.current = false;
                setIsPromptOpen(false);
            }
        });

        // The user asked for something that needs the share, e.g. connecting.
        const onRequest = () => consider('explicit');
        window.addEventListener(TEAM_SHARE_UNLOCK_REQUEST, onRequest);
        return () => {
            stopLocked();
            stopStatus();
            window.removeEventListener(TEAM_SHARE_UNLOCK_REQUEST, onRequest);
        };
    }, [client, allowed, consider]);

    // A conflict means a teammate's change was overwritten by this machine's.
    // Silently winning is the one outcome the user has to know about: the
    // classic case is a colleague rotating a password we then overwrote.
    useEffect(() => {
        if (!allowed) return;
        return listenTeamShare(client, 'team-share-synced', (report) => {
            const conflicts = report?.conflicts ?? 0;
            if (conflicts > 0) {
                showToast(t('settings.teamShare.conflictToast', {count: conflicts}), {
                    title: t('settings.teamShare.conflictToastTitle'),
                    kind: 'warning',
                    duration: 0,
                });
            }
        });
    }, [client, allowed, showToast, t]);

    const handleUnlocked = useCallback((next: TeamShareStatus) => {
        dismissedRef.current = false;
        setStatus(next);
        setIsPromptOpen(false);
    }, []);

    const handleClose = useCallback(() => {
        dismissedRef.current = true;
        setIsPromptOpen(false);
    }, []);

    return (
        <TeamShareUnlockModal
            isOpen={isPromptOpen}
            status={status}
            onUnlocked={handleUnlocked}
            onClose={handleClose}
        />
    );
}
