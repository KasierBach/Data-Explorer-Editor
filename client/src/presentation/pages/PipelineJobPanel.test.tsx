import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { PipelineDefinition, PipelineRun } from '@/core/services/PipelineService';
import { PipelineJobPanel } from './PipelineJobPanel';

const pipeline: PipelineDefinition = {
    id: 't11-pipeline',
    name: 'T11 fixture',
    revision: 1,
    draft: { format: 1, steps: [] },
    ownerId: 'fixture-user',
};

afterEach(cleanup);

it.each([
    ['SOURCE_TIMEOUT', 'vi', 'Quá thời gian đọc từ PostgreSQL nguồn.'],
    ['SOURCE_TIMEOUT', 'en', 'The PostgreSQL source read timed out.'],
    ['ARTIFACT_STORAGE_FULL', 'vi', 'Vùng lưu tạm của worker đã hết dung lượng.'],
    ['ARTIFACT_STORAGE_FULL', 'en', 'The worker ran out of temporary storage.'],
])('shows the %s failure in %s', (errorCode, locale, message) => {
    const run: PipelineRun = {
        id: 't11-run',
        revision: 1,
        attempt: 1,
        retryOfId: null,
        status: 'FAILED',
        createdAt: '2026-12-15T00:00:00Z',
        finishedAt: '2026-12-15T00:00:30Z',
        failedStepId: null,
        errorCode,
        candidatePrunedAt: null,
        publishedAt: null,
        manifest: null,
    };
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    client.setQueryData(['pipelines', pipeline.ownerId, pipeline.id, 'version', 1], { graph: pipeline.draft });
    const noop = () => undefined;
    render(
        <QueryClientProvider client={client}>
            <PipelineJobPanel
                pipeline={pipeline}
                datasets={[]}
                run={run}
                viewer={pipeline.ownerId}
                writable={false}
                busy={false}
                onCancel={noop}
                onRetry={noop}
                onPublish={noop}
                onDownload={noop}
                onActivate={noop}
                tr={(vi, en) => locale === 'vi' ? vi : en}
            />
        </QueryClientProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent(message);
});
