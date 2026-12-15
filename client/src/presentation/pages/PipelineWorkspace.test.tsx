import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { apiService } from '@/core/services/api.service';
import type { PipelineDataset, PipelineDefinition, PipelineGraph, PipelineRun, PipelineSchedule } from '@/core/services/PipelineService';
import { useAppStore } from '@/core/services/store';
import { PipelineOutputDashboard } from './PipelineOutputDashboard';
import { SavedPipelinesWorkspace } from './SavedPipelinesWorkspace';

vi.mock('@/presentation/modules/Layout/Navbar', () => ({ Navbar: () => null }));

const owner = { id: 'fixture-owner', email: 'owner@example.test' };
const date = '2026-12-01T00:00:00Z';
const initialState = useAppStore.getInitialState();
const source: PipelineDataset = { id: 'orders', name: 'Sample orders', kind: 'SAMPLE_ORDERS', publishedRevision: 0 };
const products: PipelineDataset = { id: 'products', name: 'Products', kind: 'SAMPLE_PRODUCTS', publishedRevision: 0 };
const output: PipelineDataset = { id: 'report', name: 'Report output', kind: 'PARQUET_OUTPUT', publishedRevision: 0 };
const graph: PipelineGraph = {
    format: 1,
    steps: [
        { id: 'source', kind: 'source', datasetId: source.id },
        { id: 'output', kind: 'output', input: 'source', datasetId: output.id },
    ],
};
const pipeline: PipelineDefinition = { id: 'pipeline', name: 'Orders report', revision: 1, draft: graph, ownerId: owner.id };
const run: PipelineRun = {
    id: 'run', revision: 2, attempt: 1, retryOfId: null, status: 'QUEUED',
    createdAt: date, finishedAt: null, failedStepId: null, errorCode: null,
    candidatePrunedAt: null, publishedAt: null, manifest: null,
};
const schedule: PipelineSchedule = {
    revision: 1, generation: 3, timezone: 'UTC', localTime: '08:00', enabled: true,
    nextAt: date, lastSlotAt: null, lastOutcome: null,
};

function mount(page: ReactElement, url: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={[url]}>{page}</MemoryRouter>
        </QueryClientProvider>,
    );
}

function mockReads(routes: Record<string, unknown>) {
    return vi.spyOn(apiService, 'get').mockImplementation(async (path) => {
        if (!(path in routes)) throw new Error('Unexpected read at ' + path);
        return routes[path] as never;
    });
}

const savedUrl = '/pipelines?view=saved&pipeline=pipeline';
const modelReads = {
    '/pipelines': [pipeline],
    '/pipelines/datasets': [source, products, output],
    '/pipelines/pipeline': pipeline,
    '/pipelines/pipeline/runs': [],
};

beforeEach(() => {
    useAppStore.setState({ lang: 'en', user: owner });
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useAppStore.setState(initialState, true);
});

describe('saved Pipelines workspace', () => {
    it('registers the output and creates a graph wired to the two sample sources', async () => {
        mockReads({ ...modelReads, '/pipelines': [] });
        const post = vi.spyOn(apiService, 'post')
            .mockResolvedValueOnce(output)
            .mockResolvedValueOnce(pipeline);
        mount(<SavedPipelinesWorkspace />, '/pipelines?view=saved');
        fireEvent.change(screen.getByLabelText('Pipeline name'), { target: { value: '  Orders report  ' } });
        fireEvent.click(screen.getByRole('button', { name: 'Create from template' }));
        await screen.findByRole('heading', { name: 'Orders report' });
        expect(post).toHaveBeenNthCalledWith(1, '/pipelines/datasets', { name: 'Orders report', kind: 'PARQUET_OUTPUT' });
        expect(post).toHaveBeenNthCalledWith(2, '/pipelines', {
            name: 'Orders report',
            graph: expect.objectContaining({
                steps: expect.arrayContaining([
                    { id: 'orders', kind: 'source', datasetId: source.id },
                    { id: 'products', kind: 'source', datasetId: products.id },
                    { id: 'output', kind: 'output', input: 'quality', datasetId: output.id },
                ]),
            }),
        });
    });

    it('rejects a join without a second source and saves a valid edit before queuing', async () => {
        mockReads({ ...modelReads, '/pipelines/pipeline/versions/2': { revision: 2, graph } });
        const save = vi.spyOn(apiService, 'request').mockImplementation(async (_path, options) => {
            const draft = JSON.parse(String(options.body)).graph;
            return { ...pipeline, revision: 2, draft } as never;
        });
        const post = vi.spyOn(apiService, 'post').mockResolvedValueOnce({ revision: 2 }).mockResolvedValueOnce(run);
        mount(<SavedPipelinesWorkspace />, savedUrl);
        await screen.findByRole('heading', { name: 'Orders report' });
        const chooseStep = screen.getByRole('combobox', { name: 'New step' });
        const add = screen.getByRole('button', { name: 'Add step' });
        fireEvent.change(chooseStep, { target: { value: 'join' } });
        fireEvent.click(add);
        expect(screen.getByRole('alert')).toHaveTextContent('A join step requires a right data source.');
        expect(screen.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
        fireEvent.change(chooseStep, { target: { value: 'cast' } });
        fireEvent.click(add);
        expect(screen.getByText('Unsaved changes')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Save and run' }));
        await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
        const saved = JSON.parse(String(save.mock.calls[0]?.[1].body));
        const added = saved.graph.steps[1];
        expect(save.mock.calls[0]?.[0]).toBe('/pipelines/pipeline/draft');
        expect(saved).toMatchObject({ revision: 1, graph: { steps: [
            graph.steps[0],
            { kind: 'cast', input: 'source', to: 'decimal', onError: 'fail' },
            { ...graph.steps[1], input: added.id },
        ] } });
        expect(post).toHaveBeenNthCalledWith(1, '/pipelines/pipeline/versions', { revision: 2 });
        expect(post).toHaveBeenNthCalledWith(2, '/pipelines/pipeline/runs', {
            revision: 2, idempotencyKey: expect.any(String),
        });
        expect(screen.getByRole('button', { name: 'Runs' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('makes a saved pipeline read-only for a viewer who does not own it', async () => {
        useAppStore.setState({ user: { ...owner, id: 'other-viewer' } });
        mockReads(modelReads);
        mount(<SavedPipelinesWorkspace />, savedUrl);
        await screen.findByRole('heading', { name: 'Orders report' });
        expect(screen.getByRole('button', { name: 'Add step' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Run pipeline' })).toBeDisabled();
        expect(screen.queryByRole('button', { name: 'Schedule' })).not.toBeInTheDocument();
    });

    it('keeps the selected predicate value typed when a draft is saved', async () => {
        mockReads(modelReads);
        const put = vi.spyOn(apiService, 'request').mockResolvedValue({ ...pipeline, revision: 2 });
        mount(<SavedPipelinesWorkspace />, savedUrl);
        fireEvent.click(await screen.findByRole('button', { name: 'Add step' }));
        const settings = within(screen.getByRole('complementary', { name: 'Step settings' }));
        fireEvent.change(settings.getByLabelText('Filter column'), { target: { value: 'amount' } });
        fireEvent.change(settings.getByRole('combobox', { name: 'Predicate' }), { target: { value: 'ne' } });
        const valueType = settings.getByRole('combobox', { name: 'Value type' });
        fireEvent.change(valueType, { target: { value: 'null' } });
        expect(settings.queryByLabelText('Value', { exact: true })).not.toBeInTheDocument();
        fireEvent.change(valueType, { target: { value: 'string' } });
        fireEvent.change(settings.getByLabelText('Value', { exact: true }), { target: { value: '15' } });
        fireEvent.change(valueType, { target: { value: 'number' } });
        fireEvent.change(settings.getByLabelText('Value', { exact: true }), { target: { value: '25' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
        await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
        expect(JSON.parse(String(put.mock.calls[0]?.[1].body)).graph.steps[1]).toMatchObject({
            kind: 'where', column: 'amount', op: 'ne', value: 25,
        });
    });

    it('queues the previewed backfill range with the saved schedule generation', async () => {
        mockReads({
            ...modelReads,
            '/pipelines/pipeline/versions': [{ revision: 1, createdAt: date }],
            '/pipelines/pipeline/schedule': { schedule },
        });
        const plan = {
            revision: 1,
            intervals: [
                { start: date, end: '2026-12-02T00:00:00Z', action: 'create' },
                { start: '2026-12-02T00:00:00Z', end: '2026-12-03T00:00:00Z', action: 'skip' },
            ],
        };
        const post = vi.spyOn(apiService, 'post').mockResolvedValueOnce(plan).mockResolvedValueOnce({ runs: ['backfill-run'] });
        mount(<SavedPipelinesWorkspace />, savedUrl);
        fireEvent.click(await screen.findByRole('button', { name: 'Schedule' }));
        await screen.findByRole('heading', { name: 'Backfill' });
        fireEvent.change(screen.getByLabelText('From (UTC)'), { target: { value: '2026-12-01T00:00' } });
        fireEvent.change(screen.getByLabelText('Until (UTC)'), { target: { value: '2026-12-03T00:00' } });
        fireEvent.click(screen.getByRole('checkbox', { name: 'Include failed or cancelled slots' }));
        fireEvent.click(screen.getByRole('button', { name: 'Preview backfill' }));
        const request = { generation: 3, from: '2026-12-01T00:00:00.000Z', until: '2026-12-03T00:00:00.000Z', includeFailed: true };
        expect(post).toHaveBeenNthCalledWith(1, '/pipelines/pipeline/schedule/backfill/preview', request);
        expect(within(await screen.findByRole('list', { name: 'Planned backfill intervals' })).getAllByRole('listitem')).toHaveLength(2);
        fireEvent.click(screen.getByRole('button', { name: 'Queue backfill (1)' }));
        await waitFor(() => expect(post).toHaveBeenNthCalledWith(2, '/pipelines/pipeline/schedule/backfill', request));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Runs' })).toHaveAttribute('aria-pressed', 'true'));
    });

    it('pauses an existing schedule without changing its pinned version or generation', async () => {
        mockReads({
            ...modelReads,
            '/pipelines/pipeline/versions': [{ revision: 1, createdAt: date }],
            '/pipelines/pipeline/schedule': { schedule },
        });
        const put = vi.spyOn(apiService, 'request').mockResolvedValue({ ...schedule, generation: 4, enabled: false });
        mount(<SavedPipelinesWorkspace />, savedUrl);
        fireEvent.click(await screen.findByRole('button', { name: 'Schedule' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Pause schedule' }));
        expect(await screen.findByRole('button', { name: 'Resume schedule' })).toBeEnabled();
        const [path, options] = put.mock.calls[0]!;
        expect(path).toBe('/pipelines/pipeline/schedule');
        expect(options.method).toBe('PUT');
        expect(JSON.parse(String(options.body))).toEqual({
            generation: 3, revision: 1, timezone: 'UTC', localTime: '08:00', enabled: false,
        });
    });

    it('publishes a candidate and activates an older revision only through the explicit action', async () => {
        const preview = {
            columns: [{ name: 'total', type: 'decimal' }],
            scope: 'sample', rows: [['10.50']], totalRows: 1,
        };
        mockReads({
            ...modelReads,
            '/pipelines/datasets': [source, { ...output, kind: 'POSTGRES_OUTPUT', publishedRevision: 2, activePublicationRevision: 2 }],
            '/pipelines/pipeline/runs': [{
                ...run, status: 'SUCCEEDED', trigger: 'SCHEDULE', intervalStart: date, intervalEnd: '2026-12-02T00:00:00Z',
                manifest: { rows: 1, bytes: 32, steps: [{ id: 'output', inputRows: 1, outputRows: 1, elapsedMs: 4 }] },
            }],
            '/pipelines/pipeline/versions/2': { revision: 2, graph },
            '/pipelines/pipeline/runs/run/steps/output/preview': preview,
            '/pipelines/datasets/report/publications/1/preview': { ...preview, rows: [['5.25']] },
        });
        const post = vi.spyOn(apiService, 'post').mockResolvedValue({ revision: 3 });
        mount(<SavedPipelinesWorkspace />, savedUrl + '&run=run');
        expect(await screen.findByRole('table', { name: 'Steps in the executed version' })).toBeVisible();
        expect(await screen.findByText('10.50')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Publish output' }));
        await waitFor(() => expect(post).toHaveBeenNthCalledWith(1, '/pipelines/pipeline/runs/run/publish', { expectedRevision: 2 }));
        const revision = screen.getByRole('spinbutton', { name: 'Published version' });
        fireEvent.change(revision, { target: { value: '1' } });
        fireEvent.click(screen.getByRole('button', { name: 'View published output' }));
        expect(await screen.findByText('5.25')).toBeVisible();
        expect(screen.getByRole('link', { name: 'Open dashboard' })).toHaveAttribute('href', '/pipelines?view=dashboard&dataset=report&revision=1&pipeline=pipeline');
        expect(post).toHaveBeenCalledTimes(1);
        const activate = screen.getByRole('button', { name: 'Make this the active publication' });
        await waitFor(() => expect(activate).toBeEnabled());
        fireEvent.click(activate);
        await waitFor(() => expect(post).toHaveBeenNthCalledWith(2, '/pipelines/datasets/report/publications/1/activate', { expectedRevision: 2 }));
    });
});

describe('published PostgreSQL output', () => {
    const path = '/pipelines/datasets/report/publications/2/rows?offset=';
    const page = {
        datasetId: 'report', name: 'Orders report', revision: 2, publishedAt: date,
        columns: [{ name: 'total', type: 'decimal' }], rows: [[null], [''], ['90071992547409.93']],
        totalRows: 26, offset: 0, limit: 25, cellTextLimit: 200,
    };

    it('keeps the pinned revision on page changes and preserves exact cell text', async () => {
        const get = mockReads({
            [path + '0&limit=25']: page,
            [path + '25&limit=25']: { ...page, offset: 25, rows: [['42.00']] },
        });
        mount(<PipelineOutputDashboard />, '/pipelines/output?dataset=report&revision=2&pipeline=pipeline&offset=-1');
        const table = await screen.findByRole('table', { name: 'Published PostgreSQL data' });
        expect(within(table).getByText('NULL')).toBeVisible();
        expect(within(table).getByText('Empty string')).toBeVisible();
        expect(within(table).getByText('90071992547409.93')).toBeVisible();
        expect(screen.getByRole('link', { name: 'Back to Pipelines' })).toHaveAttribute('href', savedUrl);
        expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Next' }));
        expect(await screen.findByText('42.00')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
        expect(await screen.findByText('90071992547409.93')).toBeVisible();
        expect(get).toHaveBeenCalledWith(path + '25&limit=25');
    });

    it('recovers from a read error and tells the viewer when the page is empty', async () => {
        const get = vi.spyOn(apiService, 'get')
            .mockRejectedValueOnce(new Error('Unavailable'))
            .mockResolvedValueOnce({ ...page, rows: [], totalRows: 0 });
        mount(<PipelineOutputDashboard />, '/pipelines/output?dataset=report&revision=2');
        expect(await screen.findByRole('alert')).toHaveTextContent('The publication could not be opened.');
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(await screen.findByText('There are no rows on this page.')).toBeVisible();
        expect(get).toHaveBeenCalledTimes(2);
    });

    it('does not request data for an invalid publication revision', () => {
        const get = mockReads({});
        mount(<PipelineOutputDashboard />, '/pipelines/output?dataset=report&revision=0');
        expect(screen.getByRole('alert')).toHaveTextContent('The publication could not be opened.');
        expect(get).not.toHaveBeenCalled();
    });
});
