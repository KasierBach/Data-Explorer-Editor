import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PipelineRunStatus, PipelineRunTrigger, Prisma } from '@prisma/client';
import type { PipelineDataInterval } from './pipeline-schedule-clock';
import { PrismaService } from '../prisma/prisma.service';
import { readPipelinePreview } from './pipeline-preview';
import { pipelineIntakePaused } from './pipeline-runtime';
import { PipelinesService, visibleResource } from './pipelines.service';

export const PIPELINE_QUEUE = 'data-pipelines';
export const ACTIVE_PIPELINE_RUNS = [
  PipelineRunStatus.QUEUED,
  PipelineRunStatus.RUNNING,
  PipelineRunStatus.CANCEL_REQUESTED,
];
export const PIPELINE_QUEUE_LIMIT = 32;
export const PIPELINE_WORKSPACE_QUEUE_LIMIT = 8;
export const PIPELINE_EXECUTION_LIMIT = 2;
export const PIPELINE_WORKSPACE_EXECUTION_LIMIT = 1;
const ACTIVE_RUNS_PER_ACTOR = 4;

const publicRun = {
  id: true,
  pipelineId: true,
  revision: true,
  retryOfId: true,
  attempt: true,
  trigger: true,
  intervalStart: true,
  intervalEnd: true,
  status: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  errorCode: true,
  failedStepId: true,
  candidateExpiresAt: true,
  candidatePrunedAt: true,
  publishedAt: true,
  manifest: true,
} satisfies Prisma.PipelineRunSelect;

export async function lockPipelineRunAdmission(tx: Prisma.TransactionClient) {
  await tx.$queryRaw`SELECT true FROM pg_advisory_xact_lock(2026121302)`;
}

export function pipelineRunWorkspace(
  ownerId: string,
  organizationId: string | null,
) {
  return {
    version: {
      pipeline: organizationId
        ? { organizationId }
        : { organizationId: null, ownerId },
    },
  };
}

@Injectable()
export class PipelineRunsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipelines: PipelinesService,
  ) {}

  start(
    actor: string,
    pipelineId: string,
    revision: number,
    idempotencyKey: string,
  ) {
    return this.enqueue(actor, pipelineId, idempotencyKey, { revision });
  }

  retry(
    actor: string,
    pipelineId: string,
    retryOfId: string,
    idempotencyKey: string,
  ) {
    return this.enqueue(actor, pipelineId, idempotencyKey, { retryOfId });
  }

  enqueueScheduled(
    tx: Prisma.TransactionClient,
    actor: string,
    pipelineId: string,
    revision: number,
    idempotencyKey: string,
    trigger: Exclude<PipelineRunTrigger, 'MANUAL'>,
    interval: PipelineDataInterval,
  ) {
    return this.admit(
      tx,
      actor,
      pipelineId,
      idempotencyKey,
      { revision },
      {
        trigger,
        intervalStart: interval.start,
        intervalEnd: interval.end,
      },
    );
  }

  private enqueue(
    actor: string,
    pipelineId: string,
    idempotencyKey: string,
    request: { revision: number } | { retryOfId: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await lockPipelineRunAdmission(tx);
      return this.admit(tx, actor, pipelineId, idempotencyKey, request);
    });
  }

  private async admit(
    tx: Prisma.TransactionClient,
    actor: string,
    pipelineId: string,
    idempotencyKey: string,
    request: { revision: number } | { retryOfId: string },
    scheduled?: {
      trigger: PipelineRunTrigger;
      intervalStart: Date;
      intervalEnd: Date;
    },
  ) {
    const pipeline = await this.pipelines.requireOwnedPipeline(
      tx,
      actor,
      pipelineId,
    );
    const retryOf =
      'retryOfId' in request
        ? await tx.pipelineRun.findFirst({
            where: { id: request.retryOfId, pipelineId, requestedBy: actor },
            select: {
              id: true,
              revision: true,
              attempt: true,
              inputFingerprint: true,
              trigger: true,
              intervalStart: true,
              intervalEnd: true,
              status: true,
            },
          })
        : undefined;
    const revision =
      'revision' in request ? request.revision : retryOf?.revision;
    if (revision === undefined)
      throw new NotFoundException('Pipeline run not found');
    const existing = await tx.pipelineRun.findUnique({
      where: { pipelineId_idempotencyKey: { pipelineId, idempotencyKey } },
      select: publicRun,
    });
    if (existing) {
      if (
        existing.revision !== revision ||
        (existing.retryOfId ?? null) !== (retryOf?.id ?? null)
      )
        throw new ConflictException(
          'Run key already used for a different version or retry',
        );
      return existing;
    }
    if (retryOf) {
      if (
        retryOf.status !== PipelineRunStatus.FAILED &&
        retryOf.status !== PipelineRunStatus.CANCELLED
      ) {
        throw new ConflictException(
          'Only a failed or cancelled pipeline run can be retried',
        );
      }
      const existingRetry = await tx.pipelineRun.findUnique({
        where: { retryOfId: retryOf.id },
        select: publicRun,
      });
      if (existingRetry) return existingRetry;
    }

    await this.pipelines.resolveRunnableVersion(
      tx,
      actor,
      pipelineId,
      revision,
    );
    if (pipelineIntakePaused()) {
      throw new ServiceUnavailableException(
        'Pipeline run admission is paused.',
      );
    }
    const status = { in: ACTIVE_PIPELINE_RUNS };
    const queued = await tx.pipelineRun.count({ where: { status } });
    const personal = await tx.pipelineRun.count({
      where: { requestedBy: actor, status },
    });
    const scoped = await tx.pipelineRun.count({
      where: {
        ...pipelineRunWorkspace(pipeline.ownerId, pipeline.organizationId),
        status,
      },
    });
    if (
      queued >= PIPELINE_QUEUE_LIMIT ||
      personal >= ACTIVE_RUNS_PER_ACTOR ||
      scoped >= PIPELINE_WORKSPACE_QUEUE_LIMIT
    ) {
      throw new HttpException(
        'Pipeline queue is at capacity',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return tx.pipelineRun.create({
      data: {
        pipelineId,
        revision,
        idempotencyKey,
        requestedBy: actor,
        ...(scheduled ??
          (retryOf && {
            trigger: retryOf.trigger,
            intervalStart: retryOf.intervalStart,
            intervalEnd: retryOf.intervalEnd,
          })),
        ...(retryOf
          ? {
              retryOfId: retryOf.id,
              attempt: retryOf.attempt + 1,
              inputFingerprint: retryOf.inputFingerprint,
            }
          : {}),
      },
      select: publicRun,
    });
  }

  list(actor: string, pipelineId: string) {
    return this.prisma.pipelineRun.findMany({
      where: { pipelineId, version: { pipeline: visibleResource(actor) } },
      select: publicRun,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
    });
  }

  async get(actor: string, pipelineId: string, id: string) {
    const run = await this.prisma.pipelineRun.findFirst({
      where: {
        id,
        pipelineId,
        version: { pipeline: visibleResource(actor) },
      },
      select: publicRun,
    });
    if (!run) throw new NotFoundException('Pipeline run not found');
    return run;
  }

  async getStepPreview(
    actor: string,
    pipelineId: string,
    runId: string,
    stepId: string,
    rejected = false,
  ) {
    const run = await this.get(actor, pipelineId, runId);
    if (rejected)
      await this.pipelines.requireOwnedPipeline(this.prisma, actor, pipelineId);
    if (run.status !== PipelineRunStatus.SUCCEEDED || run.candidatePrunedAt) {
      throw new NotFoundException('Pipeline step preview is unavailable');
    }
    await this.pipelines.authorizePreview(actor, pipelineId, run.revision);
    return readPipelinePreview(
      process.env.PIPELINE_WORKER_ROOT,
      runId,
      stepId,
      rejected,
    );
  }

  cancel(actor: string, pipelineId: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      await this.pipelines.requireOwnedPipeline(tx, actor, pipelineId);
      const where = { id, pipelineId, requestedBy: actor };
      const queued = await tx.pipelineRun.updateMany({
        where: { ...where, status: PipelineRunStatus.QUEUED },
        data: { status: PipelineRunStatus.CANCELLED, finishedAt: new Date() },
      });
      if (queued.count === 0) {
        await tx.pipelineRun.updateMany({
          where: { ...where, status: PipelineRunStatus.RUNNING },
          data: { status: PipelineRunStatus.CANCEL_REQUESTED },
        });
      }
      const run = await tx.pipelineRun.findFirst({ where, select: publicRun });
      if (!run) throw new NotFoundException('Pipeline run not found');
      return run;
    });
  }
}
