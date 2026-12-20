import {useEffect, useState, useSyncExternalStore} from 'react';
import {LockKeyhole, Unlock} from 'lucide-react';
import {useTranslation} from 'react-i18next';
import {TemporaryWriteUnlockModal} from '@/components/modals/TemporaryWriteUnlockModal';
import {useDatabase} from '@/hooks/useDatabase';
import {useDrivers} from '@/hooks/useDrivers';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {
    applyWriteUnlockStatus,
    bumpWriteUnlockEpoch,
    formatUnlockRemaining,
    subscribeWriteUnlock,
    writeUnlockEpoch,
    writeUnlockStatus,
} from '@/utils/writeUnlock';

const buttonClass =
    'shrink-0 rounded px-2 py-0.5 text-xs font-medium text-accent-warning hover:bg-accent-warning/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

export function ReadOnlyBanner() {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const {activeConnectionId, connections} = useDatabase();
    const {allDrivers} = useDrivers();
    const [dialogOpen, setDialogOpen] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const connection = connections.find((entry) => entry.id === activeConnectionId);
    const connectionId = connection?.params.read_only ? connection.id : null;
    const status = useSyncExternalStore(
        subscribeWriteUnlock,
        () => (connectionId ? writeUnlockStatus(connectionId) : writeUnlockStatus('')),
        () => writeUnlockStatus(''),
    );
    const driverReadonly =
        allDrivers.find((driver) => driver.id === connection?.params.driver)?.capabilities
            .readonly === true;

    useEffect(() => {
        if (!connectionId) return;
        let cancelled = false;
        const tick = () => {
            const epoch = writeUnlockEpoch(connectionId);
            void client
                .call('temporary_write_status', {connectionId})
                .then((next) => {
                    if (!cancelled && writeUnlockEpoch(connectionId) === epoch) {
                        applyWriteUnlockStatus(connectionId, next);
                    }
                })
                .catch(() => undefined);
        };
        tick();
        const timer = setInterval(tick, 1000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [client, connectionId]);

    if (!connection || !connectionId) return null;

    const lock = (rollback: boolean) => {
        setActionError(null);
        void client
            .call('lock_temporary_writes', {connectionId, rollback})
            .then((next) => {
                applyWriteUnlockStatus(connectionId, next);
                bumpWriteUnlockEpoch(connectionId);
            })
            .catch((caught: unknown) => {
                setActionError(caught instanceof Error ? caught.message : String(caught));
            });
    };

    const time = formatUnlockRemaining(status.remaining_seconds);
    const message = status.held_for_transaction
        ? t('readOnly.heldBanner', {name: connection.name})
        : status.active
          ? t('readOnly.unlockedBanner', {name: connection.name, time})
          : t('readOnly.banner', {name: connection.name});

    return (
        <div
            role="status"
            className="flex items-center gap-2 px-3 py-1 bg-accent-warning/15 border-b border-accent-warning/30 text-accent-warning text-xs shrink-0"
        >
            <span className="flex flex-1 items-center justify-center gap-1.5 min-w-0">
                {status.active ? (
                    <Unlock size={12} aria-hidden="true" />
                ) : (
                    <LockKeyhole size={12} aria-hidden="true" />
                )}
                <span className="truncate">{message}</span>
            </span>
            {status.held_for_transaction && (
                <button type="button" className={buttonClass} onClick={() => lock(true)}>
                    {t('readOnly.rollbackAndLock')}
                </button>
            )}
            {status.active && !status.held_for_transaction && (
                <button type="button" className={buttonClass} onClick={() => lock(false)}>
                    {t('readOnly.lockNow')}
                </button>
            )}
            {!status.active && !driverReadonly && (
                <button type="button" className={buttonClass} onClick={() => setDialogOpen(true)}>
                    {t('readOnly.allowWrites')}
                </button>
            )}
            {actionError && <span role="alert">{actionError}</span>}
            {status.held_for_transaction && (
                <span className="sr-only">{t('readOnly.heldHint')}</span>
            )}
            {dialogOpen && (
                <TemporaryWriteUnlockModal
                    key={connectionId}
                    connectionId={connectionId}
                    connectionName={connection.name}
                    production={connection.environment === 'production'}
                    onClose={() => setDialogOpen(false)}
                />
            )}
        </div>
    );
}
