import { randomUUID, createHash } from 'node:crypto';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { PipelineBatchWorker } from './pipeline-worker';
import { PipelinesService } from './pipelines.service';

describe('Pipeline worker candidate lifecycle', () => {
  let worker: PipelineBatchWorker;
  let root: string;
  let tmpRoot: string;
  let runRoot: string;
  let nativeEntry: string;
  const runId = randomUUID();
  const run = {
    id: runId,
    requestedBy: 'owner',
    pipelineId: 'pipeline',
    revision: 1,
    status: 'QUEUED',
    version: { pipeline: { ownerId: 'owner', organizationId: null } },
    deadlineAt: new Date(),
  };
  const pipelineRun = {
    count: jest.fn(),
    updateMany: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
  };
  const prisma = { pipelineRun, $transaction: jest.fn() };
  const performTransaction = (callback: (tx: unknown) => unknown) =>
    callback({ pipelineRun, $queryRaw: jest.fn() });
  const pipelines = { resolveRunnableVersion: jest.fn() };
  const expectedData = 'synthetic candidate';
  const authorizedDefinition = {
    graph: {
      format: 1,
      steps: [
        { id: 'source', kind: 'source', datasetId: 'a' },
        { id: 'filter', kind: 'filter', input: 'source', equals: false },
        { id: 'output', kind: 'output', input: 'filter', datasetId: 'b' },
      ],
    },
    datasetKinds: new Map([
      ['a', 'SAMPLE_ORDERS'],
      ['b', 'PARQUET_OUTPUT'],
    ]),
  };

  function artifact(id: string) {
    return join(runRoot, id, 'candidate.parquet');
  }

  beforeEach(async () => {
    for (const mock of Object.values(pipelineRun)) mock.mockReset();
    prisma.$transaction.mockReset().mockImplementation(performTransaction);
    pipelines.resolveRunnableVersion
      .mockReset()
      .mockResolvedValue(authorizedDefinition);
    run.deadlineAt = new Date(Date.now() + 30_000);
    pipelineRun.findUnique
      .mockResolvedValueOnce(run)
      .mockResolvedValue({ status: 'RUNNING' });
    pipelineRun.updateMany.mockImplementation(
      ({ where }: { where: { status: unknown } }) => ({
        count: where.status === 'CANCEL_REQUESTED' ? 0 : 1,
      }),
    );
    pipelineRun.count.mockResolvedValue(0);
    tmpRoot = await realpath(tmpdir());
    root = await mkdtemp(join(tmpRoot, 'data-explorer-pipeline-unit-'));
    runRoot = join(root, 'runs');
    const samples = join(root, 'samples');
    await Promise.all([mkdir(runRoot), mkdir(samples)]);
    await writeFile(
      join(samples, 'orders.parquet'),
      'synthetic fixture reference',
    );
    nativeEntry = join(root, 'runner.cjs');
    await writeFile(
      nativeEntry,
      `
      const input = JSON.parse(process.argv[2]);
      const data = ${JSON.stringify(expectedData)};
      const fs = require('node:fs');
      fs.writeFileSync(input.destination, data);
      process.stdout.write(JSON.stringify({ rows: 2, bytes: Buffer.byteLength(data), sources: [{ kind: Object.keys(input.files)[0], rows: 3 }] }));
    `,
    );
    const module = await Test.createTestingModule({
      providers: [
        { provide: PrismaService, useValue: prisma },
        { provide: PipelinesService, useValue: pipelines },
        {
          provide: PipelineBatchWorker,
          inject: [PrismaService, PipelinesService],
          useFactory: (db: PrismaService, service: PipelinesService) =>
            new PipelineBatchWorker(db, service, samples, runRoot, nativeEntry),
        },
      ],
    }).compile();
    worker = module.get(PipelineBatchWorker);
  });

  afterEach(async () => {
    if (root && dirname(root) === tmpRoot)
      await rm(root, { recursive: true, force: true });
  });

  it('ignores duplicate claims and rejects a non-run identifier before touching storage', async () => {
    pipelineRun.updateMany.mockResolvedValueOnce({ count: 0 });
    await worker.process(runId);
    await expect(worker.process('../outside')).rejects.toThrow(
      'Unexpected pipeline job ID',
    );
    expect(pipelines.resolveRunnableVersion).not.toHaveBeenCalled();
    await expect(access(artifact(runId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('stores the candidate checksum and revalidates the saved version before success', async () => {
    await worker.process(runId);
    expect(pipelines.resolveRunnableVersion).toHaveBeenCalledTimes(2);
    expect(pipelineRun.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'SUCCEEDED',
          manifest: expect.objectContaining({
            rows: 2,
            sha256: createHash('sha256').update(expectedData).digest('hex'),
          }),
        }),
      }),
    );
    await expect(readFile(artifact(runId), 'utf8')).resolves.toBe(expectedData);
  });

  it('preserves a committed candidate when the database connection fails after success', async () => {
    let acknowledged = false;
    prisma.$transaction
      .mockImplementationOnce(performTransaction)
      .mockImplementationOnce(() => {
        acknowledged = true;
        return Promise.reject(new Error('connection closed after commit'));
      });
    pipelineRun.findUnique
      .mockReset()
      .mockResolvedValueOnce(run)
      .mockImplementation(() => ({
        status: acknowledged ? 'SUCCEEDED' : 'RUNNING',
      }));
    await worker.process(runId);
    await expect(readFile(artifact(runId), 'utf8')).resolves.toBe(expectedData);
  });

  it('cleans candidate data and acknowledges cancellation after stopping the process', async () => {
    await writeFile(
      nativeEntry,
      `
      const input = JSON.parse(process.argv[2]);
      require('node:fs').writeFileSync(input.destination, 'partial');
      setInterval(() => {}, 100);
    `,
    );
    pipelineRun.findUnique
      .mockReset()
      .mockResolvedValueOnce(run)
      .mockResolvedValue({ status: 'CANCEL_REQUESTED' });
    pipelineRun.updateMany.mockResolvedValue({ count: 1 });
    await worker.process(runId);
    expect(pipelineRun.updateMany).toHaveBeenLastCalledWith({
      where: { id: runId, status: 'CANCEL_REQUESTED' },
      data: { status: 'CANCELLED', finishedAt: expect.any(Date) },
    });
    await expect(access(artifact(runId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('never leaves a candidate if the version becomes ineligible before success', async () => {
    pipelines.resolveRunnableVersion
      .mockResolvedValueOnce(authorizedDefinition)
      .mockRejectedValue(new Error('access revoked'));
    pipelineRun.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    await worker.process(runId);
    expect(pipelineRun.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          errorCode: 'RUN_NO_LONGER_ELIGIBLE',
        }),
      }),
    );
    await expect(access(artifact(runId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('holds a queued run until both execution slots are available', async () => {
    pipelineRun.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await worker.process(runId);
    expect(pipelineRun.updateMany).not.toHaveBeenCalled();
    expect(pipelines.resolveRunnableVersion).not.toHaveBeenCalled();
  });

  it('rejects changes to the saved input before a retry can produce a candidate', async () => {
    pipelineRun.findUnique
      .mockReset()
      .mockResolvedValueOnce({ ...run, inputFingerprint: 'stale' });
    await worker.process(runId);
    expect(pipelineRun.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          errorCode: 'INPUT_CHANGED',
        }),
      }),
    );
    await expect(access(artifact(runId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reaps stale runs and removes their owned candidate directories', async () => {
    await mkdir(join(runRoot, runId));
    await writeFile(artifact(runId), 'interrupted candidate');
    pipelineRun.findMany.mockResolvedValue([{ id: runId }]);
    await worker.reapExpired();
    expect(pipelineRun.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          errorCode: 'WORKER_TIMEOUT',
        }),
      }),
    );
    await expect(access(artifact(runId))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
