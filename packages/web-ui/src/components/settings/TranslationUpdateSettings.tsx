import {useState} from 'react';
import {useLingui} from '@lingui/react/macro';

import {
    getOtaIntervalMinutes,
    isOtaEnabled,
    setOtaEnabled,
    setOtaIntervalMinutes,
} from '@/i18n/ota';
import {SettingNumberInput, SettingRow, SettingSection, SettingToggle} from './SettingControls';

export function TranslationUpdateSettings() {
    const {t} = useLingui();
    const [enabled, setEnabled] = useState(isOtaEnabled);
    const [interval, setInterval] = useState(getOtaIntervalMinutes);

    return (
        <SettingSection title={t`Translation updates`}>
            <SettingRow
                label={t`Automatic updates`}
                description={t`Fetch the latest translations from the cloud without waiting for an app update.`}
            >
                <SettingToggle
                    checked={enabled}
                    onChange={(value) => {
                        setOtaEnabled(value);
                        setEnabled(value);
                    }}
                />
            </SettingRow>
            {enabled && (
                <SettingRow
                    label={t`Check interval`}
                    description={t`How often to check for new translations.`}
                >
                    <SettingNumberInput
                        value={interval}
                        min={1}
                        suffix={t`minutes`}
                        fallback={15}
                        onChange={(value) => {
                            const minutes = Math.max(1, value);
                            setOtaIntervalMinutes(minutes);
                            setInterval(minutes);
                        }}
                    />
                </SettingRow>
            )}
        </SettingSection>
    );
}
