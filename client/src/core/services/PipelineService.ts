import { API_BASE_URL } from '../config/env';
import { apiService } from './api.service';
import { useAppStore } from './store';

export type DatasetKind = 'SAMPLE_ORDERS' | 'SAMPLE_PRODUCTS' | 'PARQUET_OUTPUT' | 'POSTGRES_SOURCE' | 'POSTGRES_OUTPUT';
export type PipelinePostgresBinding = {
    connectionId: string;
    database: string;
    schema: string;
    table?: string;
};

export type PipelineDataset = {
    id: string;
    name: string;
    kind: DatasetKind;
    publishedRevision: number;
    activePublicationRevision?: number | null;
    postgres?: PipelinePostgresBinding;
};

type Unary = { id: string; input: string };
type ColumnMapping = { column: string; as: string };
type Metric = { op: 'count'; as: string } | { op: 'sum'; column: string; as: string };
type QualityRule = { rule: 'minRows'; minimum: number } | { rule: 'notNull' | 'unique'; column: string };

export type PipelineStep =
    | { id: string; kind: 'source'; datasetId: string }
    | (Unary & { kind: 'output'; datasetId: string })
    | (Unary & { kind: 'filter'; equals: boolean })
    | (Unary & { kind: 'select'; columns: ColumnMapping[] })
    | (Unary & { kind: 'where'; column: string; op: 'eq' | 'ne'; value: string | number | boolean | null })
    | (Unary & {
          kind: 'cast';
          column: string;
          as: string;
          to: 'decimal' | 'integer' | 'date' | 'timestamp';
          onError: 'fail' | 'drop';
      })
    | (Unary & { kind: 'dedup'; key: string; orderBy: string })
    | (Unary & {
          kind: 'join';
          right: string;
          leftKey: string;
          rightKey: string;
          mode: 'inner' | 'left';
          cardinality: 'one-to-one' | 'one-to-many' | 'many-to-one';
          columns: ColumnMapping[];
      })
    | (Unary & { kind: 'aggregate'; groupBy: string[]; metrics: Metric[] })
    | (Unary & { kind: 'quality' } & QualityRule);

export type PipelineIncremental = { sourceStepId: string; watermarkColumn: string; lookbackSeconds: number };
export type PipelineGraph = { format: 1; steps: PipelineStep[]; incremental?: PipelineIncremental };

export type PipelineSourceSchema =
    | { compatible: false; reason: string }
    | {
        compatible: boolean;
        added: { name: string; type: string }[];
        removed: { name: string; type: string }[];
        changed: { name: string; expected: string; actual: string }[];
        nullabilityChanged: string[];
        primaryKeyChanged: boolean;
        tableReplaced: boolean;
        reordered: boolean;
        watermarks: string[];
        primaryKey: string[];
    };

type PipelineCheckpoint = {
    runId: string;
    updatedAt: string;
    cursor: { timestamp: string; primaryKey: string[] } | null;
};
export type PipelineDefinition = {
    id: string;
    name: string;
    revision: number;
    draft: PipelineGraph;
    ownerId: string;
};

type StepMetrics = {
    id: string;
    inputRows: number | null;
    outputRows: number;
    elapsedMs: number;
    rejectedRows?: number;
    matchedRows?: number;
    unmatchedRows?: number;
};

export type PipelineSchedule = {
    revision: number;
    generation: number;
    timezone: string;
    localTime: string;
    enabled: boolean;
    nextAt: string | null;
    lastSlotAt: string | null;
    lastOutcome: string | null;
};
export type PipelineScheduleDraft = Pick<PipelineSchedule, 'revision' | 'generation' | 'timezone' | 'localTime' | 'enabled'>;
export type PipelineBackfillRequest = { generation: number; from: string; until: string; includeFailed: boolean };
export type PipelineBackfillPlan = {
    revision: number;
    intervals: { start: string; end: string; action: 'create' | 'replay' | 'skip' }[];
};

export type PipelineRun = {
    trigger?: 'MANUAL' | 'SCHEDULE' | 'BACKFILL';
    intervalStart?: string | null;
    intervalEnd?: string | null;
    id: string;
    revision: number;
    attempt: number;
    retryOfId: string | null;
    status: 'QUEUED' | 'RUNNING' | 'CANCEL_REQUESTED' | 'CANCELLED' | 'FAILED' | 'SUCCEEDED';
    createdAt: string;
    finishedAt: string | null;
    failedStepId: string | null;
    errorCode: string | null;
    candidatePrunedAt: string | null;
    publishedAt: string | null;
    manifest: { rows: number; bytes: number; steps?: StepMetrics[] } | null;
};

export type PipelinePreview = {
    columns: { name: string; type: string }[];
    scope: 'sample';
    totalRows: number;
    rows: (string | null)[][];
};

export type PipelinePublication = {
    datasetId: string;
    runId: string;
    revision: number;
    publishedAt: string;
};

export type PipelinePublishedRows = {
    datasetId: string;
    name: string;
    revision: number;
    publishedAt: string;
    columns: { name: string; type: string }[];
    rows: (string | null)[][];
    totalRows: number;
    offset: number;
    limit: number;
    cellTextLimit: number;
};

const base = '/pipelines';
const pipelinePath = (id: string) => base + '/' + encodeURIComponent(id);
const runsPath = (id: string) => pipelinePath(id) + '/runs';
const publicationPath = (id: string) => base + '/datasets/' + encodeURIComponent(id) + '/publications';

export const pipelineService = {
    list: () => apiService.get<PipelineDefinition[]>(base),
    get: (id: string) => apiService.get<PipelineDefinition>(pipelinePath(id)),
    datasets: () => apiService.get<PipelineDataset[]>(base + '/datasets'),
    register: (name: string, kind: DatasetKind, postgres?: PipelinePostgresBinding) =>
        apiService.post<PipelineDataset>(base + '/datasets', { name, kind, ...(postgres ? { postgres } : {}) }),
    create: (name: string, graph: PipelineGraph) => apiService.post<PipelineDefinition>(base, { name, graph }),
    save: (id: string, revision: number, graph: PipelineGraph) =>
        apiService.request<PipelineDefinition>(pipelinePath(id) + '/draft', {
            method: 'PUT',
            body: JSON.stringify({ revision, graph }),
        }),
    version: (id: string, revision: number) =>
        apiService.get<{ revision: number; graph: PipelineGraph }>(pipelinePath(id) + '/versions/' + revision),
    sourceSchema: (datasetId: string) => apiService.get<PipelineSourceSchema>(
        base + '/datasets/' + encodeURIComponent(datasetId) + '/source-schema',
    ),
    checkpoint: (id: string, revision: number) => apiService.get<{ checkpoint: PipelineCheckpoint | null }>(
        pipelinePath(id) + '/versions/' + revision + '/checkpoint',
    ),
    versions: (id: string) => apiService.get<{ revision: number; createdAt: string }[]>(pipelinePath(id) + '/versions'),
    schedule: (id: string) => apiService.get<{ schedule: PipelineSchedule | null }>(pipelinePath(id) + '/schedule'),
    saveSchedule: (id: string, draft: PipelineScheduleDraft) =>
        apiService.request<PipelineSchedule>(pipelinePath(id) + '/schedule', {
            method: 'PUT',
            body: JSON.stringify(draft),
        }),
    backfillPreview: (id: string, range: PipelineBackfillRequest) =>
        apiService.post<PipelineBackfillPlan>(pipelinePath(id) + '/schedule/backfill/preview', range),
    backfill: (id: string, range: PipelineBackfillRequest) =>
        apiService.post<{ runs: string[] }>(pipelinePath(id) + '/schedule/backfill', range),
    seal: (id: string, revision: number) =>
        apiService.post<{ revision: number }>(pipelinePath(id) + '/versions', { revision }),
    runs: (id: string) => apiService.get<PipelineRun[]>(runsPath(id)),
    start: (id: string, revision: number, idempotencyKey: string) =>
        apiService.post<PipelineRun>(runsPath(id), { revision, idempotencyKey }),
    cancel: (id: string, runId: string) =>
        apiService.post<PipelineRun>(runsPath(id) + '/' + encodeURIComponent(runId) + '/cancel', {}),
    retry: (id: string, runId: string, idempotencyKey: string) =>
        apiService.post<PipelineRun>(runsPath(id) + '/' + encodeURIComponent(runId) + '/retry', {
            idempotencyKey,
        }),
    preview: (id: string, runId: string, stepId: string) =>
        apiService.get<PipelinePreview>(
            runsPath(id) + '/' + encodeURIComponent(runId) + '/steps/' + encodeURIComponent(stepId) + '/preview',
        ),
    rejectedPreview: (id: string, runId: string, stepId: string) =>
        apiService.get<PipelinePreview>(
            runsPath(id) + '/' + encodeURIComponent(runId) + '/steps/' + encodeURIComponent(stepId) + '/rejected',
        ),
    publish: (id: string, runId: string, expectedRevision: number) =>
        apiService.post<PipelinePublication>(runsPath(id) + '/' + encodeURIComponent(runId) + '/publish', {
            expectedRevision,
        }),
    activatePublication: (datasetId: string, revision: number, expectedRevision: number) =>
        apiService.post<{ activePublicationRevision: number }>(
            publicationPath(datasetId) + '/' + revision + '/activate', { expectedRevision },
        ),
    published: (datasetId: string, revision: number) =>
        apiService.get<PipelinePublication>(publicationPath(datasetId) + '/' + revision),
    publishedPreview: (datasetId: string, revision: number) =>
        apiService.get<PipelinePreview>(publicationPath(datasetId) + '/' + revision + '/preview'),
    publishedRows: (datasetId: string, revision: number, offset: number, limit: number) =>
        apiService.get<PipelinePublishedRows>(publicationPath(datasetId) + '/' + revision + '/rows?' +
            new URLSearchParams({ offset: String(offset), limit: String(limit) }).toString()),
    async download(datasetId: string, revision: number) {
        const owner = useAppStore.getState().user?.id;
        const path = publicationPath(datasetId) + '/' + revision;
        await apiService.get<PipelinePublication>(path);
        const { user, accessToken } = useAppStore.getState();
        if (!owner || user?.id !== owner || !accessToken) throw new Error('SESSION_CHANGED');
        const response = await fetch(API_BASE_URL + path + '/download', {
            credentials: 'include',
            headers: { Authorization: 'Bearer ' + accessToken, 'X-Requested-With': 'XMLHttpRequest' },
        });
        if (!response.ok) throw new Error('DOWNLOAD_FAILED');
        const file = await response.blob();
        if (useAppStore.getState().user?.id !== owner) throw new Error('SESSION_CHANGED');
        const url = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'pipeline-' + revision + '.parquet';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1_000);
    },
};
