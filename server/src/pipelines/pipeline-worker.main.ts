import 'reflect-metadata';
import { Module, type INestApplicationContext } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { Queue, Worker } from 'bullmq';
import { PipelineRunStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MailModule } from '../mail/mail.module';
import { DatabaseStrategiesModule } from '../database-strategies';
import {
  PIPELINE_QUEUE,
  PIPELINE_QUEUE_LIMIT,
  PIPELINE_EXECUTION_LIMIT,
  PipelineRunsService,
} from './pipeline-runs.service';
import { PipelineBatchWorker, PIPELINE_EXECUTING } from './pipeline-worker';
import { PipelinesService } from './pipelines.service';
import { PipelineSchedulesService } from './pipeline-schedule.service';
import {
  PipelinePostgresBindings,
  PipelinePostgresBindingsModule,
} from './pipeline-postgres-bindings';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
    MailModule,
    DatabaseStrategiesModule,
    PipelinePostgresBindingsModule,
  ],
})
class PipelinePostgresWorkerModule {}

async function main() {
  const { DATABASE_URL, REDIS_URL, PIPELINE_WORKER_ROOT, PIPELINE_SAMPLE_DIR } =
    process.env;
  if (
    !DATABASE_URL ||
    !REDIS_URL ||
    !PIPELINE_WORKER_ROOT ||
    !isAbsolute(PIPELINE_WORKER_ROOT)
  ) {
    throw new Error(
      'Pipeline worker requires explicit DB, Redis and a dedicated absolute file root',
    );
  }
  const root = await realpath(PIPELINE_WORKER_ROOT);
  const samples = PIPELINE_SAMPLE_DIR ?? join(root, 'samples');
  if (!isAbsolute(samples)) {
    throw new Error('Pipeline samples require an absolute directory');
  }
  const runs = join(root, 'runs');
  await mkdir(runs, { recursive: true });
  if (
    (await realpath(samples)) !== samples ||
    (await realpath(runs)) !== runs
  ) {
    throw new Error(
      'Pipeline samples and run directories must resolve to their configured paths',
    );
  }

  const prisma = new PrismaService();
  await prisma.$connect();
  let postgresContext: Promise<INestApplicationContext> | undefined;
  const pipelines = new PipelinesService(prisma);
  const schedules = new PipelineSchedulesService(
    prisma,
    pipelines,
    new PipelineRunsService(prisma, pipelines),
  );
  const batch = new PipelineBatchWorker(
    prisma,
    pipelines,
    samples,
    runs,
    resolve(__dirname, '../../../workers/pipelines/duckdb-job.cjs'),
    async () => {
      postgresContext ??= NestFactory.createApplicationContext(
        PipelinePostgresWorkerModule,
        {
          logger: false,
          abortOnError: false,
        },
      ).catch((error: unknown) => {
        postgresContext = undefined;
        process.stderr.write(
          'Pipeline PostgreSQL connection services could not initialize\n',
        );
        throw error;
      });
      return (await postgresContext).get(PipelinePostgresBindings);
    },
  );
  const queue = new Queue<{ runId: string }>(PIPELINE_QUEUE, {
    connection: {
      url: REDIS_URL,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
    },
  });
  const worker = new Worker<{ runId: string }>(
    PIPELINE_QUEUE,
    async (job) => batch.process(job.data.runId),
    {
      connection: { url: REDIS_URL, maxRetriesPerRequest: null },
      concurrency: 1,
    },
  );
  const reportQueueError = () => {
    process.stderr.write('Pipeline worker queue is unavailable\n');
  };
  queue.on('error', reportQueueError);
  worker.on('error', reportQueueError);

  async function enqueuePending() {
    await batch.reapExpired();
    await batch.pruneExpiredCandidates();
    // A scheduler failure must not stop the durable queue from delivering existing runs.
    await schedules.dispatchDue().catch(() => {
      process.stderr.write('Pipeline schedule dispatch is unavailable\n');
    });
    const active = await prisma.pipelineRun.count({
      where: { status: { in: PIPELINE_EXECUTING } },
    });
    if (active >= PIPELINE_EXECUTION_LIMIT) return;
    const jobs = await prisma.pipelineRun.findMany({
      where: { status: PipelineRunStatus.QUEUED },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
      take: PIPELINE_QUEUE_LIMIT,
    });
    if (jobs.length) {
      await queue.addBulk(
        jobs.map(({ id }) => ({
          name: 'batch',
          data: { runId: id },
          opts: { jobId: id, removeOnComplete: true, removeOnFail: true },
        })),
      );
    }
  }

  let pending: Promise<void> | undefined;
  function tick() {
    pending ??= enqueuePending()
      .catch(reportQueueError)
      .finally(() => {
        pending = undefined;
      });
  }
  const timer = setInterval(tick, 500);
  tick();

  function stop() {
    clearInterval(timer);
    void (async () => {
      await pending;
      await worker.close();
      await queue.close();
      await (await postgresContext)?.close();
      await prisma.$disconnect();
      process.exitCode = 0;
    })().catch(() => {
      process.exitCode = 1;
    });
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.stdout.write('pipeline worker started\n');
}

void main().catch(() => {
  process.stderr.write('Pipeline worker startup failed\n');
  process.exitCode = 1;
});
