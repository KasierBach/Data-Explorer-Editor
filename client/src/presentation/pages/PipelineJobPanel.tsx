import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/presentation/components/ui/button';
import {
    pipelineService,
    type PipelineDataset,
    type PipelineDefinition,
    type PipelinePreview,
    type PipelineRun,
} from '@/core/services/PipelineService';
import { isExecuting, pipelineRunStatus, pipelineStepLabels } from './pipelineGraphEditor';

type Translate = (vi: string, en: string) => string;

function failureLabel(code: string | null, tr: Translate) {
    const messages: Record<string, [string, string]> = {
        SOURCE_INTERVAL_BEFORE_CHECKPOINT: [
            'Mốc đã công bố mới hơn khoảng chạy này.',
            'The published checkpoint already covers a later interval.',
        ],
        SOURCE_SCHEMA_CHANGED: ['Cấu trúc bảng PostgreSQL nguồn đã đổi.', 'The PostgreSQL source schema changed.'],
        SOURCE_ROW_LIMIT: ['Nguồn PostgreSQL vượt giới hạn số dòng.', 'The PostgreSQL source exceeded the row limit.'],
        SOURCE_BYTE_LIMIT: ['Nguồn PostgreSQL vượt giới hạn dữ liệu.', 'The PostgreSQL source exceeded the byte limit.'],
        SOURCE_TIMEOUT: ['Quá thời gian đọc từ PostgreSQL nguồn.', 'The PostgreSQL source read timed out.'],
        POSTGRES_TARGET_FAILED: [
            'Không ghi được kết quả vào PostgreSQL đích. Kiểm tra kết nối và quyền ghi.',
            'The PostgreSQL destination could not be written. Check its connection and write permissions.',
        ],
        QUALITY_FAILED: ['Dữ liệu không đạt quy tắc chất lượng.', 'The data failed a quality rule.'],
        SCHEMA_MISMATCH: [
            'Cột hoặc kiểu dữ liệu không khớp cấu hình.',
            'A column or data type does not match the configuration.',
        ],
        PARSE_FAILED: [
            'Có dòng không đổi được sang kiểu đã chọn.',
            'Some values could not be cast to the selected type.',
        ],
        INPUT_CHANGED: [
            'Dữ liệu nguồn đã đổi từ lần chạy trước.',
            'The input changed since the previous attempt.',
        ],
        INPUT_UNAVAILABLE: [
            'Worker không mở được nguồn đã đăng ký.',
            'The worker could not open a registered source.',
        ],
        MISSING_KEY: ['Có dòng thiếu khóa xử lý.', 'Some rows are missing a key.'],
        DUPLICATE_KEY: [
            'Khóa trùng hoặc quan hệ nối không đúng.',
            'There are duplicate keys or the join cardinality was violated.',
        ],
        ROW_LIMIT: ['Bước xử lý vượt số dòng cho phép.', 'The step exceeded the row limit.'],
        WORKER_TIMEOUT: ['Worker đã hết thời hạn xử lý.', 'The worker exceeded its deadline.'],
        ARTIFACT_UNAVAILABLE: [
            'Worker không tạo được vùng lưu kết quả.',
            'The worker could not create its output directory.',
        ],
        ARTIFACT_STORAGE_FULL: [
            'Vùng lưu tạm của worker đã hết dung lượng.',
            'The worker ran out of temporary storage.',
        ],
    };
    return code && messages[code]
        ? tr(...messages[code])
        : tr('Worker chưa hoàn tất được lượt chạy.', 'The worker could not finish this run.');
}

function SampleTable({ preview, label, tr }: { preview: PipelinePreview; label: string; tr: Translate }) {
    return (
        <>
            <p className="mb-2 text-xs text-muted-foreground">
                {tr('Xem trước', 'Preview')} · {preview.rows.length}/{preview.totalRows} {tr('dòng', 'rows')}
            </p>
            <div
                className="overflow-x-auto rounded-md border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                role="region"
                aria-label={label}
                tabIndex={0}
            >
                <table className="w-full border-collapse text-left text-sm tabular-nums">
                    <caption className="sr-only">{label}</caption>
                    <thead className="bg-muted/45">
                        <tr>
                            {preview.columns.map((column) => (
                                <th key={column.name} scope="col" className="px-3 py-2">
                                    <span className="block">{column.name}</span>
                                    <span className="block text-xs font-normal">{column.type}</span>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody className="divide-y">
                        {preview.rows.map((row, index) => (
                            <tr key={index}>
                                {row.map((cell, position) => (
                                    <td key={position} className="px-3 py-2 break-all">
                                        {cell === null ? (
                                            <span className="text-muted-foreground">NULL</span>
                                        ) : (
                                            cell
                                        )}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </>
    );
}

export function PipelineJobPanel({
    pipeline,
    datasets,
    run,
    viewer,
    writable,
    busy,
    onCancel,
    onRetry,
    onPublish,
    onDownload,
    onActivate,
    tr,
}: {
    pipeline: PipelineDefinition;
    datasets: PipelineDataset[];
    run: PipelineRun;
    viewer: string;
    writable: boolean;
    busy: boolean;
    onCancel: () => void;
    onRetry: () => void;
    onPublish: (revision: number) => void;
    onDownload: (datasetId: string, revision: number) => void;
    onActivate: (datasetId: string, revision: number, expected: number) => void;
    tr: Translate;
}) {
    const [requestedStep, setRequestedStep] = useState<string | null>(null);
    const [viewPublished, setViewPublished] = useState(false);
    const [viewRejected, setViewRejected] = useState(false);
    const [revisionOverride, setRevisionOverride] = useState<number | null>(null);
    const version = useQuery({
        queryKey: ['pipelines', viewer, pipeline.id, 'version', run.revision],
        queryFn: () => pipelineService.version(pipeline.id, run.revision),
    });
    const graph = version.data?.graph;
    const output = graph?.steps.find((step) => step.kind === 'output');
    const dataset = datasets.find((item) => item.id === output?.datasetId);
    const currentRevision = dataset?.activePublicationRevision ?? dataset?.publishedRevision ?? 0;
    const revision = revisionOverride ?? currentRevision;
    const stepId = requestedStep ?? output?.id;
    const preview = useQuery({
        queryKey: ['pipelines', viewer, pipeline.id, 'preview', run.id, stepId],
        queryFn: () => pipelineService.preview(pipeline.id, run.id, stepId ?? ''),
        enabled: Boolean(stepId && run.status === 'SUCCEEDED' && !run.candidatePrunedAt && !viewPublished && !viewRejected),
        retry: false,
    });
    const published = useQuery({
        queryKey: ['pipelines', viewer, 'publication', dataset?.id, revision],
        queryFn: () => pipelineService.publishedPreview(dataset?.id ?? '', revision),
        enabled: Boolean(viewPublished && dataset && revision > 0),
        retry: false,
    });
    const rejected = useQuery({
        queryKey: ['pipelines', viewer, pipeline.id, 'rejected-preview', run.id, stepId],
        queryFn: () => pipelineService.rejectedPreview(pipeline.id, run.id, stepId ?? ''),
        enabled: Boolean(writable && stepId && viewRejected && !viewPublished && !run.candidatePrunedAt),
        retry: false,
    });
    const previewQuery = viewPublished ? published : viewRejected ? rejected : preview;
    const canRetry = run.status === 'FAILED' || run.status === 'CANCELLED';
    const present = run.status === 'SUCCEEDED' && !run.candidatePrunedAt;

    return (
        <div className="min-w-0 space-y-4 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h3 className="text-base font-semibold" aria-live="polite">
                        {pipelineRunStatus(run.status, tr)}
                    </h3>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                        {tr('Phiên bản', 'Version')} {run.revision} · {tr('Lần thử', 'Attempt')} {run.attempt}
                        {' · '}
                        {new Intl.DateTimeFormat(tr('vi-VN', 'en-US'), {
                            dateStyle: 'short',
                            timeStyle: 'short',
                        }).format(new Date(run.createdAt))}
                    </p>
                </div>
                {writable && (
                    <div className="flex flex-wrap items-center gap-2">
                        {isExecuting(run) && (
                            <Button
                                variant="outline"
                                size="sm"
                                onClick={onCancel}
                                disabled={busy || run.status === 'CANCEL_REQUESTED'}
                            >
                                {tr('Hủy lượt chạy', 'Cancel run')}
                            </Button>
                        )}
                        {canRetry && (
                            <Button variant="outline" size="sm" disabled={busy} onClick={onRetry}>
                                {tr('Chạy lại', 'Retry')}
                            </Button>
                        )}
                        {present && run.trigger !== 'BACKFILL' && !run.publishedAt && dataset && (
                            <Button size="sm" disabled={busy} onClick={() => onPublish(dataset.publishedRevision)}>
                                {tr('Công bố kết quả', 'Publish output')}
                            </Button>
                        )}
                    </div>
                )}
            </div>
            {run.intervalStart && run.intervalEnd && (
                <dl className="grid gap-1 break-words text-sm">
                    <dt className="font-medium">{tr('Khoảng dữ liệu', 'Data interval')} · {run.trigger === 'BACKFILL' ? 'Backfill' : tr('Theo lịch', 'Scheduled')}</dt>
                    <dd className="tabular-nums">{run.intervalStart.slice(0, 16).replace('T', ' ')} – {run.intervalEnd.slice(0, 16).replace('T', ' ')} UTC</dd>
                    {run.trigger === 'BACKFILL' && <dd>{tr('Kết quả dùng để xem trước và đối soát.', 'Preview the interval to reconcile its results.')}</dd>}
                </dl>
            )}
            {run.status === 'QUEUED' && (
                <p className="text-sm text-muted-foreground">
                    {tr('Lượt chạy đang chờ một chỗ xử lý.', 'The run is waiting for an available worker slot.')}
                </p>
            )}
            {run.status === 'FAILED' && (
                <p role="status" className="rounded-md border border-destructive/40 p-3 text-sm">
                    {failureLabel(run.errorCode, tr)}{' '}
                    {run.failedStepId && (
                        <span className="font-medium">
                            {tr('Bước', 'Step')} {run.failedStepId}
                        </span>
                    )}
                </p>
            )}
            {version.isError && (
                <p role="alert" className="text-sm">
                    {tr('Không tải được cấu hình lượt chạy.', 'The saved run configuration could not be loaded.')}
                </p>
            )}
            {graph && (
                <div
                    role="region"
                    aria-label={tr('Các bước đã chạy', 'Execution steps')}
                    tabIndex={0}
                    className="overflow-x-auto rounded-md border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                    <table className="w-full border-collapse text-left text-sm tabular-nums">
                        <caption className="sr-only">
                            {tr('Các bước của phiên bản đã chạy', 'Steps in the executed version')}
                        </caption>
                        <thead className="bg-muted/45">
                            <tr>
                                {[
                                    tr('Bước', 'Step'),
                                    tr('Dòng vào', 'Rows in'),
                                    tr('Dòng ra', 'Rows out'),
                                    tr('Thời gian', 'Time'),
                                ].map((header) => (
                                    <th key={header} scope="col" className="px-3 py-2">
                                        {header}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody className="divide-y">
                            {graph.steps.map((step) => {
                                const metrics = run.manifest?.steps?.find((item) => item.id === step.id);
                                return (
                                    <tr
                                        key={step.id}
                                        className={step.id === run.failedStepId ? 'bg-destructive/10' : undefined}
                                    >
                                        <th scope="row" className="px-3 py-2 font-medium">
                                            {present && metrics ? (
                                                <button
                                                    type="button"
                                                    className="underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
                                                    aria-pressed={stepId === step.id && !viewPublished && !viewRejected}
                                                    onClick={() => {
                                                        setRequestedStep(step.id);
                                                        setViewPublished(false);
                                                        setViewRejected(false);
                                                    }}
                                                >
                                                    {tr(...pipelineStepLabels[step.kind])}
                                                </button>
                                            ) : (
                                                tr(...pipelineStepLabels[step.kind])
                                            )}
                                            {metrics?.rejectedRows !== undefined && (
                                                <span className="block text-xs">{tr('Loại', 'Rejected')} {metrics.rejectedRows}</span>
                                            )}
                                            {present && writable && Boolean(metrics?.rejectedRows) && (
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="sm"
                                                    aria-pressed={stepId === step.id && viewRejected && !viewPublished}
                                                    onClick={() => {
                                                        setRequestedStep(step.id);
                                                        setViewPublished(false);
                                                        setViewRejected(true);
                                                    }}
                                                >
                                                    {tr('Xem dòng bị loại', 'View rejected rows')}
                                                </Button>
                                            )}
                                            {metrics?.matchedRows !== undefined && (
                                                <span className="block text-xs">
                                                    {tr('Khớp', 'Matched')} {metrics.matchedRows} ·{' '}
                                                    {tr('Không khớp', 'Unmatched')} {metrics.unmatchedRows}
                                                </span>
                                            )}
                                        </th>
                                        <td className="px-3 py-2">{metrics?.inputRows ?? '—'}</td>
                                        <td className="px-3 py-2">{metrics?.outputRows ?? '—'}</td>
                                        <td className="px-3 py-2">
                                            {metrics
                                                ? metrics.elapsedMs === 0
                                                    ? '< 1 ms'
                                                    : metrics.elapsedMs + ' ms'
                                                : '—'}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
            {dataset && dataset.publishedRevision > 0 && (
                <div className="flex flex-wrap items-end gap-2 border-t pt-4">
                    <label className="grid gap-1 text-sm">
                        {tr('Phiên bản công bố', 'Published version')}
                        <input
                            type="number"
                            min={1}
                            max={dataset.publishedRevision}
                            className="h-9 w-28 rounded-md border bg-background px-2"
                            value={revision}
                            onChange={(event) => setRevisionOverride(event.target.valueAsNumber || null)}
                        />
                    </label>
                    <Button
                        size="sm"
                        variant="outline"
                        disabled={revision < 1 || revision > dataset.publishedRevision}
                        onClick={() => {
                            setViewRejected(false);
                            setViewPublished(true);
                        }}
                    >
                        {tr('Xem bản công bố', 'View published output')}
                    </Button>
                    {dataset.kind === 'POSTGRES_OUTPUT' && revision > 0 && revision <= dataset.publishedRevision && (
                        <Button size="sm" variant="outline" asChild>
                            <Link to={'/pipelines?' + new URLSearchParams({
                                view: 'dashboard', dataset: dataset.id, revision: String(revision), pipeline: pipeline.id,
                            }).toString()}>
                                {tr('Mở Dashboard', 'Open dashboard')}
                            </Link>
                        </Button>
                    )}
                    {writable && viewPublished && published.isSuccess && revision !== currentRevision && revision >= 1 && revision <= dataset.publishedRevision && (
                        <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => onActivate(dataset.id, revision, currentRevision)}
                        >
                            {tr('Dùng bản này làm bản công bố mặc định', 'Make this the active publication')}
                        </Button>
                    )}
                    <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || revision < 1 || revision > dataset.publishedRevision}
                        onClick={() => onDownload(dataset.id, revision)}
                    >
                        {tr('Tải Parquet', 'Download Parquet')}
                    </Button>
                </div>
            )}
            {previewQuery.isFetching && (
                <p role="status" className="text-sm">
                    {tr('Đang tải xem trước…', 'Loading preview…')}
                </p>
            )}
            {previewQuery.isError && (
                <p role="alert" className="text-sm">
                    {tr('Không mở được dữ liệu xem trước.', 'The preview is unavailable.')}
                </p>
            )}
            {previewQuery.data && (
                <SampleTable
                    preview={previewQuery.data}
                    label={
                        viewPublished
                            ? tr('Xem trước bản công bố', 'Published output preview')
                            : viewRejected
                                ? tr('Dữ liệu bị loại', 'Rejected row preview')
                                : tr('Xem trước dữ liệu bước', 'Step data preview')
                    }
                    tr={tr}
                />
            )}
        </div>
    );
}
