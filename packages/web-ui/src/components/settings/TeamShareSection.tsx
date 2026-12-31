import {useState} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, Lock, LockOpen, RefreshCw, Trash2, Users} from 'lucide-react';
import clsx from 'clsx';
import {useAlert} from '@/hooks/useAlert';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {useTeamShare} from '@/hooks/useTeamShare';
import {toErrorMessage} from '@/utils/errors';
import {syncChangeCount, teamSharePhase} from '@/utils/teamShare';
import {TeamShareLeaveModal} from '@/components/modals/TeamShareLeaveModal';
import {TeamShareSetupModal} from '@/components/modals/TeamShareSetupModal';
import {TeamShareUnlockModal} from '@/components/modals/TeamShareUnlockModal';
import {SettingRow, SettingSection} from './SettingControls';

const buttonClass =
    'flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-base border border-strong text-sm text-secondary hover:text-accent hover:border-accent-primary/50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

const primaryButtonClass =
    'flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-accent-primary text-sm text-inverse hover:bg-accent-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

const dangerButtonClass =
    'flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-base border border-strong text-sm text-secondary hover:text-accent-error hover:border-accent-error/50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

/**
 * Settings panel for the team share: point this machine at a shared vault,
 * unlock it, sync it, or leave it.
 *
 * Which connections go in the share is decided on the connections screen
 * instead, where they already are and can be multi-selected — a picker here
 * would be an unusable list for anyone with more than a handful of servers.
 */
export function TeamShareSection() {
    const {t} = useTranslation();
    const {showAlert} = useAlert();
    const client = useTabularisClient();
    // Follows the startup prompt, a lock and background syncs instead of
    // showing what it read when it opened. The connection list follows on its
    // own: every sync and a leave emit `team-share-synced`, which the database
    // provider reloads on.
    const {status, setStatus} = useTeamShare();
    const [isSetupOpen, setIsSetupOpen] = useState(false);
    const [isUnlockOpen, setIsUnlockOpen] = useState(false);
    const [isLeaveOpen, setIsLeaveOpen] = useState(false);
    const [isSyncing, setIsSyncing] = useState(false);

    const phase = teamSharePhase(status);

    const handleSync = async () => {
        setIsSyncing(true);
        try {
            setStatus(await client.call('sync_team_share', undefined));
        } catch (e) {
            showAlert(toErrorMessage(e));
        } finally {
            setIsSyncing(false);
        }
    };

    const handleLock = async () => {
        try {
            setStatus(await client.call('lock_team_share', undefined));
        } catch (e) {
            showAlert(toErrorMessage(e));
        }
    };

    const handleLeave = async (keepConnections: boolean) => {
        try {
            setStatus(await client.call('disable_team_share', {keepConnections}));
            setIsLeaveOpen(false);
        } catch (e) {
            showAlert(toErrorMessage(e));
        }
    };

    const lastSyncCount = syncChangeCount(status?.lastSync ?? null);

    return (
        <SettingSection
            title={t('settings.teamShare.title')}
            description={t('settings.teamShare.description')}
        >
            <SettingRow
                label={t('settings.teamShare.vault')}
                description={t('settings.teamShare.vaultDesc')}
                vertical
            >
                <div className="rounded-lg border border-default bg-base px-3 py-2.5">
                    <div className="flex items-center gap-2 mb-1">
                        <PhaseBadge phase={phase} />
                        {status?.revision != null && (
                            <span className="text-[11px] text-muted">
                                {t('settings.teamShare.revision', {revision: status.revision})}
                            </span>
                        )}
                    </div>
                    <div
                        className="font-mono text-sm text-primary break-all"
                        data-testid="team-share-path"
                    >
                        <bdi>{status?.path ?? t('settings.teamShare.notConfigured')}</bdi>
                    </div>
                    {status?.updatedBy && status.updatedAt && (
                        <div className="text-xs text-muted mt-1">
                            {t('settings.teamShare.lastWrite', {
                                who: status.updatedBy,
                                when: status.updatedAt,
                            })}
                        </div>
                    )}
                </div>

                {phase === 'unreachable' && (
                    <p className="mt-2 text-xs text-accent-warning flex items-start gap-1.5">
                        <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                        <span>{t('settings.teamShare.unreachable')}</span>
                    </p>
                )}

                <div className="flex flex-wrap items-center gap-2 mt-3">
                    {phase === 'disabled' ? (
                        <button
                            type="button"
                            onClick={() => setIsSetupOpen(true)}
                            className={primaryButtonClass}
                        >
                            <Users size={14} />
                            {t('settings.teamShare.setUp')}
                        </button>
                    ) : (
                        <>
                            {status?.unlocked ? (
                                <>
                                    <button
                                        type="button"
                                        onClick={() => void handleSync()}
                                        disabled={isSyncing}
                                        className={primaryButtonClass}
                                    >
                                        <RefreshCw
                                            size={14}
                                            className={clsx(isSyncing && 'animate-spin')}
                                        />
                                        {t('settings.teamShare.syncNow')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => void handleLock()}
                                        className={buttonClass}
                                    >
                                        <Lock size={14} />
                                        {t('settings.teamShare.lock')}
                                    </button>
                                </>
                            ) : (
                                <button
                                    type="button"
                                    onClick={() => setIsUnlockOpen(true)}
                                    disabled={phase === 'unreachable'}
                                    className={primaryButtonClass}
                                >
                                    <LockOpen size={14} />
                                    {t('settings.teamShare.unlock')}
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => setIsLeaveOpen(true)}
                                className={dangerButtonClass}
                            >
                                <Trash2 size={14} />
                                {t('settings.teamShare.disable')}
                            </button>
                        </>
                    )}
                </div>

                {status?.lastSync && (
                    <p className="mt-3 text-xs text-muted">
                        {lastSyncCount === 0
                            ? t('settings.teamShare.syncUpToDate')
                            : t('settings.teamShare.syncSummary', {
                                  pulled: status.lastSync.pulled,
                                  pushed: status.lastSync.pushed,
                                  conflicts: status.lastSync.conflicts,
                                  removed: status.lastSync.removed,
                              })}
                    </p>
                )}
            </SettingRow>

            {status?.configured && (
                <SettingRow
                    label={t('settings.teamShare.membership')}
                    description={t('settings.teamShare.membershipDesc')}
                    vertical
                >
                    <p className="text-xs text-muted">
                        {status.unlocked
                            ? t('settings.teamShare.membershipHint', {
                                  count: status.sharedConnectionIds.length,
                              })
                            : t('settings.teamShare.unlockToManage')}
                    </p>
                </SettingRow>
            )}

            <TeamShareSetupModal
                isOpen={isSetupOpen}
                onConfigured={(next) => {
                    setStatus(next);
                    setIsSetupOpen(false);
                }}
                onClose={() => setIsSetupOpen(false)}
            />
            <TeamShareLeaveModal
                isOpen={isLeaveOpen}
                unlocked={status?.unlocked ?? false}
                sharedCount={status?.sharedConnectionIds.length ?? 0}
                onConfirm={handleLeave}
                onClose={() => setIsLeaveOpen(false)}
            />
            <TeamShareUnlockModal
                isOpen={isUnlockOpen}
                status={status}
                onUnlocked={(next) => {
                    setStatus(next);
                    setIsUnlockOpen(false);
                }}
                onClose={() => setIsUnlockOpen(false)}
            />
        </SettingSection>
    );
}

function PhaseBadge({phase}: {phase: ReturnType<typeof teamSharePhase>}) {
    const {t} = useTranslation();
    const tone =
        phase === 'unlocked'
            ? 'text-accent-success'
            : phase === 'locked'
              ? 'text-accent-warning'
              : phase === 'unreachable'
                ? 'text-accent-error'
                : 'text-muted';
    return (
        <span className={clsx('text-[11px] uppercase tracking-wider', tone)}>
            {t(`settings.teamShare.phase.${phase}`)}
        </span>
    );
}
