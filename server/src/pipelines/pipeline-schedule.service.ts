import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  PipelineRunStatus,
  PipelineRunTrigger,
  PipelineSchedule,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  ACTIVE_PIPELINE_RUNS,
  lockPipelineRunAdmission,
  PipelineRunsService,
} from './pipeline-runs.service';
import {
  adjacentPipelineScheduleTime,
  listPipelineIntervals,
  pipelineScheduleClock,
} from './pipeline-schedule-clock';
import { PipelinesService } from './pipelines.service';
import { pipelineIntakePaused } from './pipeline-runtime';

const MAX_BACKFILL_INTERVALS = 4;
const MAX_BACKFILL_RANGE_MS = 31 * 86_400_000;
const SCHEDULE_GRACE_MS = 10 * 60_000;

type ScheduleDraft = {
  generation: number;
  revision: number;
  timezone: string;
  localTime: string;
  enabled: boolean;
};

type BackfillRequest = {
  generation: number;
  from: string;
  until: string;
  includeFailed: boolean;
};

@Injectable()
export class PipelineSchedulesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipelines: PipelinesService,
    private readonly runs: PipelineRunsService,
  ) {}

  async get(actor: string, pipelineId: string) {
    await this.pipelines.requireOwnedPipeline(this.prisma, actor, pipelineId);
    return {
      schedule: await this.prisma.pipelineSchedule.findUnique({
        where: { pipelineId },
      }),
    };
  }

  save(
    actor: string,
    pipelineId: string,
    draft: ScheduleDraft,
    now = new Date(),
  ) {
    let clock;
    try {
      clock = pipelineScheduleClock(draft.timezone, draft.localTime);
    } catch {
      throw new BadRequestException(
        'Choose a valid IANA timezone and HH:mm time.',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await lockPipelineRunAdmission(tx);
      await this.pipelines.resolveRunnableVersion(
        tx,
        actor,
        pipelineId,
        draft.revision,
      );
      const existing = await tx.pipelineSchedule.findUnique({
        where: { pipelineId },
      });
      if ((existing?.generation ?? 0) !== draft.generation) {
        throw new ConflictException(
          'The schedule changed. Reload before saving.',
        );
      }
      const preservePending =
        existing?.enabled &&
        existing.revision === draft.revision &&
        existing.localTime === draft.localTime &&
        existing.timezone === clock.timezone;
      const nextAt = draft.enabled
        ? preservePending && existing.nextAt
          ? existing.nextAt
          : adjacentPipelineScheduleTime(clock, now, 'next')
        : null;
      const settings = {
        revision: draft.revision,
        timezone: clock.timezone,
        localTime: draft.localTime,
        enabled: draft.enabled,
        nextAt,
        updatedAt: now,
      };
      return tx.pipelineSchedule.upsert({
        where: { pipelineId },
        create: { ...settings, pipelineId },
        update: { ...settings, generation: { increment: 1 } },
      });
    });
  }

  async previewBackfill(
    actor: string,
    pipelineId: string,
    request: BackfillRequest,
    now = new Date(),
  ) {
    const { schedule, intervals } = await this.planBackfill(
      this.prisma,
      actor,
      pipelineId,
      request,
      now,
    );
    return { revision: schedule.revision, intervals };
  }

  backfill(
    actor: string,
    pipelineId: string,
    request: BackfillRequest,
    now = new Date(),
  ) {
    return this.prisma.$transaction(async (tx) => {
      await lockPipelineRunAdmission(tx);
      const { schedule, intervals } = await this.planBackfill(
        tx,
        actor,
        pipelineId,
        request,
        now,
      );
      const runs: string[] = [];
      for (const interval of intervals) {
        if (interval.action === 'skip') continue;
        const key =
          'backfill/' +
          schedule.generation +
          '/' +
          interval.end.toISOString() +
          '/' +
          (interval.previousRunId ?? 'missing');
        const run = await this.runs.enqueueScheduled(
          tx,
          actor,
          pipelineId,
          schedule.revision,
          key,
          PipelineRunTrigger.BACKFILL,
          interval,
        );
        runs.push(run.id);
      }
      return { runs };
    });
  }

  async dispatchDue(now = new Date()) {
    if (pipelineIntakePaused()) return;
    const schedules = await this.prisma.pipelineSchedule.findMany({
      where: { enabled: true, nextAt: { lte: now } },
      orderBy: [{ nextAt: 'asc' }, { pipelineId: 'asc' }],
      take: 8,
    });
    for (const schedule of schedules) await this.dispatch(schedule, now);
  }

  private dispatch(expected: PipelineSchedule, now: Date) {
    return this.prisma.$transaction(async (tx) => {
      await lockPipelineRunAdmission(tx);
      const current = await tx.pipelineSchedule.findUnique({
        where: { pipelineId: expected.pipelineId },
        include: { pipeline: { select: { ownerId: true } } },
      });
      if (
        !current?.enabled ||
        !current.nextAt ||
        +current.nextAt > +now ||
        current.generation !== expected.generation ||
        +current.nextAt !== +(expected.nextAt ?? 0)
      )
        return;
      const { pipelineId, revision, nextAt, generation } = current;
      const clock = pipelineScheduleClock(current.timezone, current.localTime);
      let outcome = 'ENQUEUED';
      if (+now - +nextAt > SCHEDULE_GRACE_MS) {
        outcome = 'SKIPPED_MISSED';
      } else {
        const overlapping = await tx.pipelineRun.count({
          where: {
            pipelineId,
            status: { in: ACTIVE_PIPELINE_RUNS },
          },
        });
        if (overlapping) {
          outcome = 'SKIPPED_OVERLAP';
        } else {
          try {
            const key = 'schedule/' + generation + '/' + nextAt.toISOString();
            await this.runs.enqueueScheduled(
              tx,
              current.pipeline.ownerId,
              pipelineId,
              revision,
              key,
              PipelineRunTrigger.SCHEDULE,
              {
                start: adjacentPipelineScheduleTime(clock, nextAt, 'previous'),
                end: nextAt,
              },
            );
          } catch (error) {
            if (
              error instanceof HttpException &&
              error.getStatus() === Number(HttpStatus.TOO_MANY_REQUESTS)
            ) {
              await tx.pipelineSchedule.update({
                where: { pipelineId },
                data: { lastOutcome: 'WAITING_CAPACITY', updatedAt: now },
              });
              return;
            }
            if (
              error instanceof ForbiddenException ||
              error instanceof NotFoundException ||
              error instanceof BadRequestException
            ) {
              await tx.pipelineSchedule.update({
                where: { pipelineId },
                data: {
                  enabled: false,
                  nextAt: null,
                  lastSlotAt: nextAt,
                  lastOutcome: 'PAUSED_UNAVAILABLE',
                  updatedAt: now,
                  generation: { increment: 1 },
                },
              });
              return;
            }
            throw error;
          }
        }
      }
      await tx.pipelineSchedule.update({
        where: { pipelineId },
        data: {
          nextAt: adjacentPipelineScheduleTime(clock, now, 'next'),
          lastSlotAt: nextAt,
          lastOutcome: outcome,
          updatedAt: now,
        },
      });
    });
  }

  private async planBackfill(
    tx: Prisma.TransactionClient,
    actor: string,
    pipelineId: string,
    request: BackfillRequest,
    now: Date,
  ) {
    await this.pipelines.requireOwnedPipeline(tx, actor, pipelineId);
    const schedule = await tx.pipelineSchedule.findUnique({
      where: { pipelineId },
    });
    if (!schedule)
      throw new NotFoundException(
        'Create a pipeline schedule before requesting backfill.',
      );
    if (schedule.generation !== request.generation) {
      throw new ConflictException(
        'The schedule changed. Reload the backfill plan.',
      );
    }
    const version = await this.pipelines.resolveRunnableVersion(
      tx,
      actor,
      pipelineId,
      schedule.revision,
    );
    if (!version.graph.incremental) {
      throw new BadRequestException(
        'Backfill needs an incremental PostgreSQL source with a watermark.',
      );
    }
    const from = new Date(request.from);
    const until = new Date(request.until);
    if (until > now || +until - +from > MAX_BACKFILL_RANGE_MS) {
      throw new BadRequestException(
        'Choose a historical backfill range of at most 31 days.',
      );
    }
    let intervals;
    try {
      intervals = listPipelineIntervals(
        pipelineScheduleClock(schedule.timezone, schedule.localTime),
        from,
        until,
        MAX_BACKFILL_INTERVALS,
      );
    } catch {
      throw new BadRequestException(
        'Choose a valid range with at most four intervals.',
      );
    }
    const history = await tx.pipelineRun.findMany({
      where: {
        pipelineId,
        revision: schedule.revision,
        intervalEnd: { in: intervals.map(({ end }) => end) },
        trigger: { not: PipelineRunTrigger.MANUAL },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        status: true,
        intervalEnd: true,
        intervalStart: true,
      },
    });
    return {
      schedule,
      intervals: intervals.map(({ start, end }) => {
        const previous = history.find(
          (row) => +row.intervalEnd! === +end && +row.intervalStart! === +start,
        );
        const failed =
          previous &&
          (previous.status === PipelineRunStatus.FAILED ||
            previous.status === PipelineRunStatus.CANCELLED);
        return {
          start,
          end,
          previousRunId: previous?.id ?? null,
          action: !previous
            ? ('create' as const)
            : request.includeFailed && failed
              ? ('replay' as const)
              : ('skip' as const),
        };
      }),
    };
  }
}
