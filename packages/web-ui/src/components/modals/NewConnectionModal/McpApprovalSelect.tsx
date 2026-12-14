import {useId} from 'react';
import {Select} from '@/components/ui/Select';
import {useTranslation} from 'react-i18next';
import type {McpApprovalMode} from '@/types/ai';
import {MCP_APPROVAL_LABELS, parseMcpApprovalMode} from '@/utils/mcpApproval';

interface McpApprovalSelectProps {
    value: McpApprovalMode | null | undefined;
    globalMode: McpApprovalMode | undefined;
    readOnly: boolean;
    onChange: (mode: McpApprovalMode | null) => void;
}

export function McpApprovalSelect({value, globalMode, readOnly, onChange}: McpApprovalSelectProps) {
    const {t} = useTranslation();
    const id = useId();
    const hintId = useId();
    const inheritedMode = parseMcpApprovalMode(globalMode) ?? 'writes_only';

    return (
        <div className="space-y-1.5">
            <label htmlFor={id} className="block text-xs font-medium text-secondary">
                {t('newConnection.mcpApprovalMode')}
            </label>
            <Select
                id={id}
                ariaLabel={t('newConnection.mcpApprovalMode')}
                variant="form"
                value={value ?? ''}
                onChange={(next) => onChange(parseMcpApprovalMode(next))}
                ariaDescribedBy={readOnly ? hintId : undefined}
                options={['', ...Object.keys(MCP_APPROVAL_LABELS)]}
                labels={{
                    '': t('newConnection.mcpApprovalInherit', {
                        mode: t(MCP_APPROVAL_LABELS[inheritedMode]),
                    }),
                    ...Object.fromEntries(
                        Object.entries(MCP_APPROVAL_LABELS).map(([mode, label]) => [
                            mode,
                            t(label),
                        ]),
                    ),
                }}
            />
            {readOnly && (
                <p id={hintId} className="text-xs text-muted">
                    {t('newConnection.mcpApprovalReadOnly')}
                </p>
            )}
        </div>
    );
}
