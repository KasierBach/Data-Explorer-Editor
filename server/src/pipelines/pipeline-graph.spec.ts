import { BadRequestException } from '@nestjs/common';
import {
  orderPipelineSteps,
  parsePipelineGraph,
  resolveSourceStep,
} from './pipeline-graph';

const source = {
  id: 'orders',
  kind: 'source',
  datasetId: '00000000-0000-4000-8000-000000000001',
};
const filter = {
  id: 'no-cancelled',
  kind: 'filter',
  input: 'orders',
  equals: false,
};
const output = {
  id: 'result',
  kind: 'output',
  input: 'no-cancelled',
  datasetId: '00000000-0000-4000-8000-000000000002',
};

describe('pipeline graph contract', () => {
  it('accepts an incomplete draft and resolves an output across out-of-order nodes', () => {
    expect(parsePipelineGraph({ format: 1, steps: [] })).toEqual({
      format: 1,
      steps: [],
    });
    const graph = parsePipelineGraph({
      format: 1,
      steps: [output, filter, source],
    });
    const byId = new Map(graph.steps.map((step) => [step.id, step]));
    expect(resolveSourceStep(graph.steps[0], byId)).toEqual(source);
  });

  it.each([
    ['duplicate ID', [source, source]],
    ['missing dependency', [filter, output]],
    [
      'incompatible dependency',
      [source, output, { ...filter, input: 'result' }],
    ],
    [
      'cycle',
      [
        { ...filter, input: 'other' },
        { ...filter, id: 'other', input: filter.id },
      ],
    ],
    ['two outputs', [source, filter, output, { ...output, id: 'another' }]],
    ['raw path', [{ ...source, path: 'orders.parquet' }]],
    ['invalid dataset ID', [{ ...source, datasetId: '../orders' }]],
    ['wrong filter value', [source, { ...filter, equals: 'false' }]],
    [
      'too many steps',
      Array.from({ length: 25 }, (_, i) => ({ ...source, id: `source-${i}` })),
    ],
  ])('rejects %s', (_label, steps) => {
    expect(() => parsePipelineGraph({ format: 1, steps })).toThrow(
      BadRequestException,
    );
  });

  it('rejects unsupported versions and unexpected graph fields', () => {
    expect(() => parsePipelineGraph({ format: 2, steps: [source] })).toThrow(
      BadRequestException,
    );
    expect(() =>
      parsePipelineGraph({ format: 1, steps: [], engine: 'duckdb' }),
    ).toThrow(BadRequestException);
  });

  it('keeps the incremental settings on the version while preserving the full batch default', () => {
    const graph = { format: 1, steps: [source, filter, output] };
    const incremental = {
      sourceStepId: 'orders',
      watermarkColumn: 'updated_at',
      lookbackSeconds: 86_400,
    };
    expect(parsePipelineGraph(graph)).toEqual(graph);
    expect(parsePipelineGraph({ ...graph, incremental })).toEqual({
      ...graph,
      incremental,
    });
  });

  it.each([
    { sourceStepId: 'other-source' },
    { sourceStepId: 'no-cancelled' },
    { watermarkColumn: 'updated_at.desc' },
    { lookbackSeconds: -1 },
    { lookbackSeconds: 604_801 },
    { lookbackSeconds: 1.5 },
    { lookbackSeconds: '86400' },
    { unexpected: true },
  ])('rejects an invalid incremental configuration %j', (change) => {
    const incremental = {
      sourceStepId: 'orders',
      watermarkColumn: 'updated_at',
      lookbackSeconds: 86_400,
      ...change,
    };
    expect(() =>
      parsePipelineGraph({
        format: 1,
        steps: [source, { ...source, id: 'other-source' }, filter, output],
        incremental,
      }),
    ).toThrow(BadRequestException);
  });

  it('orders both inputs of a join and excludes branches outside the selected output', () => {
    const products = { ...source, id: 'products' };
    const join = {
      id: 'joined',
      kind: 'join',
      input: 'orders',
      right: 'products',
      leftKey: 'product_id',
      rightKey: 'product_id',
      mode: 'left',
      cardinality: 'many-to-one',
      columns: [{ column: 'name', as: 'product' }],
    };
    const graph = parsePipelineGraph({
      format: 1,
      steps: [{ ...output, input: 'joined' }, filter, join, products, source],
    });
    expect(
      orderPipelineSteps(graph.steps, graph.steps[0]).map((step) => step.id),
    ).toEqual(['orders', 'products', 'joined', 'result']);
    expect(() =>
      parsePipelineGraph({
        format: 1,
        steps: [
          source,
          { ...join, right: 'cycle' },
          { ...filter, id: 'cycle', input: 'joined' },
        ],
      }),
    ).toThrow(/cycle/);
  });

  it.each([
    {
      id: 'bad',
      kind: 'where',
      input: 'orders',
      column: 'id;SELECT',
      op: 'eq',
      value: 1,
    },
    {
      id: 'bad',
      kind: 'select',
      input: 'orders',
      columns: [
        { column: 'amount', as: 'a' },
        { column: 'order_id', as: 'A' },
      ],
    },
    {
      id: 'bad',
      kind: 'aggregate',
      input: 'orders',
      groupBy: ['amount'],
      metrics: [{ op: 'sum', column: 'amount', as: 'amount' }],
    },
    {
      id: 'bad',
      kind: 'cast',
      input: 'orders',
      column: 'amount',
      as: 'value',
      to: 'DOUBLE',
      onError: 'fail',
    },
    {
      id: 'bad',
      kind: 'quality',
      input: 'orders',
      rule: 'minRows',
      minimum: 100_001,
    },
  ])('rejects unsupported transform config %#', (step) => {
    expect(() =>
      parsePipelineGraph({ format: 1, steps: [source, step] }),
    ).toThrow(BadRequestException);
  });
});
