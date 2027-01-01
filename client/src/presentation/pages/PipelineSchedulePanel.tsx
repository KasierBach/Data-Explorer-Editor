import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import {
    pipelineService,
    type PipelineBackfillPlan,
    type PipelineBackfillRequest,
    type PipelineDefinition,
    type PipelineScheduleDraft,
} from '@/core/services/PipelineService';
import { Button } from '@/presentation/components/ui/button';
import { PipelineSelect, PipelineTextField } from './PipelineStepSettings';

type Translate = (vi: string, en: string) => string;

const outcomeLabels: Record<string, [string, string]> = {
    ENQUEUED: ['Đã đưa vào hàng chờ', 'Queued'],
    SKIPPED_OVERLAP: ['Bỏ qua vì pipeline đang chạy', 'Skipped because the pipeline was busy'],
    SKIPPED_MISSED: ['Đã bỏ lỡ, có thể xem khoảng cần backfill', 'Missed, available for backfill review'],
    WAITING_CAPACITY: ['Đang chờ hàng đợi còn chỗ', 'Waiting for queue capacity'],
    PAUSED_UNAVAILABLE: ['Đã tạm dừng vì phiên bản không còn khả dụng', 'Paused because the version became unavailable'],
};
const actions: Record<PipelineBackfillPlan['intervals'][number]['action'], [string, string]> = {
    create: ['Lượt còn thiếu', 'Missing run'],
    replay: ['Chạy lại lượt lỗi', 'Retry failed interval'],
    skip: ['Bỏ qua', 'Skip'],
};

function utcLabel(value: string) {
    return value.slice(0, 16).replace('T', ' ') + ' UTC';
}

function ScheduleField({ label, children }: { label: string; children: ReactNode }) {
    return <label className="grid min-w-0 gap-1.5 text-sm">{label}{children}</label>;
}

const field = 'min-h-11 w-full min-w-0 rounded-md border bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring';

export function PipelineSchedulePanel({
    viewer, pipeline, hasDraft, onRuns, tr,
}: {
    viewer: string;
    pipeline: PipelineDefinition;
    hasDraft: boolean;
    onRuns: () => void;
    tr: Translate;
}) {
    const scope = ['pipelines', viewer, pipeline.id];
    const queryClient = useQueryClient();
    const schedule = useQuery({
        queryKey: [...scope, 'schedule'],
        queryFn: () => pipelineService.schedule(pipeline.id),
        retry: false,
    });
    const versions = useQuery({
        queryKey: [...scope, 'versions'],
        queryFn: () => pipelineService.versions(pipeline.id),
        retry: false,
    });
    const [draft, setDraft] = useState<PipelineScheduleDraft | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [from, setFrom] = useState('');
    const [until, setUntil] = useState('');
    const [includeFailed, setIncludeFailed] = useState(false);
    const [preview, setPreview] = useState<{ request: PipelineBackfillRequest; plan: PipelineBackfillPlan } | null>(null);
    const stored = schedule.data?.schedule;
    const settings = draft ?? stored ?? {
        generation: 0,
        revision: versions.data?.[0]?.revision ?? 0,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        localTime: '09:00',
        enabled: false,
    };
    const sealed = versions.data?.some(({ revision }) => revision === pipeline.revision);
    const outcome = stored?.lastOutcome ? outcomeLabels[stored.lastOutcome] : undefined;
    const canSave = Boolean(settings.revision && settings.timezone.trim() && settings.localTime);
    const canBackfill = Boolean(stored && from && until && from < until);
    const offered = preview?.plan.intervals.filter(({ action }) => action !== 'skip').length ?? 0;

    function update(values: Partial<PipelineScheduleDraft>) {
        setDraft({ ...settings, ...values });
        setPreview(null);
    }

    async function action(work: () => Promise<void>, message: string) {
        setBusy(true);
        setError('');
        try {
            await work();
        } catch {
            setError(message);
        } finally {
            setBusy(false);
        }
    }

    function save(values: PipelineScheduleDraft) {
        return action(async () => {
            const next = await pipelineService.saveSchedule(pipeline.id, {
                generation: values.generation, revision: values.revision,
                timezone: values.timezone.trim(), localTime: values.localTime, enabled: values.enabled,
            });
            queryClient.setQueryData([...scope, 'schedule'], { schedule: next });
            setDraft(null);
            setPreview(null);
        }, tr('Không lưu được lịch. Kiểm tra phiên bản, múi giờ và tải lại nếu lịch vừa thay đổi.', 'Could not save. Check the version and time zone, then reload if the schedule changed.'));
    }

    function requestPreview(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!stored || !canBackfill) return;
        const request = {
            generation: stored.generation,
            from: new Date(from + 'Z').toISOString(),
            until: new Date(until + 'Z').toISOString(),
            includeFailed,
        };
        void action(async () => {
            setPreview(null);
            const plan = await pipelineService.backfillPreview(pipeline.id, request);
            setPreview({ request, plan });
        }, tr('Chọn một khoảng đã qua có tối đa 4 lượt. Pipeline cần nguồn PostgreSQL đã bật đồng bộ tăng dần.', 'Choose a past range with at most four slots. The pipeline needs an incremental PostgreSQL source.'));
    }

    return (
        <div className="grid max-w-3xl min-w-0 gap-5 p-4 sm:p-6">
            {(schedule.isError || versions.isError) && (
                <p role="alert" className="text-sm">{tr('Không tải được cấu hình lịch chạy.', 'Could not load the pipeline schedule.')}</p>
            )}
            {(schedule.isPending || versions.isPending) && (
                <p role="status" className="text-sm">{tr('Đang tải lịch chạy…', 'Loading schedule…')}</p>
            )}
            {error && <p role="alert" className="break-words rounded-md border p-3 text-sm">{error}</p>}
            {versions.isSuccess && schedule.isSuccess && (
                <>
                    <section aria-labelledby="pipeline-schedule-heading" className="grid min-w-0 gap-3">
                        <h2 id="pipeline-schedule-heading" className="text-base font-semibold">{tr('Chạy hằng ngày', 'Daily schedule')}</h2>
                        {stored && (
                            <p role="status" className="break-words text-sm text-muted-foreground">
                                {stored.enabled ? tr('Đang bật', 'Enabled') : tr('Đang tạm dừng', 'Paused')}
                                {stored.nextAt && <> · {tr('Lượt kế tiếp', 'Next run')} <time dateTime={stored.nextAt}>{utcLabel(stored.nextAt)}</time></>}
                                {outcome && <> · {tr(...outcome)}</>}
                            </p>
                        )}
                        {!sealed && (
                            <div className="flex flex-wrap items-center gap-2 text-sm">
                                <Button
                                    type="button"
                                    variant="outline"
                                    className="min-h-11"
                                    disabled={busy || hasDraft}
                                    onClick={() => void action(async () => {
                                        await pipelineService.seal(pipeline.id, pipeline.revision);
                                        await versions.refetch();
                                    }, tr('Không lưu được phiên bản cho lịch chạy.', 'Could not seal a version for scheduling.'))}
                                >
                                    {tr('Chốt phiên bản hiện tại', 'Seal current version')}
                                </Button>
                                {hasDraft && <span>{tr('Lưu bản nháp trước khi chốt phiên bản.', 'Save the draft before sealing its version.')}</span>}
                            </div>
                        )}
                        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void save(settings); }}>
                            <fieldset className="grid min-w-0 gap-3 sm:grid-cols-3" disabled={busy}>
                                <PipelineSelect
                                    label={tr('Phiên bản chạy', 'Scheduled version')}
                                    value={settings.revision ? String(settings.revision) : ''}
                                    options={versions.data.map(({ revision }) => ({
                                        value: String(revision), label: tr('Phiên bản ', 'Version ') + revision,
                                    }))}
                                    onChange={(value) => update({ revision: Number(value) })}
                                />
                                <PipelineTextField
                                    label={tr('Múi giờ IANA', 'IANA time zone')}
                                    value={settings.timezone}
                                    onChange={(timezone) => update({ timezone })}
                                />
                                <ScheduleField label={tr('Giờ địa phương', 'Local time')}>
                                    <input required type="time" className={field} value={settings.localTime} onChange={(event) => update({ localTime: event.target.value })} />
                                </ScheduleField>
                            </fieldset>
                            <div className="flex flex-wrap gap-2">
                                <Button type="submit" className="min-h-11" disabled={busy || !canSave}>{tr('Lưu lịch', 'Save schedule')}</Button>
                                {stored && (
                                    <Button
                                        type="button"
                                        variant="outline"
                                        className="min-h-11"
                                        disabled={busy || Boolean(draft)}
                                        onClick={() => void save({ ...stored, enabled: !stored.enabled })}
                                    >
                                        {stored.enabled ? tr('Tạm dừng lịch', 'Pause schedule') : tr('Bật lịch', 'Resume schedule')}
                                    </Button>
                                )}
                            </div>
                        </form>
                    </section>
                    {stored && (
                        <section aria-labelledby="pipeline-backfill-heading" className="grid min-w-0 gap-3 border-t pt-4">
                            <h2 id="pipeline-backfill-heading" className="text-base font-semibold">Backfill</h2>
                            <p className="text-sm text-muted-foreground">
                                {tr('Lấy các lượt có giờ kết thúc nằm trong khoảng chọn. Kết quả dùng để xem trước và đối soát.', 'Select slots whose end time falls in the requested range. Preview the results for reconciliation.')}
                            </p>
                            <form className="grid min-w-0 gap-3" onSubmit={requestPreview}>
                                <fieldset className="grid min-w-0 gap-3 sm:grid-cols-2" disabled={busy}>
                                    <ScheduleField label={tr('Từ (UTC)', 'From (UTC)')}>
                                        <input type="datetime-local" required className={field} value={from} onChange={(event) => { setFrom(event.target.value); setPreview(null); }} />
                                    </ScheduleField>
                                    <ScheduleField label={tr('Đến (UTC)', 'Until (UTC)')}>
                                        <input type="datetime-local" required className={field} value={until} onChange={(event) => { setUntil(event.target.value); setPreview(null); }} />
                                    </ScheduleField>
                                    <label className="flex min-h-11 items-center gap-2 text-sm sm:col-span-2">
                                        <input type="checkbox" checked={includeFailed} onChange={(event) => { setIncludeFailed(event.target.checked); setPreview(null); }} />
                                        {tr('Gồm lượt lỗi hoặc đã hủy', 'Include failed or cancelled slots')}
                                    </label>
                                </fieldset>
                                <Button type="submit" variant="outline" className="min-h-11 justify-self-start" disabled={busy || !canBackfill}>
                                    {tr('Xem các lượt dự kiến', 'Preview backfill')}
                                </Button>
                            </form>
                            {preview && (
                                <>
                                    <ol className="grid gap-2 text-sm" aria-label={tr('Khoảng backfill dự kiến', 'Planned backfill intervals')}>
                                        {preview.plan.intervals.map(({ start, end, action: planned }) => (
                                            <li key={end} className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-2">
                                                <span className="tabular-nums">{utcLabel(start)} – {utcLabel(end)}</span>
                                                <span>{tr(...actions[planned])}</span>
                                            </li>
                                        ))}
                                    </ol>
                                    {!preview.plan.intervals.length && (
                                        <p role="status" className="text-sm">{tr('Khoảng chọn không có lượt theo lịch.', 'There are no schedule slots in this range.')}</p>
                                    )}
                                    <Button
                                        type="button"
                                        className="min-h-11 justify-self-start"
                                        disabled={busy || !offered || preview.request.generation !== stored.generation}
                                        onClick={() => void action(async () => {
                                            await pipelineService.backfill(pipeline.id, preview.request);
                                            setPreview(null);
                                            onRuns();
                                        }, tr('Không tạo được lượt backfill. Kiểm tra hàng chờ hoặc tải lại lịch.', 'Could not queue the backfill. Check capacity or reload the schedule.'))}
                                    >
                                        {tr('Xếp hàng backfill', 'Queue backfill')} ({offered})
                                    </Button>
                                </>
                            )}
                        </section>
                    )}
                </>
            )}
        </div>
    );
}
