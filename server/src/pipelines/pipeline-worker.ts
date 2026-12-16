import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, realpath, rm, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import {
  PipelineDatasetKind,
  PipelineRun,
  PipelineRunStatus,
  PipelineRunTrigger,
} from '@prisma/client';
import { isUUID } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import {
  MAX_PIPELINE_ROWS,
  orderPipelineSteps,
  PipelineStep,
} from './pipeline-graph';
import {
  lockPipelineRunAdmission,
  PIPELINE_EXECUTION_LIMIT,
  PIPELINE_WORKSPACE_EXECUTION_LIMIT,
  pipelineRunWorkspace,
} from './pipeline-runs.service';
import { PipelinesService } from './pipelines.service';
import type {
  PipelinePostgresBindings,
  PipelinePostgresTargetBinding,
} from './pipeline-postgres-bindings';
import {
  PipelinePostgresSourceError,
  stagePipelinePostgresSource,
} from './pipeline-postgres-source';
import { writePipelinePostgresCandidate } from './pipeline-postgres-target';
import { openVerifiedArtifact } from './pipeline-artifact';
import { readPipelineCheckpoint, SOURCE_SNAPSHOT } from './pipeline-checkpoint';
import type { PipelinePostgresCursor } from './pipeline-postgres-source';

const CANDIDATE = 'candidate.parquet';
const POSTGRES_ROWS = 'postgres-output.jsonl';
const MAX_BYTES = 16 * 1024 * 1024;
const LEASE_MS = 45_000;
const CANDIDATE_RETENTION_MS = 24 * 60 * 60_000;
export const PIPELINE_EXECUTING = [
  PipelineRunStatus.RUNNING,
  PipelineRunStatus.CANCEL_REQUESTED,
];
const SAMPLE_FILES = {
  [PipelineDatasetKind.SAMPLE_ORDERS]: 'orders.parquet',
  [PipelineDatasetKind.SAMPLE_PRODUCTS]: 'products.parquet',
};

type NativeInput = {
  files: Record<string, string>;
  datasets: Record<string, string>;
  inputColumns?: Record<string, { name: string; type: string }[]>;
  postgresOutput?: boolean;
  incremental?: {
    kind: string;
    stepId: string;
    primaryKey: string[];
    baseline?: string;
  };
  steps: PipelineStep[];
  maxRows: number;
  destination: string;
  deadline: number;
};

type PreparedInput = {
  native: NativeInput;
  organizationId: string | null;
  postgresTarget?: PipelinePostgresTargetBinding;
  stagedSources: string[];
  checkpoint?: {
    baseRunId: string | null;
    cursor: PipelinePostgresCursor | null;
  };
};

type CandidateStats = {
  rows: number;
  bytes: number;
  sources: { kind: string; rows: number }[];
  steps?: StepStats[];
  schema?: { name: string; type: string }[];
};

type StepStats = {
  id: string;
  inputRows: number | null;
  outputRows: number;
  elapsedMs: number;
  rejectedRows?: number;
  matchedRows?: number;
  unmatchedRows?: number;
  matchedPairs?: number;
  rightRows?: number;
};

const stepErrorCodes = [
  'SCHEMA_MISMATCH',
  'MISSING_KEY',
  'DUPLICATE_KEY',
  'PARSE_FAILED',
  'QUALITY_FAILED',
  'ROW_LIMIT',
  'DUCKDB_FAILED',
] as const;

type EngineResult = CandidateStats | { errorCode: string; stepId: string };

export class PipelineBatchWorker {
  private nextPruneAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly pipelines: PipelinesService,
    private readonly sampleDir: string,
    private readonly runRoot: string,
    private readonly nativeEntry: string,
    private readonly postgresBindings?: () => Promise<PipelinePostgresBindings>,
  ) {}

  async process(runId: string) {
    if (!isUUID(runId, '4')) throw new Error('Unexpected pipeline job ID');
    const run = await this.claim(runId);
    if (!run) return;

    const jobDir = join(this.runRoot, runId);
    let ownsDirectory = false;
    let committing = false;
    let failure = 'WORKER_FAILED';
    let failedStepId: string | undefined;
    try {
      failure = 'ARTIFACT_UNAVAILABLE';
      await mkdir(jobDir);
      ownsDirectory = true;
      failure = 'INPUT_UNAVAILABLE';
      const input = await this.prepareInput(run, jobDir);
      const fingerprint = await inputFingerprint(
        input.native.files,
        input.checkpoint?.baseRunId,
      );
      if (run.inputFingerprint && run.inputFingerprint !== fingerprint) {
        failure = 'INPUT_CHANGED';
        throw new Error('Pipeline input changed between attempts');
      }
      failure = 'RUN_NO_LONGER_ELIGIBLE';
      const snapshot = await this.prisma.pipelineRun.updateMany({
        where: {
          id: runId,
          status: PipelineRunStatus.RUNNING,
          deadlineAt: { gt: new Date() },
        },
        data: { inputFingerprint: fingerprint },
      });
      if (!snapshot.count)
        throw new Error('Pipeline run lost its execution lease');
      failure = 'DUCKDB_FAILED';
      const output = await this.runEngine(runId, input.native);
      if ('errorCode' in output) {
        failure = output.errorCode;
        failedStepId = output.stepId;
        throw new Error('Pipeline step did not complete');
      }
      const file = await lstat(input.native.destination);
      if (
        !file.isFile() ||
        file.isSymbolicLink() ||
        file.size !== output.bytes ||
        file.size > MAX_BYTES
      ) {
        throw new Error(
          'Pipeline candidate is invalid or exceeds the byte limit',
        );
      }
      const sha256 = createHash('sha256');
      for await (const chunk of createReadStream(input.native.destination))
        sha256.update(chunk);
      const artifactSha256 = sha256.digest('hex');
      const candidate = await open(input.native.destination, 'r+');
      try {
        await candidate.sync();
      } finally {
        await candidate.close();
      }
      let incrementalCandidate;
      if (input.checkpoint && input.native.incremental) {
        failure = 'SOURCE_SNAPSHOT_UNAVAILABLE';
        const location = join(jobDir, SOURCE_SNAPSHOT);
        const info = await lstat(location);
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          !info.size ||
          info.size > MAX_BYTES
        ) {
          throw new Error(
            'The merged source snapshot exceeds the byte limit or is unavailable.',
          );
        }
        const handle = await open(location, 'r+');
        const hash = createHash('sha256');
        try {
          for await (const chunk of handle.createReadStream({
            autoClose: false,
          }))
            hash.update(chunk);
          await handle.sync();
        } finally {
          await handle.close();
        }
        incrementalCandidate = {
          baseRunId: input.checkpoint.baseRunId,
          sourceStepId: input.native.incremental.stepId,
          snapshot: {
            artifact: SOURCE_SNAPSHOT,
            sha256: hash.digest('hex'),
            bytes: info.size,
            cursor: input.checkpoint.cursor,
          },
        };
      }
      let postgres:
        | {
            table: string;
            database: string;
            schema: string;
            rows: number;
            sha256: string;
          }
        | undefined;
      if (input.postgresTarget) {
        failure = 'POSTGRES_TARGET_FAILED';
        const binder = await this.postgresBindings?.();
        if (!binder || !output.schema)
          throw new Error('PostgreSQL output bindings are unavailable');
        const workspace = {
          actorId: run.requestedBy,
          organizationId: input.organizationId,
        };
        const pool = await binder.openTarget(workspace, input.postgresTarget);
        const { database, schema } = input.postgresTarget;
        const rowsPath = join(jobDir, POSTGRES_ROWS);
        const rows = await lstat(rowsPath);
        if (!rows.isFile() || rows.isSymbolicLink() || rows.size > MAX_BYTES) {
          throw new Error('Invalid PostgreSQL output snapshot');
        }
        const receipt = await writePipelinePostgresCandidate(
          pool,
          { database, schema, metadataDatabase: binder.metadataDatabase() },
          {
            runId,
            sha256: artifactSha256,
            expectedRows: output.rows,
            columns: output.schema,
          },
          readPostgresRows(rowsPath, () => this.requireRunning(runId)),
          input.native.deadline,
        );
        postgres = { ...receipt, database, schema };
        await unlink(rowsPath);
      }
      for (const staged of input.stagedSources) await unlink(staged);
      failure = 'RUN_NO_LONGER_ELIGIBLE';
      committing = true;
      const completed = await this.prisma.$transaction(async (tx) => {
        await this.pipelines.resolveRunnableVersion(
          tx,
          run.requestedBy,
          run.pipelineId,
          run.revision,
        );
        const finishedAt = new Date();
        return tx.pipelineRun.updateMany({
          where: {
            id: runId,
            status: PipelineRunStatus.RUNNING,
            deadlineAt: { gt: finishedAt },
          },
          data: {
            status: PipelineRunStatus.SUCCEEDED,
            finishedAt,
            candidateExpiresAt: new Date(+finishedAt + CANDIDATE_RETENTION_MS),
            ...(incrementalCandidate ? { incrementalCandidate } : {}),
            manifest: {
              ...output,
              sha256: artifactSha256,
              artifact: CANDIDATE,
              ...(postgres ? { postgres } : {}),
            },
          },
        });
      });
      if (completed.count) return;
    } catch (error) {
      if (error instanceof PipelinePostgresSourceError) {
        failure = error.code;
      } else if (
        error instanceof Error &&
        (error as NodeJS.ErrnoException).code === 'ENOSPC'
      ) {
        failure = 'ARTIFACT_STORAGE_FULL';
      }
      if (committing) {
        // Preserve the candidate if the database committed before the connection failed.
        const current = await this.prisma.pipelineRun.findUnique({
          where: { id: runId },
          select: { status: true },
        });
        if (current?.status === PipelineRunStatus.SUCCEEDED) return;
      }
    }

    if (ownsDirectory && !(await this.removeRunDirectory(runId))) {
      await this.fail(runId, 'CLEANUP_FAILED');
      return;
    }
    const cancelled = await this.prisma.pipelineRun.updateMany({
      where: { id: runId, status: PipelineRunStatus.CANCEL_REQUESTED },
      data: { status: PipelineRunStatus.CANCELLED, finishedAt: new Date() },
    });
    if (!cancelled.count) await this.fail(runId, failure, failedStepId);
  }

  private claim(runId: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockPipelineRunAdmission(tx);
      const pending = await tx.pipelineRun.findUnique({
        where: { id: runId },
        include: {
          version: {
            select: {
              pipeline: { select: { ownerId: true, organizationId: true } },
            },
          },
        },
      });
      if (pending?.status !== PipelineRunStatus.QUEUED) return null;
      const status = { in: PIPELINE_EXECUTING };
      if (
        (await tx.pipelineRun.count({ where: { status } })) >=
        PIPELINE_EXECUTION_LIMIT
      )
        return null;
      const { ownerId, organizationId } = pending.version.pipeline;
      const scoped = await tx.pipelineRun.count({
        where: { status, ...pipelineRunWorkspace(ownerId, organizationId) },
      });
      if (scoped >= PIPELINE_WORKSPACE_EXECUTION_LIMIT) return null;
      const startedAt = new Date();
      const deadlineAt = new Date(+startedAt + LEASE_MS);
      const claim = await tx.pipelineRun.updateMany({
        where: { id: runId, status: PipelineRunStatus.QUEUED },
        data: { status: PipelineRunStatus.RUNNING, startedAt, deadlineAt },
      });
      return claim.count ? { ...pending, startedAt, deadlineAt } : null;
    });
  }

  async reapExpired() {
    // Native jobs have a shorter hard deadline than the database lease.
    const expired = await this.prisma.pipelineRun.findMany({
      where: {
        status: {
          in: PIPELINE_EXECUTING,
        },
        deadlineAt: { lt: new Date() },
      },
      select: { id: true, status: true },
      take: 16,
    });
    for (const run of expired) {
      const removed = await this.removeRunDirectory(run.id);
      if (removed && run.status === PipelineRunStatus.CANCEL_REQUESTED) {
        await this.prisma.pipelineRun.updateMany({
          where: { id: run.id, status: PipelineRunStatus.CANCEL_REQUESTED },
          data: { status: PipelineRunStatus.CANCELLED, finishedAt: new Date() },
        });
        continue;
      }
      await this.fail(run.id, removed ? 'WORKER_TIMEOUT' : 'CLEANUP_FAILED');
    }
  }

  async pruneExpiredCandidates(now = new Date()) {
    if (+now < this.nextPruneAt) return;
    this.nextPruneAt = +now + 60_000;
    const eligible = {
      status: PipelineRunStatus.SUCCEEDED,
      candidateExpiresAt: { lte: now },
      candidatePrunedAt: null,
      publishedAt: null,
    };
    const candidates = await this.prisma.pipelineRun.findMany({
      where: eligible,
      take: 8,
      orderBy: { candidateExpiresAt: 'asc' },
      select: { id: true },
    });
    for (const { id } of candidates) {
      await this.prisma.$transaction(async (tx) => {
        const claim = await tx.pipelineRun.updateMany({
          where: { id, ...eligible },
          data: { candidatePrunedAt: now },
        });
        if (claim.count && !(await this.removeRunDirectory(id))) {
          throw new Error('Expired pipeline candidate could not be removed');
        }
      });
    }
  }

  private async prepareInput(
    run: PipelineRun,
    jobDir: string,
  ): Promise<PreparedInput> {
    const { graph, datasetKinds, postgresBindings, organizationId } =
      await this.pipelines.resolveRunnableVersion(
        this.prisma,
        run.requestedBy,
        run.pipelineId,
        run.revision,
      );
    const output = graph.steps.find((step) => step.kind === 'output');
    if (!output) throw new Error('Missing pipeline output');
    const steps = orderPipelineSteps(graph.steps, output);
    const deadline = (run.deadlineAt?.getTime() ?? 0) - 1_000;
    if (Date.now() >= deadline)
      throw new Error('Pipeline deadline expired before compute');

    const files: Record<string, string> = {};
    const datasets: Record<string, string> = {};
    const inputColumns: NonNullable<NativeInput['inputColumns']> = {};
    const stagedSources: string[] = [];
    const backfill = run.trigger === PipelineRunTrigger.BACKFILL;
    if (
      backfill &&
      (!graph.incremental || !run.intervalStart || !run.intervalEnd)
    ) {
      throw new Error(
        'Backfill requires an incremental source and a data interval.',
      );
    }
    const window = run.intervalEnd
      ? {
          start: backfill ? (run.intervalStart ?? undefined) : undefined,
          end: run.intervalEnd,
        }
      : undefined;
    const incrementalStep = graph.incremental
      ? steps.find(
          (step) =>
            step.kind === 'source' &&
            step.id === graph.incremental?.sourceStepId,
        )
      : undefined;
    let incremental: NativeInput['incremental'];
    let checkpoint: PreparedInput['checkpoint'];
    const workspace = { actorId: run.requestedBy, organizationId };
    for (const [datasetId, kind] of datasetKinds) {
      if (
        kind === PipelineDatasetKind.PARQUET_OUTPUT ||
        kind === PipelineDatasetKind.POSTGRES_OUTPUT
      )
        continue;
      if (kind === PipelineDatasetKind.POSTGRES_SOURCE) {
        if (
          !steps.some(
            (step) => step.kind === 'source' && step.datasetId === datasetId,
          )
        )
          continue;
        const binding = postgresBindings?.get(datasetId);
        const binder = await this.postgresBindings?.();
        if (
          !binder ||
          !binding ||
          !('sourceSchema' in binding) ||
          !isUUID(datasetId, '4')
        ) {
          throw new Error('The PostgreSQL source binding is unavailable');
        }
        const pool = await binder.openSource(workspace, binding);
        const path = join(jobDir, datasetId + '.jsonl');
        const config =
          incrementalStep?.kind === 'source' &&
          incrementalStep.datasetId === datasetId
            ? graph.incremental
            : undefined;
        const previous =
          config && !backfill
            ? await this.prisma.pipelineCheckpoint.findUnique({
                where: {
                  pipelineId_revision: {
                    pipelineId: run.pipelineId,
                    revision: run.revision,
                  },
                },
              })
            : null;
        const base = previous
          ? readPipelineCheckpoint(previous.snapshot)
          : null;
        let baseline: string | undefined;
        if (previous && base) {
          const verified = await openVerifiedArtifact(
            dirname(this.runRoot),
            previous.runId,
            base,
            SOURCE_SNAPSHOT,
          );
          baseline = join(jobDir, 'source-baseline.parquet');
          try {
            await pipeline(
              verified.handle.createReadStream({ autoClose: false }),
              createWriteStream(baseline, { flags: 'wx' }),
            );
          } finally {
            await verified.handle.close();
          }
          stagedSources.push(baseline);
        }
        const staged = await stagePipelinePostgresSource(
          pool,
          binding,
          binding.sourceSchema,
          path,
          {
            deadline,
            maxRows: MAX_PIPELINE_ROWS,
            maxBytes: MAX_BYTES,
            checkActive: () => this.requireRunning(run.id),
            ...(config
              ? {
                  incremental: {
                    ...config,
                    cursor: base?.cursor ?? null,
                    window,
                  },
                }
              : {}),
          },
        );
        files[datasetId] = path;
        datasets[datasetId] = datasetId;
        inputColumns[datasetId] = staged.columns;
        if (config && !backfill) {
          if (staged.cursor === undefined)
            throw new Error('Incremental source cursor is unavailable');
          incremental = {
            kind: datasetId,
            stepId: config.sourceStepId,
            primaryKey: binding.sourceSchema.primaryKey,
            baseline,
          };
          checkpoint = {
            baseRunId: previous?.runId ?? null,
            cursor: staged.cursor,
          };
        }
        stagedSources.push(path);
        continue;
      }
      datasets[datasetId] = kind;
      if (files[kind]) continue;
      const file = join(this.sampleDir, SAMPLE_FILES[kind]);
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) {
        throw new Error('Input is outside the supported local file scope');
      }
      files[kind] = await realpath(file);
      const fromSampleDir = relative(this.sampleDir, files[kind]);
      if (
        isAbsolute(fromSampleDir) ||
        fromSampleDir.startsWith('..' + sep) ||
        fromSampleDir === '..'
      ) {
        throw new Error('Input escaped its registered root');
      }
    }
    if (graph.incremental && !backfill && !checkpoint)
      throw new Error('Incremental source is unavailable');
    const target = postgresBindings?.get(output.datasetId);
    const postgresOutput =
      !backfill &&
      datasetKinds.get(output.datasetId) ===
        PipelineDatasetKind.POSTGRES_OUTPUT;
    if (postgresOutput && (!target || 'sourceSchema' in target)) {
      throw new Error('The PostgreSQL target binding is unavailable');
    }
    return {
      native: {
        files,
        datasets,
        inputColumns,
        postgresOutput,
        incremental,
        steps,
        maxRows: MAX_PIPELINE_ROWS,
        destination: join(jobDir, CANDIDATE),
        deadline,
      },
      organizationId,
      postgresTarget: postgresOutput
        ? (target as PipelinePostgresTargetBinding)
        : undefined,
      stagedSources,
      checkpoint,
    };
  }

  private async requireRunning(runId: string) {
    const run = await this.prisma.pipelineRun.findUnique({
      where: { id: runId },
      select: { status: true, deadlineAt: true },
    });
    if (
      run?.status !== PipelineRunStatus.RUNNING ||
      !run.deadlineAt ||
      +run.deadlineAt <= Date.now()
    ) {
      throw new Error('The pipeline run is no longer active');
    }
  }

  private runEngine(runId: string, input: NativeInput): Promise<EngineResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [this.nativeEntry, JSON.stringify(input)],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          // The compute process only needs OS process settings and the scoped file arguments.
          env: {
            SystemRoot: process.env.SystemRoot,
            WINDIR: process.env.WINDIR,
          },
        },
      );
      let output = '';
      let checking = false;
      const monitor = setInterval(() => {
        if (checking) return;
        checking = true;
        void this.prisma.pipelineRun
          .findUnique({
            where: { id: runId },
            select: { status: true },
          })
          .then((record) => {
            if (record?.status !== PipelineRunStatus.RUNNING)
              child.kill('SIGKILL');
          })
          .catch(() => child.kill('SIGKILL'))
          .finally(() => {
            checking = false;
          });
      }, 250);

      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk;
        if (output.length > 16_384) child.kill('SIGKILL');
      });
      child.once('error', (error) => {
        clearInterval(monitor);
        reject(error);
      });
      child.once('close', (code) => {
        clearInterval(monitor);
        if (code !== 0) {
          reject(new Error('Pipeline compute process did not finish'));
          return;
        }
        try {
          resolve(readStats(output));
        } catch (error) {
          reject(
            error instanceof Error
              ? error
              : new Error('Invalid pipeline manifest'),
          );
        }
      });
    });
  }

  private async removeRunDirectory(runId: string) {
    if (!isUUID(runId, '4')) return false;
    const dir = join(this.runRoot, runId);
    try {
      const info = await lstat(dir);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (await realpath(dir)) !== dir
      )
        return false;
      await rm(dir, { recursive: true, force: true });
      return true;
    } catch (error) {
      return (
        error instanceof Error && 'code' in error && error.code === 'ENOENT'
      );
    }
  }

  private fail(runId: string, errorCode: string, failedStepId?: string) {
    return this.prisma.pipelineRun.updateMany({
      where: {
        id: runId,
        status: {
          in: [PipelineRunStatus.RUNNING, PipelineRunStatus.CANCEL_REQUESTED],
        },
      },
      data: {
        status: PipelineRunStatus.FAILED,
        errorCode,
        failedStepId,
        finishedAt: new Date(),
      },
    });
  }
}

async function* readPostgresRows(
  path: string,
  checkActive: () => Promise<void>,
) {
  const input = createReadStream(path, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let rows = 0;
  try {
    for await (const line of lines) {
      if (rows++ % 128 === 0) await checkActive();
      const row: unknown = JSON.parse(line);
      if (
        !Array.isArray(row) ||
        row.some((value) => value !== null && typeof value !== 'string')
      ) {
        throw new Error('Invalid row in PostgreSQL output snapshot');
      }
      yield row as (string | null)[];
    }
  } finally {
    lines.close();
    input.destroy();
  }
}

async function inputFingerprint(
  files: Record<string, string>,
  baseRunId?: string | null,
) {
  const fingerprint = createHash('sha256');
  if (baseRunId !== undefined)
    fingerprint.update('checkpoint:' + (baseRunId ?? 'initial') + '\n');
  for (const kind of Object.keys(files).sort()) {
    const content = createHash('sha256');
    for await (const chunk of createReadStream(files[kind]))
      content.update(chunk);
    fingerprint.update(kind + ':' + content.digest('hex') + '\n');
  }
  return fingerprint.digest('hex');
}

function readStats(output: string): EngineResult {
  const value: unknown = JSON.parse(output);
  if (
    isStatsRecord(value) &&
    typeof value.errorCode === 'string' &&
    stepErrorCodes.some((code) => code === value.errorCode) &&
    isTraceId(value.stepId)
  ) {
    return { errorCode: value.errorCode, stepId: value.stepId };
  }
  if (
    !isStatsRecord(value) ||
    !nonNegativeInteger(value.rows) ||
    !nonNegativeInteger(value.bytes) ||
    !Array.isArray(value.sources)
  ) {
    throw new Error('Invalid pipeline manifest');
  }
  const sources = value.sources.map((source: unknown) => {
    if (
      !isStatsRecord(source) ||
      typeof source.kind !== 'string' ||
      !nonNegativeInteger(source.rows)
    ) {
      throw new Error('Invalid count in pipeline manifest');
    }
    return { kind: source.kind, rows: source.rows };
  });
  const result: CandidateStats = {
    rows: value.rows,
    bytes: value.bytes,
    sources,
  };
  if (value.steps !== undefined) {
    if (!Array.isArray(value.steps) || value.steps.length > 24) {
      throw new Error('Invalid pipeline step statistics');
    }
    result.steps = value.steps.map(readStepStats);
  }
  if (value.schema !== undefined) {
    if (!Array.isArray(value.schema) || value.schema.length > 128) {
      throw new Error('Invalid pipeline output schema');
    }
    result.schema = value.schema.map((entry: unknown) => {
      if (
        !isStatsRecord(entry) ||
        typeof entry.name !== 'string' ||
        entry.name.length > 256 ||
        typeof entry.type !== 'string' ||
        entry.type.length > 256
      ) {
        throw new Error('Invalid pipeline output column');
      }
      return { name: entry.name, type: entry.type };
    });
  }
  return result;
}

function readStepStats(value: unknown): StepStats {
  if (
    !isStatsRecord(value) ||
    !isTraceId(value.id) ||
    (value.inputRows !== null && !nonNegativeInteger(value.inputRows)) ||
    !nonNegativeInteger(value.outputRows) ||
    !nonNegativeInteger(value.elapsedMs)
  ) {
    throw new Error('Invalid pipeline step statistics');
  }
  const result: StepStats = {
    id: value.id,
    inputRows: value.inputRows,
    outputRows: value.outputRows,
    elapsedMs: value.elapsedMs,
  };
  const detailKeys = [
    'rejectedRows',
    'matchedRows',
    'unmatchedRows',
    'matchedPairs',
    'rightRows',
  ] as const;
  for (const key of detailKeys) {
    const count = value[key];
    if (count === undefined) continue;
    if (!nonNegativeInteger(count))
      throw new Error('Invalid pipeline step counter');
    result[key] = count;
  }
  return result;
}

function isTraceId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value);
}

function isStatsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
