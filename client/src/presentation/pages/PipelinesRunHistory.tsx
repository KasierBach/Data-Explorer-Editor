import { CheckCircle2, CircleAlert, Clock3 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { sampleOrders, stepNames, type SampleRun } from './pipelineSample';

type Props = {
    runs: SampleRun[];
    selectedRun: SampleRun | undefined;
    selectRun: (id: number) => void;
    vi: boolean;
    formatAmount: (amount: number) => string;
    formatChannel: (channel: string) => string;
};

export function PipelinesRunHistory({ runs, selectedRun, selectRun, vi, formatAmount, formatChannel }: Props) {
    const tr = (vietnamese: string, english: string) => vi ? vietnamese : english;
    if (!selectedRun) {
        return <p className="px-4 py-8 text-sm text-muted-foreground">{tr('Bấm Chạy thử để xem từng bước xử lý dữ liệu mẫu.', 'Run the sample to inspect each processing step.')}</p>;
    }

    const time = new Intl.DateTimeFormat(vi ? 'vi-VN' : 'en-US', { timeStyle: 'medium' });
    const decimal = new Intl.NumberFormat(vi ? 'vi-VN' : 'en-US', { maximumFractionDigits: 1 });
    const duration = (ms: number) => ms < 1 ? '< 1 ms' : decimal.format(ms) + ' ms';
    const result = selectedRun.result;
    const countLabel = (value: typeof result.steps[number]['input']) => {
        if (!value) return '—';
        return value.count + ' ' + (value.unit === 'rows' ? tr('dòng', 'rows') : tr('nhóm', 'groups'));
    };

    return (
        <div className="pipeline-run-layout">
            <ul className="pipeline-run-list max-h-64 min-w-0 divide-y divide-border/60 overflow-y-auto" aria-label={tr('Chọn lượt chạy', 'Select a run')}>
                {runs.map(run => {
                    const active = run.id === selectedRun.id;
                    const StatusIcon = run.result.passed ? CheckCircle2 : CircleAlert;
                    return (
                        <li key={run.id}>
                            <button
                                type="button"
                                onClick={() => selectRun(run.id)}
                                aria-pressed={active}
                                className={cn('block min-h-16 w-full px-4 py-3 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring', active ? 'bg-accent/65' : 'hover:bg-muted/50')}
                            >
                                <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-sm">
                                    <span className="flex items-center gap-2 font-medium">
                                        <StatusIcon className={cn('size-4 shrink-0', run.result.passed ? 'text-primary' : 'text-destructive')} aria-hidden="true" />
                                        <span>{run.result.passed ? tr('Hoàn tất', 'Completed') : tr('Không đạt', 'Failed')} #{run.id}</span>
                                    </span>
                                    <time dateTime={run.time.toISOString()} className={cn('text-xs tabular-nums', active ? 'text-foreground' : 'text-muted-foreground')}>{time.format(run.time)}</time>
                                </span>
                                <span className={cn('mt-1 block text-xs tabular-nums', active ? 'text-foreground' : 'text-muted-foreground')}>
                                    {sampleOrders.length} {tr('dòng nguồn', 'source rows')} · {run.result.filtered.length} {tr('dòng giữ lại', 'retained rows')} · {run.result.output.length} {tr('nhóm đầu ra', 'output groups')}
                                </span>
                            </button>
                        </li>
                    );
                })}
            </ul>

            <section aria-labelledby="pipeline-run-detail" className="min-w-0 px-4 py-4 sm:px-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <h3 id="pipeline-run-detail" className="text-sm font-semibold">{tr('Chi tiết lượt chạy', 'Run details')} #{selectedRun.id}</h3>
                    <span className="flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground"><Clock3 className="size-3.5" aria-hidden="true" />{duration(result.elapsed)}</span>
                </div>
                <p className="mb-3 text-xs text-muted-foreground">
                    {selectedRun.options.groupBy === 'date' ? tr('Nhóm theo ngày', 'Grouped by date') : tr('Nhóm theo kênh bán', 'Grouped by channel')}
                    {' · '}{selectedRun.options.excludeCancelled ? tr('Loại đơn hủy', 'Cancelled orders excluded') : tr('Giữ đơn hủy', 'Cancelled orders included')}
                    {' · '}{tr('Số dòng tối thiểu', 'Minimum rows')} {selectedRun.options.minRetained}
                </p>
                {!result.passed && <p role="status" className="mb-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm">
                    {tr('Bảng kết quả bị chặn do kiểm tra chất lượng không đạt.', 'The output was blocked because a quality check failed.')}
                    {!result.checks.retained.passed && <> {tr('Giữ lại', 'Retained')} {result.checks.retained.actual}/{result.checks.retained.expected} {tr('dòng yêu cầu.', 'required rows.')}</>}
                </p>}
                <div role="region" aria-labelledby="pipeline-run-steps-caption" tabIndex={0} className="overflow-x-auto rounded-lg border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                    <table className="w-full border-collapse text-left text-sm tabular-nums">
                        <caption id="pipeline-run-steps-caption" className="sr-only">{tr('Quy trình xử lý của lượt chạy', 'Execution steps')}</caption>
                        <thead className="bg-muted/50 text-xs text-muted-foreground">
                            <tr>
                                <th scope="col" className="px-3 py-2">{tr('Bước', 'Step')}</th>
                                <th scope="col" className="whitespace-nowrap px-3 py-2">{tr('Dữ liệu vào', 'Input')}</th>
                                <th scope="col" className="whitespace-nowrap px-3 py-2">{tr('Dữ liệu ra', 'Output')}</th>
                                <th scope="col" className="whitespace-nowrap px-3 py-2">{tr('Trạng thái', 'Status')}</th>
                                <th scope="col" className="whitespace-nowrap px-3 py-2">{tr('Thời gian', 'Time')}</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-border/65">
                            {result.steps.map(row => (
                                <tr key={row.id}>
                                    <th scope="row" className="px-3 py-2 font-medium">{stepNames[row.id][vi ? 'vi' : 'en']}</th>
                                    <td className="whitespace-nowrap px-3 py-2">{countLabel(row.input)}</td>
                                    <td className="whitespace-nowrap px-3 py-2">{countLabel(row.output)}</td>
                                    <td className={cn('whitespace-nowrap px-3 py-2', row.state === 'failed' ? 'font-semibold' : 'text-muted-foreground')}>
                                        {row.state === 'passed' ? tr('Đạt', 'Passed') : row.state === 'failed' ? tr('Không đạt', 'Failed') : tr('Bị chặn', 'Blocked')}
                                    </td>
                                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">{row.elapsed === null ? '—' : duration(row.elapsed)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                <div key={selectedRun.id} className="mt-3 space-y-2">
                    {result.rejected.length > 0 && (
                        <details className="rounded-lg border text-sm">
                            <summary className="cursor-pointer px-3 py-2 font-medium">{tr('Dòng bị loại trong lượt này', 'Rejected rows in this run')} ({result.rejected.length})</summary>
                            <ul className="divide-y border-t">
                                {result.rejected.map(order => (
                                    <li key={order.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 px-3 py-2">
                                        <span className="font-mono text-xs">{order.id}</span>
                                        <span className="text-muted-foreground">{tr('Đơn đã hủy', 'Cancelled order')}</span>
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                    {result.passed && (
                        <details className="rounded-lg border text-sm">
                            <summary className="cursor-pointer px-3 py-2 font-medium">{tr('Kết quả lượt chạy', 'Run output')} ({result.output.length})</summary>
                            <div role="region" aria-labelledby="pipeline-run-output-caption" tabIndex={0} className="overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                                <table className="w-full border-collapse text-left tabular-nums">
                                    <caption id="pipeline-run-output-caption" className="sr-only">{tr('Kết quả đã ghi của lượt chạy', 'Saved output of this run')}</caption>
                                    <thead className="border-t bg-muted/50 text-xs text-muted-foreground">
                                        <tr>
                                            <th scope="col" className="px-3 py-2">{selectedRun.options.groupBy === 'date' ? tr('Ngày', 'Date') : tr('Kênh bán', 'Channel')}</th>
                                            <th scope="col" className="px-3 py-2">{tr('Số đơn', 'Orders')}</th>
                                            <th scope="col" className="px-3 py-2">{tr('Doanh thu', 'Revenue')}</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border/65">
                                        {result.output.map(group => (
                                            <tr key={group.key}>
                                                <td className="whitespace-nowrap px-3 py-2">{selectedRun.options.groupBy === 'channel' ? formatChannel(group.key) : group.key}</td>
                                                <td className="px-3 py-2">{group.count}</td>
                                                <td className="whitespace-nowrap px-3 py-2">{formatAmount(group.total)}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </details>
                    )}
                </div>
            </section>
        </div>
    );
}
