import type {
    PipelineDataset,
    PipelineDefinition,
    PipelineGraph,
    PipelineRun,
    PipelineStep,
} from '@/core/services/PipelineService';

export const pipelineStepLabels: Record<PipelineStep['kind'], [string, string]> = {
    source: ['Nguồn dữ liệu', 'Data source'],
    output: ['Đầu ra', 'Output'],
    filter: ['Lọc đơn hủy', 'Filter cancelled orders'],
    where: ['Lọc theo cột', 'Filter by column'],
    select: ['Chọn và đổi tên cột', 'Select and rename columns'],
    cast: ['Đổi kiểu dữ liệu', 'Cast a column'],
    dedup: ['Loại bản ghi trùng', 'Deduplicate'],
    join: ['Nối dữ liệu', 'Join datasets'],
    aggregate: ['Tổng hợp', 'Aggregate'],
    quality: ['Kiểm chất lượng', 'Quality check'],
};

export const isExecuting = (run: PipelineRun) =>
    run.status === 'QUEUED' || run.status === 'RUNNING' || run.status === 'CANCEL_REQUESTED';

export function pipelineRunStatus(status: PipelineRun['status'], tr: (vi: string, en: string) => string) {
    const labels: Record<PipelineRun['status'], [string, string]> = {
        QUEUED: ['Đang chờ', 'Queued'],
        RUNNING: ['Đang xử lý', 'Running'],
        CANCEL_REQUESTED: ['Đang hủy', 'Cancelling'],
        CANCELLED: ['Đã hủy', 'Cancelled'],
        FAILED: ['Không đạt', 'Failed'],
        SUCCEEDED: ['Hoàn tất', 'Succeeded'],
    };
    return tr(...labels[status]);
}

export type EditableStep = Exclude<PipelineStep['kind'], 'source' | 'output' | 'filter'>;

export const editableSteps: EditableStep[] = ['where', 'select', 'cast', 'dedup', 'join', 'aggregate', 'quality'];

export function initialPipeline(datasets: PipelineDataset[]): PipelineGraph {
    const orders = datasets.find((dataset) => dataset.kind === 'SAMPLE_ORDERS');
    const products = datasets.find((dataset) => dataset.kind === 'SAMPLE_PRODUCTS');
    const output = datasets.find((dataset) => dataset.kind === 'PARQUET_OUTPUT' || dataset.kind === 'POSTGRES_OUTPUT');
    if (!orders || !products || !output) throw new Error('DATASETS_UNAVAILABLE');
    return {
        format: 1,
        steps: [
            { id: 'orders', kind: 'source', datasetId: orders.id },
            { id: 'products', kind: 'source', datasetId: products.id },
            { id: 'valid', kind: 'filter', input: 'orders', equals: false },
            {
                id: 'joined',
                kind: 'join',
                input: 'valid',
                right: 'products',
                leftKey: 'product_id',
                rightKey: 'product_id',
                mode: 'left',
                cardinality: 'many-to-one',
                columns: [{ column: 'name', as: 'product' }],
            },
            {
                id: 'summary',
                kind: 'aggregate',
                input: 'joined',
                groupBy: ['product'],
                metrics: [
                    { op: 'sum', column: 'amount', as: 'revenue' },
                    { op: 'count', as: 'orders' },
                ],
            },
            { id: 'quality', kind: 'quality', input: 'summary', rule: 'minRows', minimum: 1 },
            { id: 'output', kind: 'output', input: 'quality', datasetId: output.id },
        ],
    };
}

export function initialPostgresPipeline(
    source: PipelineDataset,
    output: PipelineDataset,
    sampleProducts?: PipelineDataset,
): PipelineGraph {
    if (sampleProducts) {
        const graph = initialPipeline([{ ...source, kind: 'SAMPLE_ORDERS' }, sampleProducts, output]);
        return {
            ...graph,
            steps: graph.steps.map((step) => step.kind === 'filter'
                ? { id: step.id, input: step.input, kind: 'where', column: 'cancelled', op: 'eq', value: false }
                : step),
        };
    }
    return {
        format: 1,
        steps: [
            { id: 'source', kind: 'source', datasetId: source.id },
            { id: 'output', kind: 'output', input: 'source', datasetId: output.id },
        ],
    };
}

export function insertPipelineStep(graph: PipelineGraph, kind: EditableStep) {
    const output = graph.steps.find((step) => step.kind === 'output');
    if (!output || graph.steps.length >= 24) return null;
    const base = { id: 'step-' + crypto.randomUUID(), input: output.input };
    const right = graph.steps.find(
        (step) => step.kind === 'source' && step.id !== base.input && step.id === 'products',
    )?.id;
    const steps: Record<Exclude<EditableStep, 'join'>, PipelineStep> = {
        where: { ...base, kind: 'where', column: 'cancelled', op: 'eq', value: false },
        select: { ...base, kind: 'select', columns: [{ column: 'amount', as: 'amount' }] },
        cast: { ...base, kind: 'cast', column: 'amount', as: 'decimal_amount', to: 'decimal', onError: 'fail' },
        dedup: { ...base, kind: 'dedup', key: 'order_id', orderBy: 'order_date' },
        aggregate: { ...base, kind: 'aggregate', groupBy: [], metrics: [{ op: 'count', as: 'row_count' }] },
        quality: { ...base, kind: 'quality', rule: 'minRows', minimum: 1 },
    };
    const added: PipelineStep | null =
        kind === 'join'
            ? right
                ? {
                      ...base,
                      kind,
                      right,
                      leftKey: 'product_id',
                      rightKey: 'product_id',
                      mode: 'left',
                      cardinality: 'many-to-one',
                      columns: [{ column: 'name', as: 'right_name' }],
                  }
                : null
            : steps[kind];
    if (!added) return null;
    return {
        added,
        graph: {
            ...graph,
            steps: graph.steps.flatMap((step) =>
                step.kind === 'output' ? [added, { ...step, input: added.id }] : [step],
            ),
        },
    };
}

export function removePipelineStep(graph: PipelineGraph, id: string): PipelineGraph {
    const removed = graph.steps.find((step) => step.id === id);
    if (!removed || removed.kind === 'source' || removed.kind === 'output') return graph;
    const remaining = graph.steps.filter((step) => step.id !== id);
    return {
        ...graph,
        steps: remaining.map((step) => {
            if (step.kind === 'source') return step;
            const input = step.input === id ? removed.input : step.input;
            if (step.kind === 'join')
                return { ...step, input, right: step.right === id ? removed.input : step.right };
            return { ...step, input };
        }),
    };
}

export function normalizedDraft(graph: PipelineDefinition['draft']): PipelineGraph {
    return {
        ...graph,
        steps: graph.steps.map((step) =>
            step.kind === 'aggregate'
                ? { ...step, groupBy: step.groupBy.map((column) => column.trim()).filter(Boolean) }
                : step,
        ),
    };
}
