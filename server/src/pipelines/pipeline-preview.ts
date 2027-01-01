import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { NotFoundException } from '@nestjs/common';
import { isUUID } from 'class-validator';

const MAX_PREVIEW_FILE_BYTES = 128 * 1024;

export async function readPipelinePreview(
  workerRoot: string | undefined,
  runId: string,
  stepId: string,
  rejected = false,
): Promise<unknown> {
  const unavailable = () =>
    new NotFoundException('Pipeline step preview is unavailable');
  if (
    !workerRoot ||
    !isAbsolute(workerRoot) ||
    !isUUID(runId, '4') ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(stepId)
  ) {
    throw unavailable();
  }
  try {
    const file = join(
      await realpath(workerRoot),
      'runs',
      runId,
      rejected ? 'rejected-preview.json' : 'preview.json',
    );
    const info = await lstat(file);
    if (
      !info.isFile() ||
      info.size > MAX_PREVIEW_FILE_BYTES ||
      (await realpath(file)) !== file
    ) {
      throw unavailable();
    }
    const previews: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (
      typeof previews !== 'object' ||
      previews === null ||
      !Object.hasOwn(previews, stepId)
    ) {
      throw unavailable();
    }
    return (previews as Record<string, unknown>)[stepId];
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error instanceof Error && 'code' in error && error.code === 'ENOENT')
    ) {
      throw unavailable();
    }
    throw error;
  }
}
