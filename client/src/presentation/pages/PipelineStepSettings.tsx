import { useId, type ReactNode } from 'react';
import type { PipelineDataset, PipelineStep } from '@/core/services/PipelineService';
import { Button } from '@/presentation/components/ui/button';

const fieldClass =
    'min-h-10 w-full min-w-0 rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring';
type Translate = (vi: string, en: string) => string;

export function PipelineField({ label, children }: { label: string; children: ReactNode }) {
    return (
        <label className="grid gap-1.5 text-sm">
            <span className="font-medium">{label}</span>
            {children}
        </label>
    );
}

export function PipelineTextField({
    label,
    value,
    onChange,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
}) {
    return (
        <PipelineField label={label}>
            <input className={fieldClass} value={value} onChange={(event) => onChange(event.target.value)} />
        </PipelineField>
    );
}

export function PipelineSelect<T extends string>({
    label,
    value,
    options,
    onChange,
}: {
    label: string;
    value: T;
    options: { value: T; label: string }[];
    onChange: (value: T) => void;
}) {
    const selectId = useId();
    return (
        <div className="grid gap-1.5 text-sm">
            <label htmlFor={selectId} className="font-medium">{label}</label>
            <select
                id={selectId}
                className={fieldClass}
                value={value}
                onChange={(event) => {
                    const selected = options.find((option) => option.value === event.target.value);
                    if (selected) onChange(selected.value);
                }}
            >
                {options.map((option) => (
                    <option key={option.value} value={option.value}>
                        {option.label}
                    </option>
                ))}
            </select>
        </div>
    );
}

function Projections({
    columns,
    onChange,
    tr,
}: {
    columns: { column: string; as: string }[];
    onChange: (columns: { column: string; as: string }[]) => void;
    tr: Translate;
}) {
    return (
        <div className="grid gap-3">
            {columns.map((item, index) => (
                <div key={index} className="grid gap-2 border-b pb-3">
                    <PipelineTextField
                        label={tr('Cột nguồn', 'Source column') + ' ' + (index + 1)}
                        value={item.column}
                        onChange={(column) =>
                            onChange(
                                columns.map((current, position) =>
                                    position === index ? { ...current, column } : current,
                                ),
                            )
                        }
                    />
                    <PipelineTextField
                        label={tr('Tên đầu ra', 'Output name') + ' ' + (index + 1)}
                        value={item.as}
                        onChange={(as) =>
                            onChange(
                                columns.map((current, position) =>
                                    position === index ? { ...current, as } : current,
                                ),
                            )
                        }
                    />
                    {columns.length > 1 && (
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => onChange(columns.filter((_, position) => position !== index))}
                        >
                            {tr('Bỏ cột', 'Remove column')} {index + 1}
                        </Button>
                    )}
                </div>
            ))}
            {columns.length < 24 && (
                <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onChange([...columns, { column: '', as: '' }])}
                >
                    {tr('Thêm cột', 'Add column')}
                </Button>
            )}
        </div>
    );
}

export function PipelineStepSettings({
    step,
    steps,
    datasets,
    onChange,
    tr,
}: {
    step: PipelineStep;
    steps: PipelineStep[];
    datasets: PipelineDataset[];
    onChange: (step: PipelineStep) => void;
    tr: Translate;
}) {
    switch (step.kind) {
        case 'source':
        case 'output':
            return (
                <PipelineSelect
                    label={tr('Tập dữ liệu', 'Dataset')}
                    value={step.datasetId}
                    options={datasets
                        .filter((dataset) =>
                            (dataset.kind === 'PARQUET_OUTPUT' || dataset.kind === 'POSTGRES_OUTPUT') === (step.kind === 'output'),
                        )
                        .map((dataset) => ({ value: dataset.id, label: dataset.name }))}
                    onChange={(datasetId) => onChange({ ...step, datasetId })}
                />
            );
        case 'filter':
            return (
                <label className="flex items-center gap-2 text-sm">
                    <input
                        type="checkbox"
                        className="size-4"
                        checked={!step.equals}
                        onChange={(event) => onChange({ ...step, equals: !event.target.checked })}
                    />
                    {tr('Giữ đơn chưa hủy', 'Keep non-cancelled orders')}
                </label>
            );
        case 'select':
            return (
                <Projections
                    columns={step.columns}
                    onChange={(columns) => onChange({ ...step, columns })}
                    tr={tr}
                />
            );
        case 'where': {
            const type = step.value === null ? 'null' : typeof step.value;
            return (
                <>
                    <PipelineTextField
                        label={tr('Cột lọc', 'Filter column')}
                        value={step.column}
                        onChange={(column) => onChange({ ...step, column })}
                    />
                    <PipelineSelect
                        label={tr('Điều kiện', 'Predicate')}
                        value={step.op}
                        options={[
                            { value: 'eq', label: tr('Bằng', 'Equals') },
                            { value: 'ne', label: tr('Khác', 'Does not equal') },
                        ]}
                        onChange={(op) => onChange({ ...step, op })}
                    />
                    <PipelineSelect
                        label={tr('Kiểu giá trị', 'Value type')}
                        value={type}
                        options={[
                            { value: 'string', label: tr('Văn bản', 'Text') },
                            { value: 'number', label: tr('Số', 'Number') },
                            { value: 'boolean', label: 'Boolean' },
                            { value: 'null', label: 'null' },
                        ]}
                        onChange={(kind) =>
                            onChange({
                                ...step,
                                value:
                                    kind === 'null'
                                        ? null
                                        : kind === 'boolean'
                                          ? false
                                          : kind === 'number'
                                            ? 0
                                            : '',
                            })
                        }
                    />
                    {typeof step.value === 'boolean' && (
                        <label className="flex items-center gap-2 text-sm">
                            <input
                                type="checkbox"
                                checked={step.value}
                                onChange={(event) => onChange({ ...step, value: event.target.checked })}
                            />
                            {tr('Giá trị đúng', 'True value')}
                        </label>
                    )}
                    {typeof step.value === 'number' && (
                        <PipelineField label={tr('Giá trị', 'Value')}>
                            <input
                                className={fieldClass}
                                type="number"
                                value={step.value}
                                onChange={(event) => {
                                    if (Number.isFinite(event.target.valueAsNumber))
                                        onChange({ ...step, value: event.target.valueAsNumber });
                                }}
                            />
                        </PipelineField>
                    )}
                    {typeof step.value === 'string' && (
                        <PipelineTextField
                            label={tr('Giá trị', 'Value')}
                            value={step.value}
                            onChange={(value) => onChange({ ...step, value })}
                        />
                    )}
                </>
            );
        }
        case 'cast':
            return (
                <>
                    <PipelineTextField
                        label={tr('Cột nguồn', 'Source column')}
                        value={step.column}
                        onChange={(column) => onChange({ ...step, column })}
                    />
                    <PipelineTextField
                        label={tr('Tên cột mới', 'New column name')}
                        value={step.as}
                        onChange={(as) => onChange({ ...step, as })}
                    />
                    <PipelineSelect
                        label={tr('Kiểu dữ liệu', 'Data type')}
                        value={step.to}
                        options={[
                            { value: 'decimal', label: 'Decimal (18, 2)' },
                            { value: 'integer', label: tr('Số nguyên', 'Integer') },
                            { value: 'date', label: tr('Ngày', 'Date') },
                            { value: 'timestamp', label: 'Timestamp (UTC)' },
                        ]}
                        onChange={(to) => onChange({ ...step, to })}
                    />
                    <PipelineSelect
                        label={tr('Khi đổi kiểu lỗi', 'On cast error')}
                        value={step.onError}
                        options={[
                            { value: 'fail', label: tr('Dừng lượt chạy', 'Stop the run') },
                            { value: 'drop', label: tr('Loại dòng', 'Drop the row') },
                        ]}
                        onChange={(onError) => onChange({ ...step, onError })}
                    />
                </>
            );
        case 'dedup':
            return (
                <>
                    <PipelineTextField
                        label={tr('Khóa dedup', 'Deduplication key')}
                        value={step.key}
                        onChange={(key) => onChange({ ...step, key })}
                    />
                    <PipelineTextField
                        label={tr('Cột chọn bản mới nhất', 'Column for latest row')}
                        value={step.orderBy}
                        onChange={(orderBy) => onChange({ ...step, orderBy })}
                    />
                </>
            );
        case 'join':
            return (
                <>
                    <PipelineSelect
                        label={tr('Nguồn bên phải', 'Right data source')}
                        value={step.right}
                        options={steps
                            .filter((item) => item.kind === 'source')
                            .filter((item) => item.id !== step.input)
                            .map((item) => ({
                                value: item.id,
                                label: datasets.find((dataset) => dataset.id === item.datasetId)?.name ?? item.id,
                            }))}
                        onChange={(right) => onChange({ ...step, right })}
                    />
                    <PipelineTextField
                        label={tr('Khóa bên trái', 'Left key')}
                        value={step.leftKey}
                        onChange={(leftKey) => onChange({ ...step, leftKey })}
                    />
                    <PipelineTextField
                        label={tr('Khóa bên phải', 'Right key')}
                        value={step.rightKey}
                        onChange={(rightKey) => onChange({ ...step, rightKey })}
                    />
                    <PipelineSelect
                        label={tr('Kiểu nối', 'Join type')}
                        value={step.mode}
                        options={[
                            { value: 'left', label: 'Left join' },
                            { value: 'inner', label: 'Inner join' },
                        ]}
                        onChange={(mode) => onChange({ ...step, mode })}
                    />
                    <PipelineSelect
                        label={tr('Quan hệ khóa', 'Key cardinality')}
                        value={step.cardinality}
                        options={[
                            { value: 'many-to-one', label: tr('Nhiều–một', 'Many to one') },
                            { value: 'one-to-many', label: tr('Một–nhiều', 'One to many') },
                            { value: 'one-to-one', label: tr('Một–một', 'One to one') },
                        ]}
                        onChange={(cardinality) => onChange({ ...step, cardinality })}
                    />
                    <Projections
                        columns={step.columns}
                        onChange={(columns) => onChange({ ...step, columns })}
                        tr={tr}
                    />
                </>
            );
        case 'aggregate':
            return (
                <>
                    <PipelineTextField
                        label={tr('Cột nhóm, phân cách bằng dấu phẩy', 'Group columns, separated by commas')}
                        value={step.groupBy.join(',')}
                        onChange={(text) => onChange({ ...step, groupBy: text.split(',') })}
                    />
                    {step.metrics.map((metric, index) => {
                        const setMetric = (value: typeof metric) =>
                            onChange({
                                ...step,
                                metrics: step.metrics.map((item, position) => (position === index ? value : item)),
                            });
                        return (
                            <div key={index} className="grid gap-2 border-b pb-3">
                                <PipelineSelect
                                    label={tr('Phép tổng hợp', 'Aggregation')}
                                    value={metric.op}
                                    options={[
                                        { value: 'count', label: tr('Đếm dòng', 'Count rows') },
                                        { value: 'sum', label: tr('Tính tổng', 'Sum') },
                                    ]}
                                    onChange={(op) =>
                                        setMetric(
                                            op === 'sum'
                                                ? { op, as: metric.as, column: 'amount' }
                                                : { op, as: metric.as },
                                        )
                                    }
                                />
                                {metric.op === 'sum' && (
                                    <PipelineTextField
                                        label={tr('Cột tính tổng', 'Sum column')}
                                        value={metric.column}
                                        onChange={(column) => setMetric({ ...metric, column })}
                                    />
                                )}
                                <PipelineTextField
                                    label={tr('Tên chỉ số', 'Metric name')}
                                    value={metric.as}
                                    onChange={(as) => setMetric({ ...metric, as })}
                                />
                                {step.metrics.length > 1 && (
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        onClick={() =>
                                            onChange({
                                                ...step,
                                                metrics: step.metrics.filter((_, position) => position !== index),
                                            })
                                        }
                                    >
                                        {tr('Bỏ chỉ số', 'Remove metric')} {index + 1}
                                    </Button>
                                )}
                            </div>
                        );
                    })}
                    {step.metrics.length < 8 && (
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                                onChange({ ...step, metrics: [...step.metrics, { op: 'count', as: '' }] })
                            }
                        >
                            {tr('Thêm chỉ số', 'Add metric')}
                        </Button>
                    )}
                </>
            );
        case 'quality':
            return (
                <>
                    <PipelineSelect
                        label={tr('Quy tắc kiểm tra', 'Quality rule')}
                        value={step.rule}
                        options={[
                            { value: 'minRows', label: tr('Số dòng tối thiểu', 'Minimum rows') },
                            { value: 'notNull', label: tr('Không có null', 'No nulls') },
                            { value: 'unique', label: tr('Giá trị duy nhất', 'Unique values') },
                        ]}
                        onChange={(rule) => {
                            const shared = { id: step.id, input: step.input, kind: step.kind };
                            onChange(
                                rule === 'minRows'
                                    ? { ...shared, rule, minimum: 1 }
                                    : { ...shared, rule, column: 'order_id' },
                            );
                        }}
                    />
                    {step.rule === 'minRows' ? (
                        <PipelineField label={tr('Số dòng tối thiểu', 'Minimum rows')}>
                            <input
                                className={fieldClass}
                                type="number"
                                min={0}
                                max={100000}
                                value={step.minimum}
                                onChange={(event) => {
                                    if (Number.isSafeInteger(event.target.valueAsNumber))
                                        onChange({ ...step, minimum: event.target.valueAsNumber });
                                }}
                            />
                        </PipelineField>
                    ) : (
                        <PipelineTextField
                            label={tr('Cột kiểm tra', 'Column to check')}
                            value={step.column}
                            onChange={(column) => onChange({ ...step, column })}
                        />
                    )}
                </>
            );
    }
}
