import {
  ConflictException,
  ForbiddenException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import {
  PipelineRunsService,
  PIPELINE_QUEUE_LIMIT,
  PIPELINE_WORKSPACE_QUEUE_LIMIT,
} from './pipeline-runs.service';
import { PipelinesService } from './pipelines.service';

describe('Pipelines run admission and cancellation', () => {
  let service: PipelineRunsService;
  const pipelineRun = {
    count: jest.fn(),
    create: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  };
  const prisma = {
    pipelineRun,
    $transaction: jest.fn((fn) => fn({ pipelineRun, $queryRaw: jest.fn() })),
  };
  const pipelines = {
    requireOwnedPipeline: jest.fn(),
    resolveRunnableVersion: jest.fn(),
  };

  beforeEach(async () => {
    for (const mock of [
      ...Object.values(pipelineRun),
      ...Object.values(pipelines),
    ])
      mock.mockReset();
    pipelines.requireOwnedPipeline.mockResolvedValue({
      ownerId: 'owner',
      organizationId: null,
    });
    service = (
      await Test.createTestingModule({
        providers: [
          PipelineRunsService,
          { provide: PrismaService, useValue: prisma },
          { provide: PipelinesService, useValue: pipelines },
        ],
      }).compile()
    ).get(PipelineRunsService);
  });

  it('authorizes before looking up a repeated run key', async () => {
    pipelines.requireOwnedPipeline.mockRejectedValue(new ForbiddenException());
    await expect(
      service.start('viewer', 'p1', 1, 'some-key'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(pipelineRun.findUnique).not.toHaveBeenCalled();
    expect(pipelineRun.create).not.toHaveBeenCalled();
  });

  it('returns the original run without resolving revoked data again and refuses key reuse across versions', async () => {
    const original = { id: 'run', revision: 1, status: 'FAILED' };
    pipelineRun.findUnique.mockResolvedValue(original);
    await expect(service.start('owner', 'p1', 1, 'some-key')).resolves.toBe(
      original,
    );
    await expect(
      service.start('owner', 'p1', 2, 'some-key'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(pipelines.resolveRunnableVersion).not.toHaveBeenCalled();
  });

  it.each([
    [PIPELINE_QUEUE_LIMIT, 0, 0],
    [0, 4, 0],
    [0, 0, PIPELINE_WORKSPACE_QUEUE_LIMIT],
  ])(
    'checks durable queue caps (%i, %i, %i)',
    async (global, personal, workspace) => {
      pipelineRun.count
        .mockResolvedValueOnce(global)
        .mockResolvedValueOnce(personal)
        .mockResolvedValueOnce(workspace);
      await expect(
        service.start('owner', 'p1', 1, 'some-key'),
      ).rejects.toMatchObject({ status: HttpStatus.TOO_MANY_REQUESTS });
      expect(pipelineRun.create).not.toHaveBeenCalled();
    },
  );

  it('retries a terminal run with the original version and input snapshot', async () => {
    pipelineRun.findFirst.mockResolvedValue({
      id: 'original',
      revision: 3,
      attempt: 2,
      status: 'FAILED',
      inputFingerprint: 'saved',
    });
    pipelineRun.count.mockResolvedValue(0);
    pipelineRun.create.mockResolvedValue({ id: 'retry' });
    await expect(
      service.retry('owner', 'p1', 'original', 'retry-key'),
    ).resolves.toEqual({ id: 'retry' });
    expect(pipelineRun.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          revision: 3,
          attempt: 3,
          retryOfId: 'original',
          inputFingerprint: 'saved',
        }),
      }),
    );
  });

  it('does not retry an active run and rejects a key for a different parent', async () => {
    pipelineRun.findFirst.mockResolvedValue({
      id: 'original',
      revision: 1,
      status: 'RUNNING',
    });
    await expect(
      service.retry('owner', 'p1', 'original', 'retry-key'),
    ).rejects.toBeInstanceOf(ConflictException);
    pipelineRun.findUnique.mockResolvedValue({
      id: 'retry',
      revision: 1,
      retryOfId: 'other',
    });
    await expect(
      service.retry('owner', 'p1', 'original', 'retry-key'),
    ).rejects.toThrow(/different version or retry/);
    expect(pipelineRun.create).not.toHaveBeenCalled();
  });

  it('starts the selected immutable version and omits the request key from the response projection', async () => {
    const response = { id: 'run-id', status: 'QUEUED' };
    pipelineRun.count.mockResolvedValue(0);
    pipelineRun.create.mockResolvedValue(response);
    await expect(service.start('owner', 'p1', 2, 'some-key')).resolves.toBe(
      response,
    );
    expect(pipelines.resolveRunnableVersion).toHaveBeenCalledWith(
      expect.anything(),
      'owner',
      'p1',
      2,
    );
    expect(pipelineRun.create).toHaveBeenCalledWith({
      data: {
        pipelineId: 'p1',
        revision: 2,
        requestedBy: 'owner',
        idempotencyKey: 'some-key',
      },
      select: expect.not.objectContaining({
        idempotencyKey: expect.anything(),
      }),
    });
  });

  it('queries the run and parent authorization in one predicate', async () => {
    pipelineRun.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: 'SUCCEEDED' });
    await expect(service.get('outsider', 'p1', 'r1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.get('viewer', 'p1', 'r1')).resolves.toEqual({
      status: 'SUCCEEDED',
    });
    expect(pipelineRun.findFirst).toHaveBeenLastCalledWith({
      where: {
        id: 'r1',
        pipelineId: 'p1',
        version: {
          pipeline: {
            OR: [
              { ownerId: 'viewer', organizationId: null },
              { organization: { members: { some: { userId: 'viewer' } } } },
            ],
          },
        },
      },
      select: expect.anything(),
    });
  });

  it('requests cancellation if the worker already claimed the run', async () => {
    pipelineRun.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    pipelineRun.findFirst.mockResolvedValue({ status: 'CANCEL_REQUESTED' });
    await expect(service.cancel('owner', 'p1', 'r1')).resolves.toEqual({
      status: 'CANCEL_REQUESTED',
    });
    expect(pipelineRun.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: 'r1',
        pipelineId: 'p1',
        requestedBy: 'owner',
        status: 'RUNNING',
      },
      data: { status: 'CANCEL_REQUESTED' },
    });
  });

  it('linearizes queued cancellation and preserves a terminal run', async () => {
    pipelineRun.updateMany.mockResolvedValueOnce({ count: 1 });
    pipelineRun.findFirst.mockResolvedValueOnce({ status: 'CANCELLED' });
    await expect(service.cancel('owner', 'p1', 'r1')).resolves.toEqual({
      status: 'CANCELLED',
    });
    expect(pipelineRun.updateMany).toHaveBeenCalledTimes(1);

    pipelineRun.updateMany.mockResolvedValue({ count: 0 });
    pipelineRun.findFirst.mockResolvedValueOnce({ status: 'SUCCEEDED' });
    await expect(service.cancel('owner', 'p1', 'r2')).resolves.toEqual({
      status: 'SUCCEEDED',
    });
    await expect(
      service.cancel('owner', 'p1', 'missing'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
