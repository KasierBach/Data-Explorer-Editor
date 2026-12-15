import type { PipelinePostgresBinding } from '@/core/services/PipelineService';
import { PipelineSelect, PipelineTextField } from './PipelineStepSettings';

type ConnectionChoice = { id: string; name: string; database?: string | null };
type Translate = (vi: string, en: string) => string;

export function PipelinePostgresFields({
    value,
    onChange,
    connections,
    source,
    tr,
}: {
    value: PipelinePostgresBinding;
    onChange: (next: PipelinePostgresBinding) => void;
    connections: ConnectionChoice[];
    source: boolean;
    tr: Translate;
}) {
    return (
        <fieldset className="grid min-w-0 gap-3 rounded-lg border px-3 pb-3 pt-2 sm:grid-cols-2">
            <legend className="px-1 text-sm font-medium">
                {source ? tr('Nguồn PostgreSQL', 'PostgreSQL source') : tr('Đích PostgreSQL phân tích', 'Analytics PostgreSQL destination')}
            </legend>
            <PipelineSelect
                label={source ? tr('Kết nối nguồn', 'Source connection') : tr('Kết nối đích', 'Destination connection')}
                value={value.connectionId}
                options={[
                    { value: '', label: tr('Chọn kết nối', 'Select a connection') },
                    ...connections.map((connection) => ({ value: connection.id, label: connection.name })),
                ]}
                onChange={(connectionId) => onChange({
                    ...value,
                    connectionId,
                    database: connections.find((connection) => connection.id === connectionId)?.database ?? '',
                })}
            />
            <PipelineTextField
                label={source ? tr('Database nguồn', 'Source database') : tr('Database đích', 'Destination database')}
                value={value.database}
                onChange={(database) => onChange({ ...value, database })}
            />
            <PipelineTextField
                label={source ? tr('Schema nguồn', 'Source schema') : tr('Schema đích', 'Destination schema')}
                value={value.schema}
                onChange={(schema) => onChange({ ...value, schema })}
            />
            {source && (
                <PipelineTextField
                    label={tr('Bảng nguồn', 'Source table')}
                    value={value.table ?? ''}
                    onChange={(table) => onChange({ ...value, table })}
                />
            )}
        </fieldset>
    );
}
