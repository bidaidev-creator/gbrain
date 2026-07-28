import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTakes } from '../src/commands/takes.ts';
import type { BrainEngine, TakeBatchInput } from '../src/core/engine.ts';
import { acquirePageLock } from '../src/core/page-lock.ts';
import { withEnv } from './helpers/with-env.ts';

const tmpRoots: string[] = [];

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeEngine(opts: {
  knownSources?: string[];
  sourcePaths?: Record<string, string | null>;
  syncRepo?: string | null;
} = {}) {
  const added: TakeBatchInput[][] = [];
  const pageLookups: unknown[][] = [];
  const engine = {
    getConfig: async (key: string) => key === 'sync.repo_path' ? (opts.syncRepo ?? null) : null,
    executeRaw: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM sources WHERE id = $1')) {
        // Default (no `knownSources` override): every id "exists", matching
        // the original test's assumption. When `knownSources` is passed,
        // only ids in that list resolve — used to simulate a source that
        // was explicitly requested (via GBRAIN_SOURCE) but isn't registered.
        const id = params[0] as string;
        if (!opts.knownSources) return [{ id, local_path: opts.sourcePaths?.[id] ?? null }];
        return opts.knownSources.includes(id)
          ? [{ id, local_path: opts.sourcePaths?.[id] ?? null }]
          : [];
      }
      if (sql.includes('FROM sources WHERE local_path IS NOT NULL AND id != ')) {
        // resolveSourceId tier 5.5 (sole-non-default-source). No registered
        // sources with a local_path in these tests.
        return [];
      }
      if (sql.includes('FROM sources WHERE local_path IS NOT NULL')) {
        // resolveSourceId tier 4 (registered source whose local_path
        // contains CWD). No registered sources in these tests.
        return [];
      }
      if (sql.includes('FROM pages WHERE slug = $1 AND source_id = $2')) {
        pageLookups.push(params);
        if (params[0] === 'shared/page' && params[1] === 'dept') return [{ id: 22 }];
        if (params[0] === 'shared/page' && params[1] === 'default') return [{ id: 11 }];
        return [];
      }
      if (sql.includes('FROM pages WHERE slug = $1 LIMIT 1')) {
        pageLookups.push(params);
        return [{ id: 11 }];
      }
      return [];
    },
    addTakesBatch: async (rows: TakeBatchInput[]) => {
      added.push(rows);
      return rows.length;
    },
  } as unknown as BrainEngine;
  return { engine, added, pageLookups };
}

describe('gbrain takes CLI source scoping', () => {
  test('a non-default source derives its write path from sources.local_path', async () => {
    const deptDir = mkdtempSync(join(tmpdir(), 'gbrain-takes-dept-'));
    const defaultDir = mkdtempSync(join(tmpdir(), 'gbrain-takes-default-'));
    const home = mkdtempSync(join(tmpdir(), 'gbrain-takes-home-'));
    tmpRoots.push(deptDir, defaultDir, home);
    const { engine } = makeEngine({
      knownSources: ['dept', 'default'],
      sourcePaths: { dept: deptDir, default: defaultDir },
      syncRepo: defaultDir,
    });

    await withEnv({ GBRAIN_SOURCE: 'dept', GBRAIN_HOME: home }, async () => {
      await runTakes(engine, [
        'add', 'shared/page',
        '--claim', 'Dept canonical claim',
        '--kind', 'take',
        '--who', 'self',
      ]);
    });

    expect(readFileSync(join(deptDir, 'shared/page.md'), 'utf-8')).toContain('Dept canonical claim');
    expect(existsSync(join(defaultDir, 'shared/page.md'))).toBe(false);
  });

  test('a source-qualified write rejects --dir pointing at another source checkout', async () => {
    const deptDir = mkdtempSync(join(tmpdir(), 'gbrain-takes-dept-'));
    const defaultDir = mkdtempSync(join(tmpdir(), 'gbrain-takes-default-'));
    const home = mkdtempSync(join(tmpdir(), 'gbrain-takes-home-'));
    tmpRoots.push(deptDir, defaultDir, home);
    const { engine, added } = makeEngine({
      knownSources: ['dept', 'default'],
      sourcePaths: { dept: deptDir, default: defaultDir },
    });

    await withEnv({ GBRAIN_SOURCE: 'dept', GBRAIN_HOME: home }, async () => {
      await expect(runTakes(engine, [
        'add', 'shared/page',
        '--claim', 'Wrong checkout',
        '--kind', 'take',
        '--who', 'self',
        '--dir', defaultDir,
      ])).rejects.toThrow(/does not match source "dept" local_path/);
    });

    expect(added).toHaveLength(0);
    expect(existsSync(join(defaultDir, 'shared/page.md'))).toBe(false);
  });

  test('take and facts writers serialize on the same source-qualified page coordinate', async () => {
    const brainDir = mkdtempSync(join(tmpdir(), 'gbrain-takes-cross-writer-'));
    const home = mkdtempSync(join(tmpdir(), 'gbrain-takes-home-'));
    tmpRoots.push(brainDir, home);
    const { engine, added } = makeEngine({ sourcePaths: { dept: brainDir } });

    await withEnv({ GBRAIN_SOURCE: 'dept', GBRAIN_HOME: home }, async () => {
      const factsLock = await acquirePageLock('shared/page', {
        sourceId: 'dept',
      });
      expect(factsLock).not.toBeNull();
      try {
        const takeWrite = runTakes(engine, [
          'add', 'shared/page',
          '--claim', 'Serialized take',
          '--kind', 'take',
          '--who', 'self',
          '--dir', brainDir,
        ]);
        await new Promise(resolve => setTimeout(resolve, 75));
        expect(added).toHaveLength(0);
        await factsLock?.release();
        await takeWrite;
      } finally {
        await factsLock?.release();
      }
    });

    expect(added).toHaveLength(1);
    expect(readFileSync(join(brainDir, 'shared/page.md'), 'utf-8')).toContain('Serialized take');
  });

  test('add mirrors to the page in GBRAIN_SOURCE, not an arbitrary same-slug page (#2684)', async () => {
    const brainDir = mkdtempSync(join(tmpdir(), 'gbrain-takes-source-'));
    const home = mkdtempSync(join(tmpdir(), 'gbrain-takes-home-'));
    tmpRoots.push(brainDir, home);
    const { engine, added, pageLookups } = makeEngine({ sourcePaths: { dept: brainDir } });

    await withEnv({ GBRAIN_SOURCE: 'dept', GBRAIN_HOME: home }, async () => {
      await runTakes(engine, [
        'add',
        'shared/page',
        '--claim',
        'Dept-scoped claim',
        '--kind',
        'take',
        '--who',
        'self',
        '--dir',
        brainDir,
      ]);
    });

    expect(pageLookups).toEqual([['shared/page', 'dept']]);
    expect(added).toHaveLength(1);
    expect(added[0]![0]!.page_id).toBe(22);

    const written = join(brainDir, 'shared/page.md');
    expect(existsSync(written)).toBe(true);
    expect(readFileSync(written, 'utf-8')).toContain('Dept-scoped claim');
  });

  test('add with no source configuration at all still resolves cleanly (no regression)', async () => {
    const brainDir = mkdtempSync(join(tmpdir(), 'gbrain-takes-source-'));
    const home = mkdtempSync(join(tmpdir(), 'gbrain-takes-home-'));
    tmpRoots.push(brainDir, home);
    const { engine, added, pageLookups } = makeEngine();

    // No GBRAIN_SOURCE, no dotfile, no registered local_path match, no
    // sources.default config, no sole non-default source — resolveSourceId
    // falls through every tier to the seeded 'default' source (tier 6) and
    // never throws. `resolveTakesSourceId` must resolve, not error.
    await withEnv({ GBRAIN_SOURCE: undefined, GBRAIN_HOME: home }, async () => {
      await runTakes(engine, [
        'add',
        'shared/page',
        '--claim',
        'Unscoped-default claim',
        '--kind',
        'take',
        '--who',
        'self',
        '--dir',
        brainDir,
      ]);
    });

    expect(pageLookups).toEqual([['shared/page', 'default']]);
    expect(added).toHaveLength(1);
    expect(added[0]![0]!.page_id).toBe(11);
  });

  test('add fails closed (blocks the write) when GBRAIN_SOURCE names a source that does not resolve (#2684 residual)', async () => {
    const brainDir = mkdtempSync(join(tmpdir(), 'gbrain-takes-source-'));
    const home = mkdtempSync(join(tmpdir(), 'gbrain-takes-home-'));
    tmpRoots.push(brainDir, home);
    // 'ghost' is a well-formed source id (passes SOURCE_ID_RE) but is not a
    // registered source — resolveSourceId's assertSourceExists throws.
    const { engine, added, pageLookups } = makeEngine({ knownSources: ['dept', 'default'] });

    await withEnv({ GBRAIN_SOURCE: 'ghost', GBRAIN_HOME: home }, async () => {
      await expect(
        runTakes(engine, [
          'add',
          'shared/page',
          '--claim',
          'Should never land',
          '--kind',
          'take',
          '--who',
          'self',
          '--dir',
          brainDir,
        ]),
      ).rejects.toThrow(/Source "ghost" not found/);
    });

    // Fail-closed: the write must be blocked entirely, not silently
    // downgraded to an unscoped cross-source lookup.
    expect(pageLookups).toHaveLength(0);
    expect(added).toHaveLength(0);
    expect(existsSync(join(brainDir, 'shared/page.md'))).toBe(false);
  });
});
