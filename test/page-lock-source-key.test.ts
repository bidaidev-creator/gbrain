import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __tryReclaimStalePageLockForTests,
  acquirePageLock,
  startPageLockHeartbeat,
  withPageLock,
} from '../src/core/page-lock.ts';

describe('source-qualified page locks', () => {
  test('same slug in default and non-default sources does not contend', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'gbrain-source-lock-'));
    const first = await acquirePageLock('people/alice', { lockRoot, sourceId: 'default' });
    expect(first).not.toBeNull();
    try {
      const second = await acquirePageLock('people/alice', { lockRoot, sourceId: 'source-a' });
      expect(second).not.toBeNull();
      await second?.release();
    } finally {
      await first?.release();
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('case-equivalent slugs in one source contend', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'gbrain-source-lock-case-'));
    const first = await acquirePageLock('People/Alice', { lockRoot, sourceId: 'source-a' });
    expect(first).not.toBeNull();
    try {
      const second = await acquirePageLock('people/alice', { lockRoot, sourceId: 'source-a' });
      expect(second).toBeNull();
    } finally {
      await first?.release();
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('withPageLock heartbeats so a long operation cannot be stolen after TTL', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'gbrain-source-lock-heartbeat-'));
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    let competitor: Awaited<ReturnType<typeof acquirePageLock>> = null;

    const holder = withPageLock(
      'people/heartbeat',
      async () => {
        entered();
        await gate;
      },
      { lockRoot, sourceId: 'default', heartbeatMs: 10 },
    );

    try {
      await started;
      const [lockFile] = readdirSync(lockRoot);
      expect(lockFile).toBeDefined();
      const stale = new Date(Date.now() - 10 * 60 * 1000);
      utimesSync(join(lockRoot, lockFile!), stale, stale);

      // A live holder must refresh the deliberately aged lease before a
      // contender evaluates staleness.
      await Bun.sleep(60);
      competitor = await acquirePageLock('people/heartbeat', {
        lockRoot,
        sourceId: 'default',
      });
      expect(competitor).toBeNull();
    } finally {
      await competitor?.release();
      finish();
      await holder;
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('a raw lock holder can heartbeat across long reconciliation work', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'gbrain-raw-lock-heartbeat-'));
    const holder = await acquirePageLock('people/raw-heartbeat', {
      lockRoot,
      sourceId: 'default',
    });
    expect(holder).not.toBeNull();
    const stopHeartbeat = startPageLockHeartbeat(holder!, 10);
    let competitor: Awaited<ReturnType<typeof acquirePageLock>> = null;
    try {
      const [lockFile] = readdirSync(lockRoot);
      const stale = new Date(Date.now() - 10 * 60 * 1000);
      utimesSync(join(lockRoot, lockFile!), stale, stale);
      await Bun.sleep(60);
      competitor = await acquirePageLock('people/raw-heartbeat', {
        lockRoot,
        sourceId: 'default',
      });
      expect(competitor).toBeNull();
    } finally {
      stopHeartbeat();
      await competitor?.release();
      await holder?.release();
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('a delayed stale observer cannot unlink a freshly reclaimed winner', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'gbrain-stale-reclaim-race-'));
    const staleHolder = await acquirePageLock('people/reclaim-race', {
      lockRoot,
      sourceId: 'default',
    });
    expect(staleHolder).not.toBeNull();
    const [lockFile] = readdirSync(lockRoot);
    const lockPath = join(lockRoot, lockFile!);
    const staleObservation = readFileSync(lockPath, 'utf-8');
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lockPath, stale, stale);

    let winner: Awaited<ReturnType<typeof acquirePageLock>> = null;
    let delayed: Awaited<ReturnType<typeof acquirePageLock>> = null;
    let third: Awaited<ReturnType<typeof acquirePageLock>> = null;
    try {
      winner = await acquirePageLock('people/reclaim-race', {
        lockRoot,
        sourceId: 'default',
      });
      expect(winner).not.toBeNull();

      delayed = __tryReclaimStalePageLockForTests(
        'people/reclaim-race', lockPath, staleObservation,
      );
      expect(delayed).toBeNull();

      third = await acquirePageLock('people/reclaim-race', {
        lockRoot,
        sourceId: 'default',
      });
      expect(third).toBeNull();
    } finally {
      await third?.release();
      await delayed?.release();
      await winner?.release();
      await staleHolder?.release();
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });

  test('an orphaned stale-reaper guard cannot wedge the page lock forever', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'gbrain-stale-reaper-guard-'));
    const staleHolder = await acquirePageLock('people/orphan-reaper', {
      lockRoot, sourceId: 'default',
    });
    expect(staleHolder).not.toBeNull();
    const [lockFile] = readdirSync(lockRoot);
    const lockPath = join(lockRoot, lockFile!);
    const observed = readFileSync(lockPath, 'utf-8');
    const generation = createHash('sha256').update(observed).digest('hex');
    const guardPath = `${lockPath}.reap-${generation}`;
    writeFileSync(guardPath, 'crashed-reclaimer\n');
    const stale = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lockPath, stale, stale);
    utimesSync(guardPath, stale, stale);

    let winner: Awaited<ReturnType<typeof acquirePageLock>> = null;
    try {
      winner = await acquirePageLock('people/orphan-reaper', {
        lockRoot, sourceId: 'default',
      });
      expect(winner).not.toBeNull();
      expect(readdirSync(lockRoot).filter(name => name.includes('.reap-'))).toHaveLength(0);
    } finally {
      await winner?.release();
      await staleHolder?.release();
      rmSync(lockRoot, { recursive: true, force: true });
    }
  });
});
