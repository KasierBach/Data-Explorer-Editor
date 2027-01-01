import { BadRequestException } from '@nestjs/common';
import { isUUID } from 'class-validator';

type SourceStep = { id: string; kind: 'source'; datasetId: string };
type FilterStep = {
  id: string;
  kind: 'filter';
  input: string;
  equals: boolean;
};
type UnaryStep = { id: string; input: string };
type ColumnProjection = { column: string; as: string };
type CastTarget = 'decimal' | 'integer' | 'date' | 'timestamp';
type Metric =
  | { op: 'count'; as: string }
  | { op: 'sum'; column: string; as: string };
type QualityRule =
  | { rule: 'minRows'; minimum: number }
  | { rule: 'notNull' | 'unique'; column: string };
type TransformStep = UnaryStep &
  (
    | { kind: 'select'; columns: ColumnProjection[] }
    | {
        kind: 'where';
        column: string;
        op: 'eq' | 'ne';
        value: string | number | boolean | null;
      }
    | {
        kind: 'cast';
        column: string;
        as: string;
        to: CastTarget;
        onError: 'fail' | 'drop';
      }
    | { kind: 'dedup'; key: string; orderBy: string }
    | {
        kind: 'join';
        right: string;
        leftKey: string;
        rightKey: string;
        mode: 'inner' | 'left';
        cardinality: 'one-to-one' | 'many-to-one' | 'one-to-many';
        columns: ColumnProjection[];
      }
    | { kind: 'aggregate'; groupBy: string[]; metrics: Metric[] }
    | ({ kind: 'quality' } & QualityRule)
  );
type OutputStep = {
  id: string;
  kind: 'output';
  input: string;
  datasetId: string;
};

export type PipelineStep = SourceStep | FilterStep | TransformStep | OutputStep;
export type PipelineIncremental = {
  sourceStepId: string;
  watermarkColumn: string;
  lookbackSeconds: number;
};
export type PipelineGraph = {
  format: 1;
  steps: PipelineStep[];
  incremental?: PipelineIncremental;
};
export const MAX_PIPELINE_ROWS = 100_000;
const maxLookbackSeconds = 7 * 24 * 60 * 60;

export function parsePipelineGraph(value: unknown): PipelineGraph {
  if (
    !isRecord(value) ||
    value.format !== 1 ||
    Object.keys(value).some(
      (key) => key !== 'format' && key !== 'steps' && key !== 'incremental',
    ) ||
    !Array.isArray(value.steps) ||
    value.steps.length > 24
  ) {
    throw new BadRequestException('Invalid pipeline graph format or size');
  }

  const steps = value.steps.map(parseStep);
  if (new Set(steps.map((step) => step.id)).size !== steps.length) {
    throw new BadRequestException('Pipeline step IDs must be unique');
  }
  if (steps.filter((step) => step.kind === 'output').length > 1) {
    throw new BadRequestException('Choose at most one pipeline output');
  }
  orderPipelineSteps(steps);

  if (value.incremental === undefined) return { format: 1, steps };
  const incremental = value.incremental;
  if (
    !isRecord(incremental) ||
    Object.keys(incremental).length !== 3 ||
    !isStepId(incremental.sourceStepId) ||
    !isColumn(incremental.watermarkColumn) ||
    typeof incremental.lookbackSeconds !== 'number' ||
    !Number.isSafeInteger(incremental.lookbackSeconds) ||
    incremental.lookbackSeconds < 0 ||
    incremental.lookbackSeconds > maxLookbackSeconds
  ) {
    throw new BadRequestException('Invalid incremental source configuration');
  }
  const output = steps.find((step) => step.kind === 'output');
  const inputs = output ? orderPipelineSteps(steps, output) : steps;
  if (
    !inputs.some(
      (step) => step.kind === 'source' && step.id === incremental.sourceStepId,
    )
  ) {
    throw new BadRequestException(
      'Choose an incremental source used by the pipeline output',
    );
  }
  return {
    format: 1,
    steps,
    incremental: {
      sourceStepId: incremental.sourceStepId,
      watermarkColumn: incremental.watermarkColumn,
      lookbackSeconds: incremental.lookbackSeconds,
    },
  };
}

export function orderPipelineSteps(
  steps: PipelineStep[],
  target?: PipelineStep,
): PipelineStep[] {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const visiting = new Set<string>();
  const ordered = new Map<string, PipelineStep>();
  function visit(step: PipelineStep) {
    if (ordered.has(step.id)) return;
    if (visiting.has(step.id)) {
      throw new BadRequestException('Pipeline steps cannot form a cycle');
    }
    visiting.add(step.id);
    if (step.kind !== 'source') {
      const inputs =
        step.kind === 'join' ? [step.input, step.right] : [step.input];
      for (const id of inputs) {
        const input = byId.get(id);
        if (!input || input.kind === 'output') {
          throw new BadRequestException(
            'Pipeline step input is missing or incompatible',
          );
        }
        visit(input);
      }
    }
    visiting.delete(step.id);
    ordered.set(step.id, step);
  }
  for (const step of target ? [target] : steps) visit(step);
  return [...ordered.values()];
}

export function resolveSourceStep(
  step: PipelineStep,
  byId: ReadonlyMap<string, PipelineStep>,
): SourceStep {
  const visited = new Set<string>();
  let current = step;
  while (current.kind !== 'source') {
    if (visited.has(current.id)) {
      throw new BadRequestException('Pipeline steps cannot form a cycle');
    }
    visited.add(current.id);
    const upstream = byId.get(current.input);
    if (!upstream || upstream.kind === 'output') {
      throw new BadRequestException(
        'Pipeline step input is missing or incompatible',
      );
    }
    current = upstream;
  }
  return current;
}

function parseStep(value: unknown): PipelineStep {
  if (!isRecord(value) || !isStepId(value.id)) {
    throw new BadRequestException('Invalid pipeline step ID');
  }
  const { id, kind, input, datasetId, equals } = value;
  if (
    kind === 'source' &&
    isDatasetId(datasetId) &&
    Object.keys(value).length === 3
  ) {
    return { id, kind, datasetId };
  }
  if (
    kind === 'filter' &&
    isStepId(input) &&
    typeof equals === 'boolean' &&
    Object.keys(value).length === 4
  ) {
    return { id, kind, input, equals };
  }
  if (
    kind === 'output' &&
    isStepId(input) &&
    isDatasetId(datasetId) &&
    Object.keys(value).length === 4
  ) {
    return { id, kind, input, datasetId };
  }
  if (isStepId(input)) {
    const transform = parseTransformStep(value, id, input);
    if (transform) return transform;
  }
  throw new BadRequestException('Invalid or unsupported pipeline step');
}

function parseTransformStep(
  data: Record<string, unknown>,
  id: string,
  input: string,
): TransformStep | undefined {
  const {
    kind,
    columns,
    column,
    as,
    op,
    value,
    to,
    onError,
    key,
    orderBy,
    right,
    leftKey,
    rightKey,
    mode,
    cardinality,
    groupBy,
    metrics,
    rule,
    minimum,
  } = data;
  const base = { id, input };
  const size = Object.keys(data).length;
  if (kind === 'select' && size === 4 && isProjection(columns)) {
    return { ...base, kind, columns };
  }
  if (
    kind === 'where' &&
    size === 6 &&
    isColumn(column) &&
    (op === 'eq' || op === 'ne') &&
    isScalar(value)
  ) {
    return { ...base, kind, column, op, value };
  }
  if (
    kind === 'cast' &&
    size === 7 &&
    isColumn(column) &&
    isColumn(as) &&
    (to === 'decimal' ||
      to === 'integer' ||
      to === 'date' ||
      to === 'timestamp') &&
    (onError === 'fail' || onError === 'drop')
  ) {
    return { ...base, kind, column, as, to, onError };
  }
  if (kind === 'dedup' && size === 5 && isColumn(key) && isColumn(orderBy)) {
    return { ...base, kind, key, orderBy };
  }
  if (
    kind === 'join' &&
    size === 9 &&
    isStepId(right) &&
    input !== right &&
    isColumn(leftKey) &&
    isColumn(rightKey) &&
    (mode === 'inner' || mode === 'left') &&
    (cardinality === 'one-to-one' ||
      cardinality === 'many-to-one' ||
      cardinality === 'one-to-many') &&
    isProjection(columns)
  ) {
    return {
      ...base,
      kind,
      right,
      leftKey,
      rightKey,
      mode,
      cardinality,
      columns,
    };
  }
  if (
    kind === 'aggregate' &&
    size === 5 &&
    isGroupColumns(groupBy) &&
    isMetrics(metrics) &&
    uniqueNames([...groupBy, ...metrics.map((metric) => metric.as)])
  ) {
    return { ...base, kind, groupBy, metrics };
  }
  if (kind === 'quality' && size === 5) {
    if (
      rule === 'minRows' &&
      typeof minimum === 'number' &&
      Number.isSafeInteger(minimum) &&
      minimum >= 0 &&
      minimum <= MAX_PIPELINE_ROWS
    ) {
      return { ...base, kind, rule, minimum };
    }
    if ((rule === 'notNull' || rule === 'unique') && isColumn(column)) {
      return { ...base, kind, rule, column };
    }
  }
}

function isColumn(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z_][a-z0-9_]{0,62}$/i.test(value);
}

function isProjection(value: unknown): value is ColumnProjection[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 24 &&
    value.every(
      (item: unknown) =>
        isRecord(item) &&
        Object.keys(item).length === 2 &&
        isColumn(item.column) &&
        isColumn(item.as),
    ) &&
    uniqueNames(value.map((item: ColumnProjection) => item.as))
  );
}

function isGroupColumns(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 8 && value.every(isColumn);
}

function isMetrics(value: unknown): value is Metric[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 8 &&
    value.every(
      (item: unknown) =>
        isRecord(item) &&
        isColumn(item.as) &&
        ((item.op === 'count' && Object.keys(item).length === 2) ||
          (item.op === 'sum' &&
            Object.keys(item).length === 3 &&
            isColumn(item.column))),
    )
  );
}

function uniqueNames(names: string[]) {
  return new Set(names.map((name) => name.toLowerCase())).size === names.length;
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    (typeof value === 'string' && value.length <= 256 && !value.includes('\0'))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStepId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value);
}

function isDatasetId(value: unknown): value is string {
  return typeof value === 'string' && isUUID(value, '4');
}
