import {useTranslation} from 'react-i18next';
import {PINNED_RESULT_MAX_BYTES, type PinUnavailableReason} from '@/utils/pinnedResult';

/** Text for why pinning is not possible right now. */
export function usePinUnavailableMessage() {
    const {t} = useTranslation();
    return (reason: PinUnavailableReason | null) =>
        reason === null
            ? null
            : reason === 'tooLarge'
              ? t('editor.pinnedResult.unavailable.tooLarge', {
                    size: Math.round(PINNED_RESULT_MAX_BYTES / (1024 * 1024)),
                })
              : t(`editor.pinnedResult.unavailable.${reason}`);
}
