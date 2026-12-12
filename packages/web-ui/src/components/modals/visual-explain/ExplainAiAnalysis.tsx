import {useState, useEffect, useCallback} from 'react';
import {useTranslation} from 'react-i18next';
import {Loader2, Sparkles} from 'lucide-react';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {useSettings} from '@/hooks/useSettings';
import {getAiExplanationLanguage} from '@/i18n/language';
import {AiMarkdown} from '@/components/ui/AiMarkdown';
import type {ExplainPlan} from '@tabularis/explain';

interface ExplainAiAnalysisProps {
    plan: ExplainPlan;
}

export function ExplainAiAnalysis({plan}: ExplainAiAnalysisProps) {
    const {t, i18n} = useTranslation();
    const {settings} = useSettings();
    const client = useTabularisClient();
    const resolvedLanguage = i18n.resolvedLanguage ?? i18n.language;
    const [analysis, setAnalysis] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const handleAnalyze = useCallback(async () => {
        if (!settings.aiProvider) {
            setError(t('editor.visualExplain.aiConfigRequired'));
            return;
        }

        setIsLoading(true);
        setError(null);
        setAnalysis('');

        const queryWithPlan = [
            'SQL Query:',
            plan.original_query,
            '',
            'EXPLAIN output:',
            plan.raw_output ?? '(no raw output available)',
        ].join('\n');

        try {
            const result = await client.call('analyze_ai_explain_plan', {
                req: {
                    provider: settings.aiProvider,
                    model: settings.aiModel || '',
                    query: queryWithPlan,
                    language: getAiExplanationLanguage(settings.language, resolvedLanguage),
                },
            });
            setAnalysis(result);
        } catch (err) {
            setError(String(err));
        } finally {
            setIsLoading(false);
        }
    }, [
        client,
        plan,
        settings.aiProvider,
        settings.aiModel,
        settings.language,
        resolvedLanguage,
        t,
    ]);

    useEffect(() => {
        if (plan.raw_output) {
            handleAnalyze();
        }
    }, [plan, handleAnalyze]);

    return (
        <div className="h-full overflow-y-auto p-6">
            {!settings.aiProvider && (
                <div className="bg-accent-warning/10 border border-accent-warning/30 text-accent-warning px-4 py-3 rounded-lg text-sm mb-4">
                    {t('editor.visualExplain.aiConfigRequired')}
                </div>
            )}

            {isLoading ? (
                <div className="flex items-center gap-2 text-muted">
                    <Loader2 size={16} className="animate-spin" />
                    <span className="text-sm">{t('editor.visualExplain.aiAnalyzing')}</span>
                </div>
            ) : error ? (
                <div className="text-error-text text-sm">{error}</div>
            ) : analysis ? (
                <div className="space-y-4">
                    <div className="flex items-center gap-2 text-accent-secondary text-sm font-medium">
                        <Sparkles size={14} />
                        {t('editor.visualExplain.aiAnalysisTitle')}
                    </div>
                    <div className="text-secondary leading-relaxed text-sm break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
                        <AiMarkdown text={analysis} />
                    </div>
                </div>
            ) : null}
        </div>
    );
}
