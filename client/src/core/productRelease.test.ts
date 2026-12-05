/// <reference types="node" />
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getChangelogPageContent, getChangelogReleaseId } from '@/presentation/pages/changelogContent';
import { CURRENT_RELEASE, getReleaseDate, LATEST_CHANGELOG_UPDATE, releaseAnchorId } from './productRelease';

const root = path.resolve(process.cwd(), '..');

describe('published product release', () => {
  it('matches the three product manifests and both version fields of each lockfile', () => {
    expect(CURRENT_RELEASE).toEqual({ version: '1.6.7', tag: 'v1.6.7', date: '2026-09-02' });
    for (const directory of ['.', 'client', 'server']) {
      const manifestPath = path.join(directory, 'package.json');
      const lockPath = path.join(directory, 'package-lock.json');
      const manifest = JSON.parse(readFileSync(path.join(root, manifestPath), 'utf8')) as { version: string };
      const lock = JSON.parse(readFileSync(path.join(root, lockPath), 'utf8')) as {
        version?: string;
        packages?: Record<string, { version?: string }>;
      };

      expect(manifest.version, manifestPath).toBe(CURRENT_RELEASE.version);
      expect(lock.version, lockPath).toBe(CURRENT_RELEASE.version);
      expect(lock.packages?.['']?.version, `${lockPath} packages[""]`).toBe(CURRENT_RELEASE.version);
    }
  });

  it.each([
    ['v1.6.7', 'release-v1-6-7'],
    ['v1.0.0', 'release-v1-0-0'],
    ['v1.6.0-alpha', 'release-v1-6-0-alpha'],
    ['2.10.3', 'release-2-10-3'],
  ])('creates the shared stable changelog anchor for %s', (version, anchor) => {
    expect(releaseAnchorId(version)).toBe(anchor);
  });

  it.each(['vi', 'en'] as const)('uses shared release anchors for every %s changelog entry', lang => {
    const { releases } = getChangelogPageContent(lang);
    const ids = releases.map(getChangelogReleaseId);
    expect(ids[0]).toBe(releaseAnchorId(LATEST_CHANGELOG_UPDATE.publishedOn));
    expect(releases[0].version).toBe(LATEST_CHANGELOG_UPDATE.version);
    expect(ids).toContain('release-v1-6-7');
    expect(new Set(ids).size).toBe(releases.length);
    expect(ids.every(id => /^release-[a-zA-Z0-9-]+$/.test(id))).toBe(true);
  });

  it('keeps the exact published day at the original version anchor', () => {
    const date = new Date(`${CURRENT_RELEASE.date}T00:00:00Z`);
    for (const lang of ['vi', 'en'] as const) {
      const expected = new Intl.DateTimeFormat(lang === 'vi' ? 'vi-VN' : 'en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(date);
      expect(getReleaseDate(lang)).toBe(expected);
      const release = getChangelogPageContent(lang).releases.find(
        entry => getChangelogReleaseId(entry) === releaseAnchorId(CURRENT_RELEASE.tag),
      );
      expect(release?.version).toBe(CURRENT_RELEASE.tag);
      expect(release?.date).toBe(expected);
    }
    expect(getReleaseDate('vi')).not.toBe(getReleaseDate('en'));
    expect(getReleaseDate('en')).toBe('September 2, 2026');
    expect(CURRENT_RELEASE.date).not.toBe('2026-11-07');
  });
});
