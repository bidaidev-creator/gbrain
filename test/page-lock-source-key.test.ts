import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { acquirePageLock, withPageLock } from '../src/core/page-lock.ts';

describe('source-qualified page locks', () => {
  test('same slug in different sources does not contend', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'source-page-lock-'));
    const first = await acquirePageLock('people/alice', {
      lockRoot,
      sourceId: 'source-a',
    } as Parameters<typeof acquirePageLock>[1]);
    expect(first).not.toBeNull();

    try {
      const second = await acquirePageLock('people/alice', {
        lockRoot,
        sourceId: 'source-b',
      } as Parameters<typeof acquirePageLock>[1]);
      expect(second).not.toBeNull();
      await second?.release();
    } finally {
      await first?.release();
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('equivalent normalized slugs in one source share a lock', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'source-page-lock-normalized-'));
    const upper = await acquirePageLock('People/Alice', {
      lockRoot,
      sourceId: 'source-a',
    });
    expect(upper).not.toBeNull();
    try {
      const lower = await acquirePageLock('people/alice', {
        lockRoot,
        sourceId: 'source-a',
      });
      expect(lower).toBeNull();
      await lower?.release();
    } finally {
      await upper?.release();
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('an old handle cannot release a replacement lock owned by the same pid', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'source-page-lock-token-'));
    const slug = 'people/alice';
    const sourceId = 'source-a';
    const coordinate = JSON.stringify([sourceId, slug]);
    const lockPath = join(
      lockRoot,
      `${createHash('sha256').update(coordinate).digest('hex')}.lock`,
    );
    const first = await acquirePageLock(slug, { lockRoot, sourceId });
    expect(first).not.toBeNull();

    try {
      writeFileSync(
        lockPath,
        `${process.pid}\nreplacement-owner-token\n${new Date().toISOString()}\n`,
      );
      await first?.release();
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('malformed lock records always fail closed', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'source-page-lock-malformed-'));
    const slug = 'people/malformed';
    const sourceId = 'source-a';
    const coordinate = JSON.stringify([sourceId, slug]);
    const lockPath = join(
      lockRoot,
      `${createHash('sha256').update(coordinate).digest('hex')}.lock`,
    );
    mkdirSync(lockRoot, { recursive: true });
    writeFileSync(lockPath, 'partially-written-owner');
    try {
      const fresh = await acquirePageLock(slug, { lockRoot, sourceId });
      expect(fresh).toBeNull();

      const old = new Date(Date.now() - 10_000);
      utimesSync(lockPath, old, old);
      const stale = await acquirePageLock(slug, { lockRoot, sourceId });
      expect(stale).toBeNull();
    } finally {
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('an orphaned stale-reaper lock cannot permanently wedge the page', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'source-page-lock-orphan-reap-'));
    const slug = 'people/orphan-reap';
    const sourceId = 'source-a';
    const coordinate = JSON.stringify([sourceId, slug]);
    const lockPath = join(
      lockRoot,
      `${createHash('sha256').update(coordinate).digest('hex')}.lock`,
    );
    mkdirSync(lockRoot, { recursive: true });
    const deadPid = spawnSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf-8' }).stdout.trim();
    writeFileSync(lockPath, `${deadPid}\n`);
    const old = new Date(Date.now() - 2_000);
    utimesSync(lockPath, old, old);
    writeFileSync(`${lockPath}.reap`, `999999998\ndead-reaper\n${new Date().toISOString()}\n`);
    try {
      const acquired = await acquirePageLock(slug, { lockRoot, sourceId, timeoutMs: 2_000 });
      expect(acquired).not.toBeNull();
      await acquired?.release();
    } finally {
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('withPageLock renews ownership before a short test TTL expires', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'source-page-lock-heartbeat-'));
    const slug = 'people/heartbeat';
    const sourceId = 'source-a';
    const coordinate = JSON.stringify([sourceId, slug]);
    const lockPath = join(
      lockRoot,
      `${createHash('sha256').update(coordinate).digest('hex')}.lock`,
    );
    try {
      let competingOwner = true;
      let heartbeatAdvancedMtime = false;
      await withPageLock(
        slug,
        async () => {
          const initialMtime = statSync(lockPath).mtimeMs;
          await new Promise(resolve => setTimeout(resolve, 90));
          heartbeatAdvancedMtime = statSync(lockPath).mtimeMs > initialMtime;
          const contender = await acquirePageLock(slug, {
            lockRoot,
            sourceId,
            staleMs: 50,
          });
          competingOwner = contender !== null;
          await contender?.release();
        },
        { lockRoot, sourceId, staleMs: 50, heartbeatMs: 10 },
      );
      expect(heartbeatAdvancedMtime).toBe(true);
      expect(competingOwner).toBe(false);
    } finally {
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });
});
