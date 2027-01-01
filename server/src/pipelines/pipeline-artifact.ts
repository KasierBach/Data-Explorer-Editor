import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { ConflictException } from '@nestjs/common';
import { isUUID } from 'class-validator';

const maxArtifactBytes = 16 * 1024 * 1024;

type PipelineArtifactName = 'candidate.parquet' | 'source-snapshot.parquet';

export function artifactManifest(
  value: unknown,
  expectedName: PipelineArtifactName = 'candidate.parquet',
) {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('artifact' in value) ||
    value.artifact !== expectedName ||
    !('bytes' in value) ||
    typeof value.bytes !== 'number' ||
    !Number.isSafeInteger(value.bytes) ||
    value.bytes <= 0 ||
    value.bytes > maxArtifactBytes ||
    !('sha256' in value) ||
    typeof value.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.sha256)
  ) {
    throw new ConflictException('Pipeline candidate manifest is unavailable');
  }
  return { bytes: value.bytes, sha256: value.sha256 };
}

export async function openVerifiedArtifact(
  root: string | undefined,
  runId: string,
  manifest: unknown,
  name: PipelineArtifactName = 'candidate.parquet',
) {
  const expected = artifactManifest(manifest, name);
  const unavailable = () =>
    new ConflictException('Pipeline artifact is unavailable or has changed');
  if (!root || !isAbsolute(root) || !isUUID(runId, '4')) throw unavailable();

  try {
    const file = join(await realpath(root), 'runs', runId, name);
    const entry = await lstat(file);
    if (
      !entry.isFile() ||
      entry.size !== expected.bytes ||
      (await realpath(file)) !== file
    ) {
      throw unavailable();
    }
    const handle = await open(file, 'r');
    try {
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(Math.min(64 * 1024, expected.bytes));
      let size = 0;
      while (size < expected.bytes) {
        const limit = Math.min(buffer.length, expected.bytes - size);
        const { bytesRead } = await handle.read(buffer, 0, limit, size);
        if (!bytesRead) break;
        hash.update(buffer.subarray(0, bytesRead));
        size += bytesRead;
      }
      if (
        size !== expected.bytes ||
        hash.digest('hex') !== expected.sha256 ||
        (await handle.stat()).size !== expected.bytes
      ) {
        throw unavailable();
      }
      return { handle, bytes: expected.bytes };
    } catch (error) {
      await handle.close();
      throw error;
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      throw unavailable();
    throw error;
  }
}
