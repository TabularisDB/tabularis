import {useMemo, useRef} from 'react';
import {useLingui} from '@lingui/react/macro';
import {TranslationUpdateSettings} from './TranslationUpdateSettings';
import {useSettings} from '@/hooks/useSettings';
import {SUPPORTED_LANGUAGES, type AppLanguage} from '@/i18n/language';
import {useTolgeeInContext} from '@/i18n/useTolgeeInContext';
import {detectPlatformEnvironment} from '@/platform/environment';
import {SettingSection, SettingRow} from './SettingControls';
import {Select} from '@/components/ui/Select';

/** All IANA timezone names supported by the runtime, or [] if unavailable. */
function supportedTimezones(): string[] {
    try {
        return Intl.supportedValuesOf('timeZone');
    } catch {
        return [];
    }
}

/** Current UTC offset of a zone as "UTC+09:00" / "UTC-05:00" / "UTC+05:30". */
function zoneOffset(zone: string, at: Date): string {
    try {
        const name = new Intl.DateTimeFormat('en-US', {
            timeZone: zone,
            timeZoneName: 'longOffset',
        })
            .formatToParts(at)
            .find((p) => p.type === 'timeZoneName')?.value;
        // "GMT" for UTC, otherwise "GMT+09:00" / "GMT-05:00".
        return !name || name === 'GMT' ? 'UTC+00:00' : name.replace('GMT', 'UTC');
    } catch {
        return 'UTC+00:00';
    }
}

export function LocalizationTab() {
    const {t, i18n} = useLingui();
    const {settings, updateSetting} = useSettings();
    const autoLabel = t`Auto (System)`;
    const locale = i18n.locale;
    const translationScope = useRef<HTMLDivElement>(null);
    const translationUrl =
        detectPlatformEnvironment() === 'browser' ? new URL(window.location.href) : undefined;
    const inContext = translationUrl?.searchParams.get('translate') === '1';
    const {wrap, connected} = useTolgeeInContext(inContext, locale, translationScope);
    if (translationUrl) {
        if (inContext) translationUrl.searchParams.delete('translate');
        else translationUrl.searchParams.set('translate', '1');
    }

    const langOptions = useMemo(() => ['auto', ...SUPPORTED_LANGUAGES.map((l) => l.id)], []);
    // Native name first, plus the name in the current UI language so both are searchable.
    const langLabels = useMemo(() => {
        let displayNames: Intl.DisplayNames | undefined;
        try {
            displayNames = new Intl.DisplayNames([locale], {type: 'language'});
        } catch {
            displayNames = undefined;
        }
        const labels: Record<string, string> = {auto: autoLabel};
        for (const {id, label} of SUPPORTED_LANGUAGES) {
            const localized = displayNames?.of(id);
            labels[id] =
                localized && localized.toLowerCase() !== label.toLowerCase()
                    ? `${label} (${localized})`
                    : label;
        }
        return labels;
    }, [autoLabel, locale]);

    const zones = useMemo(() => supportedTimezones(), []);
    const tzOptions = useMemo(() => ['auto', ...zones], [zones]);
    // Recompute offset labels when the calendar day changes so a long-running
    // window picks up DST transitions (the labels show the *current* offset).
    const dayBucket = new Date().toISOString().slice(0, 10);
    const tzLabels = useMemo(() => {
        const now = new Date();
        const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const labels: Record<string, string> = {
            auto: `${autoLabel} (${zoneOffset(systemZone, now)})`,
        };
        for (const zone of zones) {
            labels[zone] = `${zone} (${zoneOffset(zone, now)})`;
        }
        return labels;
        // dayBucket is intentionally a dependency: it changes once per calendar day
        // so a long-running window refreshes DST/offset labels.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [zones, autoLabel, dayBucket]);

    return (
        <div ref={translationScope}>
            <SettingSection
                title={wrap('Localization', t`Localization`)}
                action={
                    translationUrl && (
                        <a
                            href={translationUrl.href}
                            className="text-sm text-accent-primary hover:underline"
                        >
                            {inContext ? t`Exit translation mode` : t`Translate in context`}
                        </a>
                    )
                }
                description={
                    inContext
                        ? connected
                            ? t`Hold Alt or Option and click a highlighted label to suggest a translation.`
                            : t`Connect the Tolgee Tools browser extension to start suggesting translations.`
                        : undefined
                }
            >
                <SettingRow
                    label={wrap('Language', t`Language`)}
                    description={wrap(
                        "Choose your preferred language. 'Auto' will use your system language.",
                        t`Choose your preferred language. 'Auto' will use your system language.`,
                    )}
                    vertical
                >
                    <Select
                        value={settings.language ?? 'auto'}
                        options={langOptions}
                        labels={langLabels}
                        onChange={(v) => updateSetting('language', v as AppLanguage)}
                        searchable
                        searchPlaceholder={t`Search languages...`}
                    />
                </SettingRow>
                <SettingRow
                    label={wrap('Timezone', t`Timezone`)}
                    description={wrap(
                        "Timezone used to display timestamps and exports. 'Auto' follows your system timezone.",
                        t`Timezone used to display timestamps and exports. 'Auto' follows your system timezone.`,
                    )}
                    vertical
                >
                    <Select
                        value={settings.displayTimezone ?? 'auto'}
                        options={tzOptions}
                        labels={tzLabels}
                        onChange={(v) => updateSetting('displayTimezone', v)}
                        searchable
                        searchPlaceholder={t`Search timezones...`}
                    />
                </SettingRow>
            </SettingSection>
            <TranslationUpdateSettings />
        </div>
    );
}
