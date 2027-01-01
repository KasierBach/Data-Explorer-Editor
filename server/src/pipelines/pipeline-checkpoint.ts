import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { artifactManifest } from './pipeline-artifact';
import type { PipelinePostgresCursor } from './pipeline-postgres-source';

export const SOURCE_SNAPSHOT = 'source-snapshot.parquet';

export type PipelineCheckpointSnapshot = {
  artifact: typeof SOURCE_SNAPSHOT;
  sha256: string;
  bytes: number;
  cursor: PipelinePostgresCursor | null;
};

export function readPipelineCheckpoint(
  value: Prisma.JsonValue,
): PipelineCheckpointSnapshot {
  const artifact = artifactManifest(value, SOURCE_SNAPSHOT);
  const cursor =
    value && typeof value === 'object' && !Array.isArray(value)
      ? value.cursor
      : undefined;
  if (cursor === null)
    return { ...artifact, artifact: SOURCE_SNAPSHOT, cursor };
  if (
    !cursor ||
    typeof cursor !== 'object' ||
    Array.isArray(cursor) ||
    typeof cursor.timestamp !== 'string' ||
    cursor.timestamp.length > 64 ||
    !Array.isArray(cursor.primaryKey) ||
    !cursor.primaryKey.length ||
    cursor.primaryKey.length > 32 ||
    !cursor.primaryKey.every(
      (key) => typeof key === 'string' && key.length <= 64,
    )
  ) {
    throw new ConflictException(
      'The published source checkpoint is unavailable.',
    );
  }
  return {
    ...artifact,
    artifact: SOURCE_SNAPSHOT,
    cursor: {
      timestamp: cursor.timestamp,
      primaryKey: cursor.primaryKey as string[],
    },
  };
}

export function readPipelineCheckpointCandidate(value: Prisma.JsonValue) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !(
      value.baseRunId === null ||
      (typeof value.baseRunId === 'string' && isUUID(value.baseRunId, '4'))
    ) ||
    typeof value.sourceStepId !== 'string' ||
    value.snapshot === undefined
  ) {
    throw new ConflictException(
      'The source checkpoint candidate is unavailable.',
    );
  }
  return {
    baseRunId: value.baseRunId,
    sourceStepId: value.sourceStepId,
    snapshot: readPipelineCheckpoint(value.snapshot),
  };
}
