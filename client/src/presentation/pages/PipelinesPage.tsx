import { lazy, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowRight, Database, Filter, LayoutList, Play, ShieldCheck, Sigma, Table2, Terminal, Workflow } from 'lucide-react';
import { Navbar } from '@/presentation/modules/Layout/Navbar';
import { Button } from '@/presentation/components/ui/button';
import { useAppStore } from '@/core/services/store';
import { cn } from '@/lib/utils';
import { PipelinesRunHistory } from './PipelinesRunHistory';
import { processOrders, sampleOrders, stepNames, type GroupBy, type SampleRun, type Step } from './pipelineSample';
import './PipelinesPage.css';

const SavedPipelinesWorkspace = lazy(() =>
    import('./SavedPipelinesWorkspace').then(module => ({ default: module.SavedPipelinesWorkspace })),
);
const PipelineOutputDashboard = lazy(() =>
    import('./PipelineOutputDashboard').then(module => ({ default: module.PipelineOutputDashboard })),
);

const steps = [
    { id: 'source', icon: Database },
    { id: 'filter', icon: Filter },
    { id: 'group', icon: Sigma },
    { id: 'quality', icon: ShieldCheck },
    { id: 'output', icon: Table2 },
] as const;

export function PipelinesPage() {
    const [params] = useSearchParams();
    if (params.get('view') === 'dashboard') return <PipelineOutputDashboard />;
    return params.get('view') === 'saved' ? <SavedPipelinesWorkspace /> : <SamplePipelinesPage />;
}

export function PipelinesDemoPage() {
    const [params, setParams] = useSearchParams();
    return <SamplePipelinesPage demo={{
        lang: params.get('lang') === 'en' ? 'en' : 'vi',
        onLanguageChange: (lang) => setParams({ lang }, { replace: true }),
    }} />;
}

function SamplePipelinesPage({ demo }: { demo?: { lang: 'vi' | 'en'; onLanguageChange: (lang: 'vi' | 'en') => void } }) {
    const workspaceLang = useAppStore(state => state.lang);
    const lang = demo?.lang ?? workspaceLang;
    const vi = lang === 'vi';
    const tr = (vietnamese: string, english: string) => vi ? vietnamese : english;
    const [step, setStep] = useState<Step>('output');
    const [groupBy, setGroupBy] = useState<GroupBy>('date');
    const [excludeCancelled, setExcludeCancelled] = useState(true);
    const [minRetained, setMinRetained] = useState(1);
    const [panel, setPanel] = useState<'data' | 'rejected' | 'runs'>('data');
    const [runs, setRuns] = useState<SampleRun[]>([]);
    const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
    const [inspectorOpen, setInspectorOpen] = useState(false);
    const inlineInspectorRef = useRef<HTMLDetailsElement>(null);
    const [workspaceTab, setWorkspaceTab] = useState<'flow' | 'data' | 'runs'>('flow');
    const options = { excludeCancelled, groupBy, minRetained };
    const sample = processOrders(options);
    const selectedRun = runs.find(run => run.id === selectedRunId) ?? runs[0];
    const showingRejected = panel === 'rejected';
    const previewOrders = step === 'source' ? sampleOrders : sample.filtered;
    const sourceRows = showingRejected ? sample.rejected : previewOrders;
    const summary = !showingRejected && (step === 'group' || step === 'quality' || step === 'output');
    const outputBlocked = panel === 'data' && step === 'output' && !sample.passed;
    const activeStep = steps.find(candidate => candidate.id === step) ?? steps[0];
    const formatAmount = new Intl.NumberFormat(vi ? 'vi-VN' : 'en-US', { style: 'currency', currency: 'VND' });
    const formatChannel = (channel: string) => vi ? channel : { 'Cửa hàng': 'Store', 'Sàn TMĐT': 'Marketplace' }[channel] ?? channel;
    const groupLabel = groupBy === 'date' ? tr('Ngày', 'Date') : tr('Kênh bán', 'Channel');
    const sampleDataLabel = tr('Dữ liệu mẫu', 'Sample data');
    const sampleDatasetName = tr('Đơn hàng mẫu', 'Sample orders');
    const previewLabel = tr('Xem trước', 'Preview');
    const previewSize = summary ? sample.groups.length + ' ' + tr('nhóm', 'groups') : sourceRows.length + ' ' + tr('dòng', 'rows');
    const maxTotal = Math.max(1, ...sample.groups.map(group => group.total));
    const stepTitle = (id: Step) => stepNames[id][vi ? 'vi' : 'en'];
    const activeStepTitle = stepTitle(step);
    const stepSummary: Record<Step, string> = {
        source: sampleDatasetName,
        filter: sampleOrders.length + ' → ' + sample.filtered.length + ' ' + tr('dòng', 'rows'),
        group: sample.groups.length + ' ' + tr('nhóm', 'groups'),
        quality: sample.passed ? tr('Đạt kiểm tra mẫu', 'Sample passes checks') : tr('Không đạt kiểm tra', 'Sample fails checks'),
        output: sample.passed ? sample.output.length + ' ' + tr('nhóm đầu ra', 'output groups') : tr('Bị chặn', 'Blocked'),
    };
    const actionClass = 'h-11 shrink-0 gap-2 bg-blue-600 px-3 text-white hover:bg-blue-700 sm:h-9';

    function openWorkspaceTab(tab: typeof workspaceTab) {
        setWorkspaceTab(tab);
        if (tab !== 'flow') setPanel(tab);
    }

    function selectStep(nextStep: Step, revealSettings: boolean) {
        setStep(nextStep);
        setInspectorOpen(true);

        if (!revealSettings) return;
        requestAnimationFrame(() => {
            const inspector = inlineInspectorRef.current;
            if (inspector?.open && inspector.getClientRects().length > 0) {
                inspector.scrollIntoView({ block: 'nearest' });
            }
        });
    }

    function runSample() {
        const result = processOrders(options, () => performance.now());
        setRuns(previous => [{
            id: (previous[0]?.id ?? 0) + 1,
            time: new Date(),
            options,
            result,
        }, ...previous].slice(0, 15));
        setSelectedRunId(null);
        setStep(result.passed ? 'output' : 'quality');
        openWorkspaceTab('runs');
    }

    const inspectorContent = (
        <>
            <div className="flex items-center gap-2 border-b border-border/70 px-4 py-3 text-sm font-semibold">
                <activeStep.icon className="size-4 text-primary" aria-hidden="true" />{activeStepTitle}
            </div>
            <div className="space-y-4 p-4 text-sm">
                {step === 'source' && (
                    <dl className="space-y-3">
                        <div><dt className="text-xs text-muted-foreground">{tr('Nguồn', 'Source')}</dt><dd className="mt-1">{sampleDataLabel}</dd></div>
                        <div><dt className="text-xs text-muted-foreground">{tr('Dữ liệu', 'Dataset')}</dt><dd className="mt-1">{sampleDatasetName}</dd></div>
                        <div><dt className="text-xs text-muted-foreground">{tr('Số dòng', 'Rows')}</dt><dd className="mt-1 tabular-nums">{sampleOrders.length}</dd></div>
                    </dl>
                )}
                {step === 'filter' && (
                    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border/70 p-3">
                        <input type="checkbox" checked={excludeCancelled} onChange={event => setExcludeCancelled(event.target.checked)} className="mt-0.5 size-4 accent-primary" />
                        <span>{tr('Loại đơn đã hủy', 'Exclude cancelled orders')}<span className="mt-1 block text-xs leading-relaxed text-muted-foreground">{tr('Áp dụng cho bảng xem trước và lần chạy tiếp theo.', 'Applies to the preview and next run.')}</span></span>
                    </label>
                )}
                {step === 'group' && (
                    <label className="block text-sm">
                        <span className="text-muted-foreground">{tr('Nhóm theo', 'Group by')}</span>
                        <select value={groupBy} onChange={event => setGroupBy(event.target.value === 'channel' ? 'channel' : 'date')} className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 focus-visible:outline-2 focus-visible:outline-ring">
                            <option value="date">{tr('Ngày đặt đơn', 'Order date')}</option>
                            <option value="channel">{tr('Kênh bán', 'Sales channel')}</option>
                        </select>
                        <span className="mt-3 block text-xs leading-relaxed text-muted-foreground">{tr('Đếm số đơn và tính tổng giá trị cho từng nhóm.', 'Count orders and sum revenue in each group.')}</span>
                    </label>
                )}
                {step === 'quality' && (
                    <>
                        <label className="block text-sm">
                            <span className="text-muted-foreground">{tr('Số dòng giữ lại tối thiểu', 'Minimum retained rows')}</span>
                            <select value={minRetained} onChange={event => setMinRetained(Number(event.target.value))} className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 focus-visible:outline-2 focus-visible:outline-ring">
                                {Array.from({ length: sampleOrders.length + 1 }, (_, count) => <option key={count} value={count}>{count}</option>)}
                            </select>
                        </label>
                        <ul className="space-y-2 text-xs">
                            {([
                                ['retained', tr('Số dòng giữ lại', 'Retained rows'), sample.checks.retained.actual + ' / ' + sample.checks.retained.expected],
                                ['count', tr('Số đơn sau tổng hợp', 'Order count after grouping'), sample.checks.count.actual + ' / ' + sample.checks.count.expected],
                                ['revenue', tr('Doanh thu sau tổng hợp', 'Revenue after grouping'), formatAmount.format(sample.checks.revenue.actual)],
                            ] as const).map(([key, title, detail]) => (
                                <li key={key} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-md border px-3 py-2">
                                    <span>{title}</span>
                                    <span className={cn('tabular-nums', sample.checks[key].passed ? 'text-muted-foreground' : 'font-semibold text-destructive')}>
                                        {detail} · {sample.checks[key].passed ? tr('Đạt', 'Passed') : tr('Không đạt', 'Failed')}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    </>
                )}
                {step === 'output' && (
                    <dl className="space-y-3">
                        <div><dt className="text-xs text-muted-foreground">{tr('Bảng xem trước', 'Preview table')}</dt><dd className="mt-1 font-mono">{groupBy === 'date' ? 'daily_sales' : 'channel_sales'}</dd></div>
                        <div><dt className="text-xs text-muted-foreground">{tr('Số nhóm', 'Groups')}</dt><dd className="mt-1 tabular-nums">{sample.output.length}</dd></div>
                        <div><dt className="text-xs text-muted-foreground">{tr('Điểm đến', 'Destination')}</dt><dd className="mt-1">{previewLabel}</dd></div>
                    </dl>
                )}
            </div>
        </>
    );

    return (
        <div lang={demo?.lang} className="flex min-h-dvh flex-col bg-background text-foreground">
            {demo ? (
                <header className="flex flex-wrap items-center justify-between gap-2 border-b bg-card/35 px-4 py-2">
                    <Link to={vi ? '/' : '/en'} className="inline-flex min-h-11 items-center gap-2 rounded text-sm font-semibold focus-visible:outline-2 focus-visible:outline-ring">
                        <Database className="size-4 text-primary" aria-hidden="true" /> Data Explorer
                    </Link>
                    <div role="group" aria-label={tr('Ngôn ngữ', 'Language')} className="flex gap-1">
                        <Button type="button" variant={vi ? 'secondary' : 'ghost'} className="min-h-11" aria-pressed={vi} onClick={() => demo.onLanguageChange('vi')}>Tiếng Việt</Button>
                        <Button type="button" variant={vi ? 'ghost' : 'secondary'} className="min-h-11" aria-pressed={!vi} onClick={() => demo.onLanguageChange('en')}>English</Button>
                    </div>
                </header>
            ) : <Navbar />}
            <div className="pipeline-shell min-h-0 flex-1">
                <aside className="pipeline-library border-border/70 bg-card/35" aria-label={tr('Danh sách pipeline', 'Pipeline library')}>
                    <div className="flex items-center gap-2 px-4 py-4 text-sm font-semibold">
                        <Workflow className="size-4 text-primary" aria-hidden="true" />Pipelines
                    </div>
                    <div className="mx-3 flex items-start gap-3 rounded-lg border border-primary/20 bg-primary/8 px-3 py-3">
                        <LayoutList className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                        <div className="min-w-0">
                            <p className="truncate text-sm font-semibold">{tr('Phân tích đơn hàng', 'Order analysis')}</p>
                            <p className="mt-1 text-xs text-muted-foreground">{sampleDatasetName}</p>
                        </div>
                    </div>
                </aside>

                <main aria-labelledby="pipeline-title" className="min-w-0">
                    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 px-4 py-4 sm:px-6">
                        <div className="min-w-0">
                            <h1 id="pipeline-title" className="text-xl font-bold tracking-tight sm:text-2xl">{tr('Phân tích đơn hàng', 'Order analysis')}</h1>
                            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                                <span>{demo ? tr('12 đơn hàng mô phỏng', '12 synthetic orders') : sampleDataLabel}</span>
                                <span className="inline-flex items-center gap-2">
                                    <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
                                    <span className="sr-only">{tr('đến', 'to')}</span>
                                    <span>{previewLabel}</span>
                                </span>
                            </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button type="button" className={actionClass} onClick={runSample}><Play className="size-4" aria-hidden="true" />{tr('Chạy thử', 'Run sample')}</Button>
                            <Button asChild variant="outline" className="min-h-11 sm:min-h-9">
                                {demo ? (
                                    <Link to="/login">{tr('Đăng nhập để mở workspace', 'Sign in to the workspace')}</Link>
                                ) : (
                                    <Link to="/pipelines?view=saved">{tr('Pipeline đã lưu', 'Saved pipelines')}</Link>
                                )}
                            </Button>
                        </div>
                    </header>

                    <div className="pipeline-mobile-tabs flex gap-1 border-b border-border/70 px-3 py-2" aria-label={tr('Vùng làm việc', 'Workspace views')}>
                        {([
                            ['flow', tr('Luồng', 'Flow')],
                            ['data', tr('Dữ liệu', 'Data')],
                            ['runs', tr('Lượt chạy', 'Runs')],
                        ] as const).map(([key, label]) => (
                            <Button key={key} type="button" className="min-h-11" variant={workspaceTab === key ? 'secondary' : 'ghost'} size="sm" aria-pressed={workspaceTab === key} onClick={() => openWorkspaceTab(key)}>{label}</Button>
                        ))}
                    </div>

                    <div data-mobile-visible={workspaceTab === 'flow'} className="pipeline-flow-block px-4 py-4 sm:px-6 sm:py-5">
                        <div className="mb-3 flex items-center justify-between gap-2">
                            <h2 className="text-sm font-semibold">{tr('Luồng xử lý', 'Pipeline flow')}</h2>
                            <div className="text-xs tabular-nums text-muted-foreground">{steps.length} {tr('bước', 'steps')}</div>
                        </div>
                        <div className="pipeline-canvas rounded-xl border border-border/70">
                            <div className="pipeline-nodes">
                                {steps.map((item, index) => (
                                    <div key={item.id} className="pipeline-stage">
                                        <button
                                            type="button"
                                            aria-pressed={step === item.id}
                                            aria-labelledby={'pipeline-step-' + item.id}
                                            aria-describedby={'pipeline-step-detail-' + item.id}
                                            className={cn('pipeline-node min-w-0 rounded-lg border px-3 py-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring', step === item.id ? 'border-blue-500/70 bg-blue-500/7 shadow-sm' : 'border-border bg-background/95 hover:border-primary/40')}
                                            onClick={event => selectStep(item.id, event.detail > 0)}
                                        >
                                            <item.icon className={cn('mb-2 size-4', step === item.id ? 'text-primary' : 'text-muted-foreground')} aria-hidden="true" />
                                            <span className="min-w-0">
                                                <span id={'pipeline-step-' + item.id} className="block text-xs font-semibold leading-snug sm:text-sm">{stepTitle(item.id)}</span>
                                                <span id={'pipeline-step-detail-' + item.id} className={cn('mt-1 block break-words text-xs tabular-nums', step === item.id ? 'text-foreground' : 'text-muted-foreground')}>{stepSummary[item.id]}</span>
                                            </span>
                                        </button>
                                        {index < steps.length - 1 && <ArrowRight className="pipeline-connector size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
                                    </div>
                                ))}
                            </div>
                        </div>
                        <details ref={inlineInspectorRef} className="pipeline-inline-inspector mt-3 scroll-my-3 rounded-xl border border-border/70" open={inspectorOpen} onToggle={event => setInspectorOpen(event.currentTarget.open)}>
                            <summary className="cursor-pointer px-4 py-3 text-sm font-medium">{tr('Cấu hình bước', 'Step settings')}</summary>
                            {inspectorContent}
                        </details>
                    </div>

                    <section data-mobile-visible={workspaceTab !== 'flow'} aria-label={tr('Kết quả và lượt chạy', 'Data and runs')} className="pipeline-result-block min-w-0 px-4 pb-6 sm:px-6">
                        <div className="overflow-hidden rounded-xl border border-border/70 bg-card/25">
                            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/70 px-3 py-2">
                                <div className="pipeline-result-toggle flex flex-wrap gap-1" data-mobile-visible={panel !== 'runs'}>
                                    <Button variant={panel === 'data' ? 'secondary' : 'ghost'} size="sm" className="gap-2" aria-pressed={panel === 'data'} onClick={() => setPanel('data')}><Table2 className="size-4" aria-hidden="true" />{tr('Xem trước', 'Preview')}</Button>
                                    <Button variant={panel === 'rejected' ? 'secondary' : 'ghost'} size="sm" className="gap-2" aria-pressed={panel === 'rejected'} onClick={() => setPanel('rejected')}><Filter className="size-4" aria-hidden="true" />{tr('Dòng bị loại', 'Rejected rows')}{' '}<span className="tabular-nums text-xs text-muted-foreground">{sample.rejected.length}</span></Button>
                                    <Button variant={panel === 'runs' ? 'secondary' : 'ghost'} size="sm" className="pipeline-history-toggle gap-2" aria-pressed={panel === 'runs'} onClick={() => setPanel('runs')}><Terminal className="size-4" aria-hidden="true" />{tr('Lịch sử chạy', 'Run history')}{runs.length > 0 && <span className="tabular-nums text-xs text-muted-foreground">{runs.length}</span>}</Button>
                                </div>
                                {panel === 'data' && <span className="text-xs text-muted-foreground">{activeStepTitle} · {outputBlocked ? tr('Bị chặn', 'Blocked') : previewSize}</span>}
                                {showingRejected && <span className="text-xs text-muted-foreground">{tr('Cấu hình hiện tại', 'Current configuration')}</span>}
                            </div>
                            {outputBlocked && <p className="px-4 py-6 text-sm">{tr('Bảng kết quả bị chặn. Chọn bước Kiểm chất lượng để xem quy tắc chưa đạt.', 'The output is blocked. Open Quality check to see which rule failed.')}</p>}
                            {showingRejected && !sourceRows.length && <p className="px-4 py-6 text-sm text-muted-foreground">{tr('Bộ lọc giữ lại toàn bộ dòng.', 'The filter retains all rows.')}</p>}
                            {panel !== 'runs' && !outputBlocked && (!showingRejected || sourceRows.length > 0) && (
                                <div role="region" aria-labelledby="pipeline-preview-table-caption" tabIndex={0} className="overflow-x-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                                    <table className="w-full border-collapse text-left text-sm tabular-nums">
                                        <caption id="pipeline-preview-table-caption" className="sr-only">{showingRejected ? tr('Dòng bị loại theo cấu hình hiện tại', 'Rows rejected by the current configuration') : tr('Dữ liệu xem trước của bước đang chọn', 'Data preview for the selected step')}</caption>
                                        <thead className="bg-muted/45 text-xs text-muted-foreground">
                                            <tr>{(summary ? [groupLabel, tr('Số đơn', 'Orders'), tr('Doanh thu', 'Revenue')] : [tr('Mã đơn', 'Order ID'), tr('Ngày', 'Date'), tr('Kênh bán', 'Channel'), tr('Giá trị', 'Amount'), showingRejected ? tr('Lý do', 'Reason') : tr('Trạng thái', 'Status')]).map(column => <th key={column} scope="col" className="whitespace-nowrap px-4 py-2.5 font-medium">{column}</th>)}</tr>
                                        </thead>
                                        <tbody className="divide-y divide-border/65">
                                            {summary ? sample.groups.map(group => (
                                                <tr key={group.key}>
                                                    <td className="whitespace-nowrap px-4 py-2.5">{groupBy === 'channel' ? formatChannel(group.key) : group.key}</td>
                                                    <td className="px-4 py-2.5">{group.count}</td>
                                                    <td className="px-4 py-2.5">
                                                        <div className="flex items-center gap-3">
                                                            <span className="w-24 shrink-0 whitespace-nowrap">{formatAmount.format(group.total)}</span>
                                                            <span className="hidden h-1.5 w-24 rounded-full bg-muted md:block" aria-hidden="true"><span className="block h-full rounded-full bg-primary/70" style={{ width: (group.total / maxTotal * 100) + '%' }} /></span>
                                                        </div>
                                                    </td>
                                                </tr>
                                            )) : sourceRows.map(order => (
                                                <tr key={order.id}>
                                                    <td className="whitespace-nowrap px-4 py-2.5 font-mono text-xs">{order.id}</td><td className="whitespace-nowrap px-4 py-2.5">{order.date}</td><td className="whitespace-nowrap px-4 py-2.5">{formatChannel(order.channel)}</td><td className="whitespace-nowrap px-4 py-2.5">{formatAmount.format(order.total)}</td><td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">{order.cancelled ? tr('Đã hủy', 'Cancelled') : tr('Hợp lệ', 'Valid')}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                            {panel === 'runs' && (
                                <PipelinesRunHistory
                                    runs={runs}
                                    selectedRun={selectedRun}
                                    selectRun={setSelectedRunId}
                                    vi={vi}
                                    formatAmount={amount => formatAmount.format(amount)}
                                    formatChannel={formatChannel}
                                />
                            )}
                        </div>
                    </section>
                </main>

                <aside className="pipeline-desktop-inspector border-l border-border/70 bg-card/35" aria-label={tr('Cấu hình bước', 'Step settings')}>
                    {inspectorContent}
                </aside>
            </div>
        </div>
    );
}
