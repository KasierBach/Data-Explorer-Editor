import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Plus, Play, Save } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useAppStore } from '@/core/services/store';
import {
    pipelineService,
    type DatasetKind,
    type PipelineDefinition,
    type PipelineGraph,
    type PipelinePostgresBinding,
    type PipelineStep,
} from '@/core/services/PipelineService';
import { Button } from '@/presentation/components/ui/button';
import { Navbar } from '@/presentation/modules/Layout/Navbar';
import { cn } from '@/lib/utils';
import { PipelineJobPanel } from './PipelineJobPanel';
import { PipelineSourceSync } from './PipelineSourceSync';
import { PipelineSchedulePanel } from './PipelineSchedulePanel';
import { PipelinePostgresFields } from './PipelinePostgresFields';
import { PipelineSelect, PipelineStepSettings, PipelineTextField } from './PipelineStepSettings';
import {
    editableSteps,
    initialPipeline,
    initialPostgresPipeline,
    insertPipelineStep,
    isExecuting,
    normalizedDraft,
    pipelineRunStatus,
    pipelineStepLabels,
    removePipelineStep,
    type EditableStep,
} from './pipelineGraphEditor';

type Draft = { graph: PipelineGraph; revision: number };
const blankBinding: PipelinePostgresBinding = { connectionId: '', database: '', schema: '' };

function sameBinding(left: PipelinePostgresBinding | undefined, right: PipelinePostgresBinding) {
    return left?.connectionId === right.connectionId &&
        left.database === right.database && left.schema === right.schema && left.table === right.table;
}

function completeBinding(value: PipelinePostgresBinding) {
    return Boolean(value.connectionId && value.database.trim() && value.schema.trim());
}

export function SavedPipelinesWorkspace() {
    const incoming = (useLocation().state as { pipelineSource?: PipelinePostgresBinding } | null)?.pipelineSource;
    const [params, setParams] = useSearchParams();
    const pipelineId = params.get('pipeline') ?? '';
    const runId = params.get('run') ?? '';
    const vi = useAppStore((state) => state.lang === 'vi');
    const viewer = useAppStore((state) => state.user?.id ?? '');
    const connections = useAppStore((state) => state.connections);
    const tr = (vietnamese: string, english: string) => (vi ? vietnamese : english);
    const queryClient = useQueryClient();
    const scope = ['pipelines', viewer];
    const [drafts, setDrafts] = useState<Record<string, Draft>>({});
    const [selectedStep, setSelectedStep] = useState('');
    const [tab, setTab] = useState<'flow' | 'runs' | 'schedule'>(runId ? 'runs' : 'flow');
    const [pipelineName, setPipelineName] = useState('');
    const [sourceType, setSourceType] = useState<'sample' | 'postgres'>(incoming ? 'postgres' : 'sample');
    const [targetType, setTargetType] = useState<'parquet' | 'postgres'>('parquet');
    const [postgresSource, setPostgresSource] = useState(incoming ?? { ...blankBinding, schema: 'public', table: '' });
    const [postgresTarget, setPostgresTarget] = useState(blankBinding);
    const [joinSampleProducts, setJoinSampleProducts] = useState(false);
    const [showCreate, setShowCreate] = useState(!pipelineId);
    const [palette, setPalette] = useState<EditableStep>('where');
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState('');
    const requestKeys = useRef(new Map<string, string>());
    const actionLock = useRef(false);
    const inspector = useRef<HTMLElement>(null);

    const library = useQuery({
        queryKey: [...scope, 'library'],
        queryFn: pipelineService.list,
        enabled: Boolean(viewer),
        retry: false,
    });
    const datasets = useQuery({
        queryKey: [...scope, 'datasets'],
        queryFn: pipelineService.datasets,
        enabled: Boolean(viewer),
        retry: false,
    });
    const record = useQuery({
        queryKey: [...scope, 'definition', pipelineId],
        queryFn: () => pipelineService.get(pipelineId),
        enabled: Boolean(viewer && pipelineId),
        retry: false,
    });
    const runs = useQuery({
        queryKey: [...scope, 'runs', pipelineId],
        queryFn: () => pipelineService.runs(pipelineId),
        enabled: Boolean(viewer && pipelineId),
        refetchInterval: (query) => (query.state.data?.some(isExecuting) ? 1_500 : false),
        retry: false,
    });
    const definition = record.data;
    const draft = drafts[pipelineId];
    const graph = draft?.graph ?? definition?.draft;
    const step = graph?.steps.find((item) => item.id === selectedStep) ?? graph?.steps[0];
    const activeRun = runs.data?.find((item) => item.id === runId) ?? runs.data?.[0];
    const writable = Boolean(definition && definition.ownerId === viewer);
    const isPostgresSource = step?.kind === 'source' &&
        datasets.data?.some((item) => item.id === step.datasetId && item.kind === 'POSTGRES_SOURCE');
    const from = datasets.data?.find(
        (item) => item.id === graph?.steps.find((item) => item.kind === 'source')?.datasetId,
    );
    const to = datasets.data?.find(
        (item) => item.id === graph?.steps.find((item) => item.kind === 'output')?.datasetId,
    );
    const sqlConnections = connections.filter((connection) => connection.type === 'postgres' && connection.allowQueryExecution !== false);
    const targetConnections = sqlConnections.filter((connection) =>
        !connection.readOnly && connection.allowSchemaChanges !== false && connection.allowImportExport !== false,
    );
    const readyToCreate = Boolean(
        pipelineName.trim() && pipelineName.trim().length <= 100 &&
        (sourceType === 'sample' || (completeBinding(postgresSource) && postgresSource.table?.trim())) &&
        (targetType === 'parquet' || completeBinding(postgresTarget)),
    );

    function selectPipeline(id: string) {
        setParams({ view: 'saved', pipeline: id });
        setSelectedStep('');
        setTab('flow');
        setShowCreate(false);
        setNotice('');
    }

    function selectRun(id: string) {
        setParams({ view: 'saved', pipeline: pipelineId, run: id });
        setTab('runs');
    }

    function selectStep(id: string, reveal: boolean) {
        setSelectedStep(id);
        if (reveal && window.matchMedia('(max-width: 1109px)').matches) {
            requestAnimationFrame(() => inspector.current?.scrollIntoView({ block: 'nearest' }));
        }
    }

    async function action(work: () => Promise<void>, fallback: string) {
        if (actionLock.current) return;
        actionLock.current = true;
        setBusy(true);
        setNotice('');
        try {
            await work();
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            setNotice(message && !/^[A-Z_]+$/.test(message) ? message : fallback);
        } finally {
            actionLock.current = false;
            setBusy(false);
        }
    }

    async function create(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const name = pipelineName.trim();
        if (!readyToCreate) return;
        await action(
            async () => {
                const existing = datasets.data ?? (await pipelineService.datasets());
                const sample = (kind: DatasetKind, label: string) =>
                    existing.find((dataset) => dataset.kind === kind) ?? pipelineService.register(label, kind);
                const realSource = sourceType === 'postgres'
                    ? existing.find((dataset) => dataset.kind === 'POSTGRES_SOURCE' && sameBinding(dataset.postgres, postgresSource)) ??
                      await pipelineService.register(`${postgresSource.schema}.${postgresSource.table}`.slice(0, 100), 'POSTGRES_SOURCE', postgresSource)
                    : undefined;
                const products = sourceType === 'sample' || joinSampleProducts
                    ? await sample('SAMPLE_PRODUCTS', tr('Sản phẩm mẫu', 'Sample products'))
                    : undefined;
                const orders = sourceType === 'sample'
                    ? await sample('SAMPLE_ORDERS', tr('Đơn hàng mẫu', 'Sample orders'))
                    : undefined;
                const output = targetType === 'postgres'
                    ? await pipelineService.register(name, 'POSTGRES_OUTPUT', postgresTarget)
                    : await pipelineService.register(name, 'PARQUET_OUTPUT');
                const nextGraph = realSource
                    ? initialPostgresPipeline(realSource, output, products)
                    : initialPipeline([orders!, products!, output]);
                const created = await pipelineService.create(name, nextGraph);
                queryClient.setQueryData([...scope, 'definition', created.id], created);
                await Promise.all([
                    queryClient.invalidateQueries({ queryKey: [...scope, 'library'] }),
                    queryClient.invalidateQueries({ queryKey: [...scope, 'datasets'] }),
                ]);
                setPipelineName('');
                selectPipeline(created.id);
            },
            tr('Không tạo được pipeline.', 'The pipeline could not be created.'),
        );
    }

    function changeGraph(next: PipelineGraph) {
        if (!definition || !writable) return;
        setDrafts((previous) => ({
            ...previous,
            [definition.id]: { graph: next, revision: previous[definition.id]?.revision ?? definition.revision },
        }));
    }

    async function save(current: PipelineDefinition) {
        const currentDraft = drafts[current.id];
        if (!currentDraft) return current;
        const saved = await pipelineService.save(
            current.id,
            currentDraft.revision,
            normalizedDraft(currentDraft.graph),
        );
        queryClient.setQueryData([...scope, 'definition', current.id], saved);
        setDrafts((previous) => {
            const copy = { ...previous };
            delete copy[current.id];
            return copy;
        });
        return saved;
    }

    function updateStep(update: PipelineStep) {
        if (!graph) return;
        const previous = graph.steps.find((item) => item.id === update.id);
        const changedIncrementalSource = update.kind === 'source' && previous?.kind === 'source' &&
            previous.datasetId !== update.datasetId && graph.incremental?.sourceStepId === update.id;
        changeGraph({
            ...graph,
            incremental: changedIncrementalSource ? undefined : graph.incremental,
            steps: graph.steps.map((item) => (item.id === update.id ? update : item)),
        });
    }

    function idempotencyKey(request: string) {
        const existing = requestKeys.current.get(request);
        if (existing) return existing;
        const key = crypto.randomUUID();
        requestKeys.current.set(request, key);
        return key;
    }

    async function start() {
        if (!definition) return;
        await action(
            async () => {
                const saved = await save(definition);
                const version = await pipelineService.seal(saved.id, saved.revision);
                const request = saved.id + '/' + version.revision;
                const run = await pipelineService.start(saved.id, version.revision, idempotencyKey(request));
                requestKeys.current.delete(request);
                selectRun(run.id);
                await queryClient.invalidateQueries({ queryKey: [...scope, 'runs', saved.id] });
            },
            tr('Không gửi được lượt chạy.', 'The run could not be queued.'),
        );
    }

    const libraryStatus = library.isError
        ? tr('Không tải được danh sách pipeline.', 'The pipeline library could not be loaded.')
        : library.isLoading
          ? tr('Đang tải…', 'Loading…')
          : '';

    return (
        <div className="flex min-h-dvh flex-col bg-background text-foreground">
            <Navbar />
            <div className="pipeline-saved-shell min-h-0 flex-1">
                <aside
                    className="min-w-0 border-border/70 bg-card/35 p-3"
                    aria-label={tr('Danh sách pipeline', 'Pipeline library')}
                >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="px-1 text-sm font-semibold">Pipelines</h2>
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => setShowCreate(true)}
                        >
                            <Plus className="size-4" aria-hidden="true" />
                            {tr('Tạo pipeline', 'New pipeline')}
                        </Button>
                    </div>
                    <Link
                        to="/pipelines"
                        className="mt-3 inline-flex px-1 py-1 text-sm underline underline-offset-4"
                    >
                        {tr('Mở bản thử trong trình duyệt', 'Open browser sample')}
                    </Link>
                    {libraryStatus && (
                        <p role="status" className="mt-2 px-1 text-sm">
                            {libraryStatus}
                        </p>
                    )}
                    <ul className="mt-3 grid max-h-44 gap-1 overflow-y-auto md:max-h-96">
                        {library.data?.map((item) => (
                            <li key={item.id} className="min-w-0">
                                <button
                                    type="button"
                                    onClick={() => selectPipeline(item.id)}
                                    disabled={busy}
                                    aria-current={pipelineId === item.id ? 'true' : undefined}
                                    className={cn(
                                        'w-full rounded-md border px-3 py-2 text-left text-sm font-medium break-words focus-visible:outline-2 focus-visible:outline-ring',
                                        pipelineId === item.id
                                            ? 'border-blue-500/60 bg-blue-500/10'
                                            : 'border-transparent hover:bg-muted',
                                    )}
                                >
                                    {item.name}
                                </button>
                            </li>
                        ))}
                    </ul>
                </aside>
                <main aria-label={tr('Pipeline đã lưu', 'Saved pipeline')} className="min-w-0">
                    {showCreate && (
                        <form onSubmit={create} className="grid max-w-xl gap-3 border-b p-4 sm:p-6">
                            {definition ? (
                                <h2 className="text-xl font-semibold">
                                    {tr('Tạo pipeline', 'Create a pipeline')}
                                </h2>
                            ) : (
                                <h1 className="text-xl font-semibold">
                                    {tr('Tạo pipeline', 'Create a pipeline')}
                                </h1>
                            )}
                            <PipelineTextField
                                label={tr('Tên pipeline', 'Pipeline name')}
                                value={pipelineName}
                                onChange={setPipelineName}
                            />
                            <div className="grid gap-3 sm:grid-cols-2">
                                <PipelineSelect
                                    label={tr('Loại nguồn', 'Source type')}
                                    value={sourceType}
                                    options={[
                                        { value: 'sample', label: tr('Parquet mẫu', 'Sample Parquet') },
                                        { value: 'postgres', label: 'PostgreSQL' },
                                    ]}
                                    onChange={setSourceType}
                                />
                                <PipelineSelect
                                    label={tr('Loại đích', 'Destination type')}
                                    value={targetType}
                                    options={[
                                        { value: 'parquet', label: tr('Bản công bố Parquet', 'Published Parquet') },
                                        { value: 'postgres', label: tr('PostgreSQL phân tích', 'Analytics PostgreSQL') },
                                    ]}
                                    onChange={setTargetType}
                                />
                            </div>
                            {sourceType === 'postgres' && (
                                <>
                                    <PipelinePostgresFields value={postgresSource} onChange={setPostgresSource} connections={sqlConnections} source tr={tr} />
                                    <label className="flex min-h-10 items-start gap-2 py-2 text-sm">
                                        <input type="checkbox" checked={joinSampleProducts} onChange={(event) => setJoinSampleProducts(event.target.checked)} />
                                        <span>
                                            {tr('Dùng mẫu nối đơn hàng với sản phẩm Parquet', 'Use the orders join with sample Parquet products')}
                                            <span className="block text-muted-foreground">
                                                {tr('Bảng nguồn cần product_id, cancelled và amount.', 'The source table needs product_id, cancelled and amount.')}
                                            </span>
                                        </span>
                                    </label>
                                </>
                            )}
                            {targetType === 'postgres' && (
                                <PipelinePostgresFields value={postgresTarget} onChange={setPostgresTarget} connections={targetConnections} source={false} tr={tr} />
                            )}
                            <div className="flex flex-wrap gap-2">
                                <Button
                                    type="submit"
                                    disabled={!readyToCreate || busy}
                                >
                                    {sourceType === 'sample' ? tr('Tạo từ mẫu', 'Create from template') : tr('Tạo bản nháp', 'Create draft')}
                                </Button>
                                {definition && (
                                    <Button type="button" variant="ghost" onClick={() => setShowCreate(false)}>
                                        {tr('Đóng', 'Close')}
                                    </Button>
                                )}
                            </div>
                        </form>
                    )}
                    {notice && (
                        <p
                            role="alert"
                            className="mx-4 mt-4 rounded-md border border-destructive/40 p-3 text-sm break-words"
                        >
                            {notice}
                        </p>
                    )}
                    {record.isFetching && !definition && (
                        <p role="status" className="p-4 text-sm">
                            {tr('Đang tải pipeline…', 'Loading pipeline…')}
                        </p>
                    )}
                    {record.isError && (
                        <p role="alert" className="p-4 text-sm">
                            {tr('Pipeline không còn khả dụng.', 'This pipeline is unavailable.')}
                        </p>
                    )}
                    {definition && graph && (
                        <>
                            <header className="flex flex-wrap items-start justify-between gap-3 border-b px-4 py-4 sm:px-6">
                                <div className="min-w-0">
                                    <h1 className="text-xl font-bold break-words">{definition.name}</h1>
                                    <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                                        <span className="break-all">
                                            {from?.postgres
                                                ? `PostgreSQL · ${from.postgres.database}.${from.postgres.schema}.${from.postgres.table}`
                                                : from?.name ?? tr('Nguồn dữ liệu', 'Data source')}
                                        </span>
                                        <ArrowRight size={14} aria-hidden="true" />
                                        <span className="break-all">
                                            {to?.postgres ? `PostgreSQL · ${to.postgres.database}.${to.postgres.schema}` : to?.name ?? tr('Đầu ra', 'Output')}
                                        </span>
                                    </p>
                                    {draft && (
                                        <p className="mt-1 text-xs">
                                            {tr('Có thay đổi chưa lưu', 'Unsaved changes')}
                                        </p>
                                    )}
                                </div>
                                <div className="flex flex-wrap gap-2">
                                    <Button
                                        variant="outline"
                                        disabled={!writable || !draft || busy}
                                        onClick={() =>
                                            action(
                                                () => save(definition).then(() => undefined),
                                                tr('Không lưu được pipeline.', 'The pipeline could not be saved.'),
                                            )
                                        }
                                    >
                                        <Save className="size-4" aria-hidden="true" />
                                        {tr('Lưu', 'Save')}
                                    </Button>
                                    <Button disabled={!writable || busy} onClick={start}>
                                        <Play className="size-4" aria-hidden="true" />
                                        {draft
                                            ? tr('Lưu và chạy', 'Save and run')
                                            : tr('Chạy pipeline', 'Run pipeline')}
                                    </Button>
                                </div>
                            </header>

                            <nav
                                className="flex flex-wrap gap-2 border-b px-4 py-2"
                                aria-label={tr('Vùng làm việc', 'Workspace views')}
                            >
                                <Button
                                    size="sm"
                                    variant={tab === 'flow' ? 'secondary' : 'ghost'}
                                    aria-pressed={tab === 'flow'}
                                    onClick={() => setTab('flow')}
                                >
                                    {tr('Luồng xử lý', 'Pipeline flow')}
                                </Button>
                                <Button
                                    size="sm"
                                    variant={tab === 'runs' ? 'secondary' : 'ghost'}
                                    aria-pressed={tab === 'runs'}
                                    onClick={() => setTab('runs')}
                                >
                                    {tr('Lượt chạy', 'Runs')}
                                </Button>
                                {writable && (
                                    <Button
                                        size="sm"
                                        variant={tab === 'schedule' ? 'secondary' : 'ghost'}
                                        aria-pressed={tab === 'schedule'}
                                        onClick={() => setTab('schedule')}
                                    >
                                        {tr('Lịch chạy', 'Schedule')}
                                    </Button>
                                )}
                            </nav>
                            {tab === 'schedule' && writable && (
                                <PipelineSchedulePanel
                                    key={definition.id}
                                    viewer={viewer}
                                    pipeline={definition}
                                    hasDraft={Boolean(draft)}
                                    onRuns={() => {
                                        setTab('runs');
                                        void runs.refetch();
                                    }}
                                    tr={tr}
                                />
                            )}
                            {tab === 'flow' && (
                                <div className="pipeline-saved-flow min-w-0 gap-4 p-4 sm:p-6">
                                    <div className="min-w-0 space-y-3">
                                        <div className="pipeline-canvas min-w-0 rounded-xl border">
                                            <ol
                                                className="divide-y"
                                                aria-label={tr('Các bước xử lý', 'Pipeline steps')}
                                            >
                                                {graph.steps.map((item) => (
                                                    <li key={item.id}>
                                                        <button
                                                            type="button"
                                                            aria-pressed={step?.id === item.id}
                                                            onClick={(event) =>
                                                                selectStep(item.id, event.detail > 0)
                                                            }
                                                            className={cn(
                                                                'flex w-full flex-wrap items-center justify-between gap-1 px-3 py-3 text-left text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
                                                                step?.id === item.id
                                                                    ? 'bg-accent'
                                                                    : 'hover:bg-muted/50',
                                                            )}
                                                        >
                                                            <span className="font-medium">
                                                                {tr(...pipelineStepLabels[item.kind])}
                                                            </span>
                                                            <span className="break-all text-xs text-muted-foreground">
                                                                {item.id}
                                                            </span>
                                                        </button>
                                                    </li>
                                                ))}
                                            </ol>
                                        </div>
                                        <div className="flex flex-wrap items-end gap-2">
                                            <PipelineSelect
                                                label={tr('Bước mới', 'New step')}
                                                value={palette}
                                                options={editableSteps.map((kind) => ({
                                                    value: kind,
                                                    label: tr(...pipelineStepLabels[kind]),
                                                }))}
                                                onChange={setPalette}
                                            />
                                            <Button
                                                type="button"
                                                variant="outline"
                                                disabled={!writable || busy || graph.steps.length >= 24}
                                                onClick={() => {
                                                    const added = insertPipelineStep(graph, palette);
                                                    if (added) {
                                                        changeGraph(added.graph);
                                                        selectStep(added.added.id, true);
                                                    } else
                                                        setNotice(
                                                            tr(
                                                                'Bước nối cần một nguồn bên phải.',
                                                                'A join step requires a right data source.',
                                                            ),
                                                        );
                                                }}
                                            >
                                                <Plus className="size-4" aria-hidden="true" />
                                                {tr('Thêm bước', 'Add step')}
                                            </Button>
                                        </div>
                                    </div>
                                    {step && (
                                        <aside
                                            ref={inspector}
                                            className="min-w-0 scroll-my-3 rounded-lg border p-3"
                                            aria-label={tr('Cấu hình bước', 'Step settings')}
                                        >
                                            <h2 className="mb-3 text-sm font-semibold">
                                                {tr(...pipelineStepLabels[step.kind])}
                                            </h2>
                                            <fieldset className="grid gap-3" disabled={!writable || busy}>
                                                <PipelineStepSettings
                                                    step={step}
                                                    steps={graph.steps}
                                                    datasets={datasets.data ?? []}
                                                    onChange={updateStep}
                                                    tr={tr}
                                                />
                                                {step.kind === 'source' && isPostgresSource && writable && (
                                                    <PipelineSourceSync
                                                        key={pipelineId + '/' + step.id + '/' + step.datasetId}
                                                        viewer={viewer}
                                                        pipelineId={pipelineId}
                                                        revision={definition.revision}
                                                        saved={Boolean(!draft && graph.incremental?.sourceStepId === step.id)}
                                                        stepId={step.id}
                                                        datasetId={step.datasetId}
                                                        config={graph.incremental}
                                                        onChange={(incremental) => changeGraph({ ...graph, incremental })}
                                                        onRebuild={() => changeGraph({ ...graph })}
                                                        tr={tr}
                                                    />
                                                )}
                                                {step.kind !== 'source' && step.kind !== 'output' && (
                                                    <Button
                                                        variant="outline"
                                                        size="sm"
                                                        onClick={() =>
                                                            changeGraph(removePipelineStep(graph, step.id))
                                                        }
                                                    >
                                                        {tr('Bỏ bước', 'Remove step')}
                                                    </Button>
                                                )}
                                            </fieldset>
                                        </aside>
                                    )}
                                </div>
                            )}
                            {tab === 'runs' && (
                                <div className="pipeline-saved-runs min-w-0">
                                    <div className="min-w-0 border-border/70 p-3">
                                        <h2 className="mb-2 text-sm font-semibold">
                                            {tr('Lịch sử chạy', 'Run history')}
                                        </h2>
                                        <ul className="grid max-h-72 gap-1 overflow-y-auto">
                                            {runs.data?.map((run) => (
                                                <li key={run.id}>
                                                    <button
                                                        type="button"
                                                        onClick={() => selectRun(run.id)}
                                                        aria-pressed={run.id === activeRun?.id}
                                                        className={cn(
                                                            'block w-full rounded-md px-3 py-2.5 text-left text-sm focus-visible:outline-2 focus-visible:outline-ring',
                                                            run.id === activeRun?.id
                                                                ? 'bg-accent'
                                                                : 'hover:bg-muted/50',
                                                        )}
                                                    >
                                                        <span className="block font-medium">
                                                            {pipelineRunStatus(run.status, tr)}
                                                        </span>
                                                        <span className="block text-xs">
                                                            {tr('Phiên bản', 'Version')} {run.revision} ·{' '}
                                                            {tr('Lần thử', 'Attempt')} {run.attempt}
                                                        </span>
                                                    </button>
                                                </li>
                                            ))}
                                        </ul>
                                        {runs.isError && (
                                            <Button
                                                variant="outline"
                                                size="sm"
                                                onClick={() => void runs.refetch()}
                                            >
                                                {tr('Tải lại lượt chạy', 'Reload runs')}
                                            </Button>
                                        )}
                                        {!runs.isLoading && !runs.isError && !runs.data?.length && (
                                            <p className="text-sm text-muted-foreground">
                                                {tr('Chưa có lượt chạy.', 'There are no runs yet.')}
                                            </p>
                                        )}
                                    </div>
                                    {activeRun && (
                                        <PipelineJobPanel
                                            key={activeRun.id}
                                            pipeline={definition}
                                            datasets={datasets.data ?? []}
                                            run={activeRun}
                                            viewer={viewer}
                                            writable={writable}
                                            busy={busy}
                                            tr={tr}
                                            onCancel={() =>
                                                void action(
                                                    async () => {
                                                        await pipelineService.cancel(pipelineId, activeRun.id);
                                                        await runs.refetch();
                                                    },
                                                    tr(
                                                        'Không hủy được lượt chạy.',
                                                        'The run could not be cancelled.',
                                                    ),
                                                )
                                            }
                                            onRetry={() =>
                                                void action(
                                                    async () => {
                                                        const request = 'retry/' + activeRun.id;
                                                        const next = await pipelineService.retry(
                                                            pipelineId,
                                                            activeRun.id,
                                                            idempotencyKey(request),
                                                        );
                                                        requestKeys.current.delete(request);
                                                        selectRun(next.id);
                                                        await runs.refetch();
                                                    },
                                                    tr('Không chạy lại được.', 'The run could not be retried.'),
                                                )
                                            }
                                            onPublish={(revision) =>
                                                void action(
                                                    async () => {
                                                        await pipelineService.publish(
                                                            pipelineId,
                                                            activeRun.id,
                                                            revision,
                                                        );
                                                        await Promise.all([
                                                            runs.refetch(),
                                                            datasets.refetch(),
                                                            queryClient.invalidateQueries({
                                                                queryKey: [...scope, 'checkpoint', pipelineId, activeRun.revision],
                                                            }),
                                                        ]);
                                                    },
                                                    tr(
                                                        'Không công bố được kết quả.',
                                                        'The output could not be published.',
                                                    ),
                                                )
                                            }
                                            onActivate={(datasetId, revision, expected) =>
                                                void action(
                                                    async () => {
                                                        await pipelineService.activatePublication(datasetId, revision, expected);
                                                        await datasets.refetch();
                                                    },
                                                    tr('Không đổi được bản công bố đang dùng.', 'Could not update the active publication.'),
                                                )
                                            }
                                            onDownload={(datasetId, revision) =>
                                                void action(
                                                    () => pipelineService.download(datasetId, revision),
                                                    tr(
                                                        'Không tải được file Parquet.',
                                                        'The Parquet file could not be downloaded.',
                                                    ),
                                                )
                                            }
                                        />
                                    )}
                                </div>
                            )}
                        </>
                    )}
                </main>
            </div>
        </div>
    );
}
