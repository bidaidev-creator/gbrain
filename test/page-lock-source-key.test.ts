import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquirePageLock } from '../src/core/page-lock.ts';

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
});
