import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('page lock cross-process atomicity', () => {
  test('a synchronized process fan-out produces exactly one owner', async () => {
    const root = mkdtempSync(join(tmpdir(), 'page-lock-process-'));
    roots.push(root);
    const lockRoot = join(root, 'locks');
    const goPath = join(root, 'go');
    const helperPath = join(root, 'contender.ts');
    const moduleUrl = pathToFileURL(join(import.meta.dir, '../../src/core/page-lock.ts')).href;
    writeFileSync(helperPath, `
      import { existsSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { acquirePageLock } = await import(${JSON.stringify(moduleUrl)});
      const [root, lockRoot, id] = process.argv.slice(2);
      writeFileSync(join(root, 'ready-' + id), '1');
      while (!existsSync(join(root, 'go'))) await Bun.sleep(1);
      const lock = await acquirePageLock('people/alice', {
        lockRoot,
        sourceId: 'default',
        timeoutMs: 0,
      });
      writeFileSync(join(root, 'result-' + id), lock ? 'owned' : 'blocked');
      if (lock) {
        await Bun.sleep(250);
        await lock.release();
      }
    `);

    const count = 12;
    const children = Array.from({ length: count }, (_, i) => Bun.spawn([
      process.execPath,
      helperPath,
      root,
      lockRoot,
      String(i),
    ], { stdout: 'pipe', stderr: 'pipe' }));

    const deadline = Date.now() + 10_000;
    while (
      Array.from({ length: count }, (_, i) => existsSync(join(root, `ready-${i}`)))
        .some(ready => !ready)
    ) {
      if (Date.now() > deadline) throw new Error('contenders did not reach the start barrier');
      await Bun.sleep(5);
    }
    writeFileSync(goPath, 'go');
    const exits = await Promise.all(children.map(child => child.exited));
    expect(exits.every(code => code === 0)).toBe(true);

    const results = Array.from({ length: count }, (_, i) =>
      readFileSync(join(root, `result-${i}`), 'utf-8'),
    );
    expect(results.filter(result => result === 'owned')).toHaveLength(1);
    expect(results.filter(result => result === 'blocked')).toHaveLength(count - 1);
  });
});
