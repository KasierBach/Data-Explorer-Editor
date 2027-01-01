import { useQuery } from '@tanstack/react-query';
import { Button } from '@/presentation/components/ui/button';
import {
    pipelineService,
    type PipelineIncremental,
    type PipelineSourceSchema,
} from '@/core/services/PipelineService';
import { PipelineSelect } from './PipelineStepSettings';

type Translate = (vi: string, en: string) => string;

function SchemaStatus({ value, tr }: { value: PipelineSourceSchema; tr: Translate }) {
    if ('reason' in value) {
        return <p role="alert" className="break-words text-sm">{value.reason}</p>;
    }
    if (value.compatible) {
        return (
            <p role="status" className="text-sm text-muted-foreground">
                {tr('Schema khớp với nguồn đã lưu.', 'Schema matches the registered source.')}
            </p>
        );
    }
    return (
        <div role="alert" className="min-w-0 text-sm">
            <p className="font-medium">{tr('Schema nguồn đã đổi.', 'The source schema changed.')}</p>
            <ul className="mt-1 list-disc space-y-1 break-words pl-4">
                {value.removed.map(({ name }) => <li key={'removed-' + name}>{tr('Thiếu cột', 'Missing column')} {name}</li>)}
                {value.added.map(({ name }) => <li key={'added-' + name}>{tr('Cột mới', 'Added column')} {name}</li>)}
                {value.changed.map(({ name, expected, actual }) => (
                    <li key={'changed-' + name}>{name} {expected} → {actual}</li>
                ))}
                {value.nullabilityChanged.map((name) => (
                    <li key={'null-' + name}>{tr('Quy tắc NULL thay đổi ở', 'Nullability changed for')} {name}</li>
                ))}
                {value.primaryKeyChanged && <li>{tr('Khóa chính đã thay đổi.', 'The primary key changed.')}</li>}
                {value.tableReplaced && <li>{tr('Bảng đã được thay thế.', 'The table was replaced.')}</li>}
                {value.reordered && <li>{tr('Thứ tự cột đã thay đổi.', 'The column order changed.')}</li>}
            </ul>
        </div>
    );
}

export function PipelineSourceSync({
    viewer,
    pipelineId,
    revision,
    datasetId,
    stepId,
    config,
    saved,
    onChange,
    onRebuild,
    tr,
}: {
    viewer: string;
    pipelineId: string;
    revision: number;
    datasetId: string;
    stepId: string;
    config?: PipelineIncremental;
    saved: boolean;
    onChange: (config?: PipelineIncremental) => void;
    onRebuild: () => void;
    tr: Translate;
}) {
    const schema = useQuery({
        queryKey: ['pipelines', viewer, 'source-schema', datasetId],
        queryFn: () => pipelineService.sourceSchema(datasetId),
        enabled: false,
        retry: false,
    });
    const checkpoint = useQuery({
        queryKey: ['pipelines', viewer, 'checkpoint', pipelineId, revision],
        queryFn: () => pipelineService.checkpoint(pipelineId, revision),
        enabled: saved,
        retry: false,
    });
    const active = config?.sourceStepId === stepId ? config : undefined;
    const known = schema.data && !('reason' in schema.data) ? schema.data : undefined;
    const watermarks = known?.compatible && !schema.isError ? known.watermarks : [];
    const options = [...new Set([...(active ? [active.watermarkColumn] : []), ...watermarks])];
    const lookback = [
        { value: '0', label: tr('Cùng mốc thời gian', 'Same timestamp') },
        { value: '60', label: tr('1 phút', '1 minute') },
        { value: '3600', label: tr('1 giờ', '1 hour') },
        { value: '86400', label: tr('1 ngày', '1 day') },
        { value: '604800', label: tr('7 ngày', '7 days') },
    ];
    if (active && !lookback.some(({ value }) => value === String(active.lookbackSeconds))) {
        lookback.push({ value: String(active.lookbackSeconds), label: tr(
            active.lookbackSeconds + ' giây', active.lookbackSeconds + ' seconds',
        ) });
    }
    const latest = checkpoint.data?.checkpoint;

    return (
        <div className="grid min-w-0 gap-3 border-t pt-3">
            <Button
                type="button"
                variant="outline"
                className="min-h-11 justify-start"
                onClick={() => void schema.refetch()}
                disabled={schema.isFetching}
            >
                {schema.isFetching ? tr('Đang kiểm tra schema…', 'Checking schema…') : tr('Kiểm tra schema', 'Check source schema')}
            </Button>
            {schema.isError ? (
                <p role="alert" className="text-sm">{tr('Không kiểm tra được schema nguồn.', 'Source schema could not be checked.')}</p>
            ) : schema.data && <SchemaStatus value={schema.data} tr={tr} />}
            <PipelineSelect
                label={tr('Chế độ đồng bộ', 'Sync mode')}
                value={active ? 'incremental' : 'full'}
                options={[
                    { value: 'full', label: tr('Đọc toàn bộ', 'Full batch') },
                    ...(active || watermarks.length ? [{ value: 'incremental' as const, label: tr('Đọc tăng dần', 'Incremental') }] : []),
                ]}
                onChange={(mode) => {
                    if (mode === 'full') onChange(undefined);
                    else if (watermarks[0]) onChange({ sourceStepId: stepId, watermarkColumn: watermarks[0], lookbackSeconds: 86400 });
                }}
            />
            {!active && !watermarks.length && (
                <p className="text-sm text-muted-foreground">
                    {known?.compatible
                        ? tr('Nguồn cần cột TIMESTAMPTZ không NULL và khóa chính dạng số nguyên hoặc UUID.', 'Incremental sync needs a non-null TIMESTAMPTZ and an integer or UUID primary key.')
                        : tr('Kiểm tra schema để chọn cột mốc đồng bộ tăng dần.', 'Check the schema to find an incremental watermark.')}
                </p>
            )}
            {active && (
                <>
                    <PipelineSelect
                        label={tr('Cột mốc thời gian', 'Watermark column')}
                        value={active.watermarkColumn}
                        options={options.map((name) => ({ value: name, label: name }))}
                        onChange={(watermarkColumn) => onChange({ ...active, watermarkColumn })}
                    />
                    <PipelineSelect
                        label={tr('Đọc lại dữ liệu đến muộn', 'Late-arrival lookback')}
                        value={String(active.lookbackSeconds)}
                        options={lookback}
                        onChange={(value) => onChange({ ...active, lookbackSeconds: Number(value) })}
                    />
                    <p className="text-sm text-muted-foreground">
                        {tr('Phiên bản mới đọc toàn bộ lần đầu. Mốc chỉ cập nhật khi công bố thành công.', 'A new version reads a full snapshot first. Its checkpoint advances after publication.')}
                    </p>
                    {saved && checkpoint.isError && (
                        <p role="alert" className="text-sm">{tr('Không đọc được mốc đã công bố.', 'The published checkpoint is unavailable.')}</p>
                    )}
                    {latest && (
                        <dl className="grid gap-1 break-words text-sm">
                            <dt className="font-medium">{tr('Mốc đã công bố', 'Published checkpoint')}</dt>
                            <dd className="font-mono text-xs">{latest.cursor?.timestamp ?? tr('Nguồn trống', 'Empty source')}</dd>
                            {latest.cursor && <dd className="font-mono text-xs">{latest.cursor.primaryKey.join(' · ')}</dd>}
                        </dl>
                    )}
                    {saved && latest && (
                        <Button type="button" variant="outline" className="min-h-11 whitespace-normal text-left" onClick={onRebuild}>
                            {tr('Đọc lại toàn bộ ở phiên bản mới', 'Rebuild in a new version')}
                        </Button>
                    )}
                </>
            )}
        </div>
    );
}
