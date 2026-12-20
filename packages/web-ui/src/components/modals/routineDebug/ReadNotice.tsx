import {useTranslation} from 'react-i18next';
import type {DebugRead} from '@/types/routineDebug';

export function ReadNotice({data}: {data: DebugRead<unknown>}) {
    const {t} = useTranslation();
    if (data.state === 'available') return null;
    return (
        <p className="break-words px-4 py-2 text-xs leading-relaxed text-secondary">
            <span
                className={
                    data.state === 'unavailable' ? 'font-medium' : 'font-medium text-accent-warning'
                }
            >
                {t(`routineDebug.${data.state}`)}
            </span>
            {data.reason && ` · ${data.reason}`}
        </p>
    );
}
