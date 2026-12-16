import { describe, expect, it } from 'vitest';
import type { PipelineDataset, PipelineGraph } from '@/core/services/PipelineService';
import { initialPipeline, initialPostgresPipeline, insertPipelineStep, normalizedDraft, removePipelineStep } from './pipelineGraphEditor';

const orders: PipelineDataset = { id: 'orders', name: 'Orders', kind: 'SAMPLE_ORDERS', publishedRevision: 0 };
const products: PipelineDataset = { id: 'products', name: 'Products', kind: 'SAMPLE_PRODUCTS', publishedRevision: 0 };
const target: PipelineDataset = { id: 'target', name: 'Analytics', kind: 'POSTGRES_OUTPUT', publishedRevision: 0 };
const source: PipelineDataset = { ...orders, id: 'postgres-orders', kind: 'POSTGRES_SOURCE' };

describe('pipeline graph editing', () => {
    it('builds a direct PostgreSQL graph and uses a column predicate in the join template', () => {
        expect(initialPostgresPipeline(source, target).steps).toEqual([
            { id: 'source', kind: 'source', datasetId: source.id },
            { id: 'output', kind: 'output', input: 'source', datasetId: target.id },
        ]);
        const joined = initialPostgresPipeline(source, target, products);
        expect(joined.steps).toContainEqual({ id: 'orders', kind: 'source', datasetId: source.id });
        expect(joined.steps).toContainEqual({ id: 'valid', kind: 'where', input: 'orders', column: 'cancelled', op: 'eq', value: false });
        expect(joined.steps).toContainEqual(expect.objectContaining({ id: 'joined', input: 'valid', right: 'products' }));
        expect(() => initialPipeline([orders, target])).toThrow('DATASETS_UNAVAILABLE');
    });

    it('inserts a new join before the output while retaining the original graph', () => {
        const graph = initialPipeline([orders, products, target]);
        const result = insertPipelineStep(graph, 'join');
        expect(result?.added).toMatchObject({ input: 'quality', right: 'products', mode: 'left', cardinality: 'many-to-one' });
        expect(result?.graph.steps.at(-1)).toMatchObject({ kind: 'output', input: result?.added.id });
        expect(graph.steps.at(-1)).toMatchObject({ input: 'quality' });
        expect(insertPipelineStep({ format: 1, steps: [] }, 'where')).toBeNull();
    });

    it('rewires both sides of a join when a step is removed and protects source/output nodes', () => {
        const graph: PipelineGraph = {
            format: 1,
            steps: [
                { id: 'orders', datasetId: orders.id, kind: 'source' },
                { id: 'products', datasetId: products.id, kind: 'source' },
                { id: 'valid', input: 'orders', kind: 'filter', equals: false },
                { id: 'left', input: 'valid', kind: 'join', right: 'products', leftKey: 'pid', rightKey: 'pid', mode: 'left', cardinality: 'many-to-one', columns: [] },
                { id: 'right', input: 'products', kind: 'join', right: 'valid', leftKey: 'pid', rightKey: 'pid', mode: 'left', cardinality: 'many-to-one', columns: [] },
                { id: 'output', input: 'left', kind: 'output', datasetId: target.id },
            ],
        };
        const updated = removePipelineStep(graph, 'valid');
        expect(updated.steps).toHaveLength(5);
        expect(updated.steps).toContainEqual(expect.objectContaining({ id: 'left', input: 'orders', right: 'products' }));
        expect(updated.steps).toContainEqual(expect.objectContaining({ id: 'right', input: 'products', right: 'orders' }));
        for (const id of ['orders', 'output', 'missing']) expect(removePipelineStep(graph, id)).toBe(graph);
    });

    it('trims aggregate keys when saving without changing the on-screen draft', () => {
        const graph: PipelineGraph = {
            format: 1,
            steps: [{ id: 'summary', input: 'orders', kind: 'aggregate', groupBy: [' channel ', ' ', 'date'], metrics: [] }],
        };
        expect(normalizedDraft(graph).steps[0]).toMatchObject({ groupBy: ['channel', 'date'] });
        expect(graph.steps[0]).toMatchObject({ groupBy: [' channel ', ' ', 'date'] });
    });
});
