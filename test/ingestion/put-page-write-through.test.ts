/**
 * put_page write-through tests (v0.38).
 *
 * Verifies that put_page writes the markdown file to disk alongside the
 * DB row when sync.repo_path is configured. Trust gating: subagent
 * sandbox writes stay DB-only; dry-run stays DB-only; missing-repo
 * stays DB-only.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFile, replayCanonicalFile } from '../../src/core/import-file.ts';
import { resolvePageWriteTarget } from '../../src/core/write-through.ts';
import { withPageLock } from '../../src/core/page-lock.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { operations, OperationError } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/operations.ts';
import { resetGateway } from '../../src/core/ai/gateway.ts';

let engine: PGLiteEngine;
let tmpRoot: string;
let brainDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  // Don't leak the reset-state to sibling files in the same bun shard
  // (the v0.40.4.1 gateway state-leak class). beforeEach already reset
  // for our own tests; this is defense for the next file's siblings.
  resetGateway();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  // CI fix: put_page's handler at src/core/operations.ts:622 computes
  // `noEmbed = !isAvailable('embedding')`. When the gateway has been
  // configured by a sibling test (or by the cli.ts module-load path
  // reading .env.testing) with a fake/stale ZEROENTROPY_API_KEY,
  // isAvailable returns true → put_page tries to embed → the real
  // ZeroEntropy API returns 401 in CI. This test exercises write-through
  // behavior, not embedding. Reset the gateway so isAvailable returns
  // false → noEmbed=true → no network call.
  resetGateway();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-wt-'));
  brainDir = path.join(tmpRoot, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
  // Wire sync.repo_path so write-through can find the repo.
  await engine.setConfig('sync.repo_path', brainDir);
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const captureLogger = () => {
  const messages: Array<{ level: string; msg: string }> = [];
  return {
    logger: {
      info: (msg: string) => messages.push({ level: 'info', msg }),
      warn: (msg: string) => messages.push({ level: 'warn', msg }),
      error: (msg: string) => messages.push({ level: 'error', msg }),
    },
    messages,
  };
};

function makeCtx(overrides: Partial<OperationContext> = {}): OperationContext {
  const { logger } = captureLogger();
  return {
    engine,
    config: { engine: 'pglite' as const },
    logger,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  };
}

const putPage = operations.find((o) => o.name === 'put_page')!;

describe('put_page write-through — happy path', () => {
  test('writes the markdown file to disk at brainDir/<slug>.md', async () => {
    const ctx = makeCtx();
    const content = '---\ntitle: Test\n---\n\n# WT body';
    const result = (await putPage.handler(ctx, { slug: 'inbox/test-wt-1', content })) as {
      slug: string;
      write_through?: { written: boolean; path?: string };
    };
    expect(result.write_through?.written).toBe(true);
    const expectedPath = path.join(brainDir, 'inbox/test-wt-1.md');
    expect(result.write_through?.path).toBe(expectedPath);
    expect(fs.existsSync(expectedPath)).toBe(true);
    const onDisk = fs.readFileSync(expectedPath, 'utf8');
    expect(onDisk).toContain('WT body');
  });

  test('normalization-changing slug uses the already-held canonical lock', async () => {
    const result = (await putPage.handler(makeCtx(), {
      slug: 'Inbox/Mixed-Lock',
      content: '---\ntitle: Mixed lock\n---\n\nnormalized body',
    })) as { slug: string; write_through?: { written: boolean; path?: string } };

    expect(result.slug).toBe('inbox/mixed-lock');
    expect(result.write_through?.written).toBe(true);
    expect(result.write_through?.path).toBe(path.join(brainDir, 'inbox/mixed-lock.md'));
  }, 35_000);

  test('stamps provenance frontmatter (ingested_via=put_page for local CLI)', async () => {
    const ctx = makeCtx({ remote: false });
    const result = (await putPage.handler(ctx, {
      slug: 'inbox/provenance',
      content: '---\ntitle: P\n---\n\nbody',
    })) as { write_through?: { written: boolean; path?: string } };
    expect(result.write_through?.written).toBe(true);
    const onDisk = fs.readFileSync(result.write_through!.path!, 'utf8');
    expect(onDisk).toMatch(/ingested_via:\s*put_page/);
    expect(onDisk).toMatch(/ingested_at:/);
  });

  test('MCP/remote callers get ingested_via=mcp:put_page', async () => {
    const ctx = makeCtx({ remote: true });
    const result = (await putPage.handler(ctx, {
      slug: 'inbox/mcp-prov',
      content: '---\ntitle: Q\n---\n\nbody',
    })) as { write_through?: { written: boolean; path?: string } };
    expect(result.write_through?.written).toBe(true);
    const onDisk = fs.readFileSync(result.write_through!.path!, 'utf8');
    // YAML quotes strings containing `:` so the literal frontmatter line
    // is `ingested_via: 'mcp:put_page'`. Match the value substring.
    expect(onDisk).toMatch(/ingested_via:\s*['"]?mcp:put_page['"]?/);
  });

  test('remote root slug writes beneath the sealed mcp/pages namespace', async () => {
    const slug = 'acme-example-remote-note';
    const result = (await putPage.handler(makeCtx({ remote: true, originProfile: 'profile-b' }), {
      slug,
      content: '---\ntitle: Remote note\ntype: concept\n---\n\nbody',
    })) as { write_through?: { written: boolean; path?: string } };

    const expectedPath = path.join(brainDir, 'mcp/pages', `${slug}.md`);
    expect(result.write_through).toMatchObject({ written: true, path: expectedPath });
    expect(fs.existsSync(path.join(brainDir, `${slug}.md`))).toBe(false);
    const onDisk = fs.readFileSync(expectedPath, 'utf8');
    expect(onDisk).toMatch(new RegExp(`^slug: ${slug}$`, 'm'));
    expect(onDisk).toMatch(/^origin_profile: profile-b$/m);
    expect(await resolvePageWriteTarget(engine, slug, 'default')).toEqual({
      ok: true,
      filePath: expectedPath,
      writeRoot: brainDir,
    });
  });

  test('sealed root-MCP artifact imports back to its original database slug', async () => {
    const slug = 'acme-example-round-trip';
    const result = (await putPage.handler(makeCtx({ remote: true }), {
      slug,
      content: '---\ntitle: Round trip\ntype: concept\n---\n\ncanonical body',
    })) as { write_through?: { written: boolean; path?: string } };
    const artifact = result.write_through?.path;
    expect(artifact).toBe(path.join(brainDir, 'mcp/pages', `${slug}.md`));

    const synced = await importFile(engine, artifact!, `mcp/pages/${slug}.md`, {
      noEmbed: true,
      inferFrontmatter: false,
      sourceId: 'default',
    });
    expect(synced.slug).toBe(slug);

    await engine.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]);
    const imported = await replayCanonicalFile(engine, artifact!, `mcp/pages/${slug}.md`, {
      noEmbed: true,
      inferFrontmatter: false,
      sourceId: 'default',
    });

    expect(imported.status).toBe('imported');
    expect(imported.slug).toBe(slug);
    const restored = await engine.getPage(slug, { sourceId: 'default' });
    expect(restored).not.toBeNull();
    expect(restored?.source_kind).toBe('mcp:put_page');
    expect(await engine.getPage(`mcp/pages/${slug}`, { sourceId: 'default' })).toBeNull();

    const resynced = await importFile(engine, artifact!, `mcp/pages/${slug}.md`, {
      noEmbed: true,
      inferFrontmatter: false,
      sourceId: 'default',
    });
    expect(resynced.error).toBeUndefined();
  });

  test('serializes the DB page write before a competing fence mutation', async () => {
    const slug = 'people/put-page-lock-order';
    const initial = (await putPage.handler(makeCtx(), {
      slug,
      content: '---\ntitle: Lock order\ntype: person\n---\n\ninitial body',
    })) as { write_through?: { path?: string } };
    const artifact = initial.write_through?.path;
    expect(artifact).toBeTruthy();

    let transactionStarted!: () => void;
    const transactionSeen = new Promise<void>((resolve) => { transactionStarted = resolve; });
    let releaseTransaction!: () => void;
    const transactionGate = new Promise<void>((resolve) => { releaseTransaction = resolve; });
    const guardedEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (fn: Parameters<typeof engine.transaction>[0]) => {
            transactionStarted();
            await transactionGate;
            return target.transaction(fn);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const putPromise = putPage.handler(makeCtx({ engine: guardedEngine }), {
      slug,
      content: '---\ntitle: Lock order\ntype: person\n---\n\nupdated body',
    });
    await transactionSeen;

    let mutationEntered = false;
    const mutationPromise = withPageLock(slug, async () => {
      mutationEntered = true;
      fs.appendFileSync(artifact!, '\n<!-- competing-fence-mutation -->\n');
    }, { sourceId: 'default' });
    await Bun.sleep(100);
    releaseTransaction();
    await putPromise;
    await mutationPromise;

    expect(mutationEntered).toBe(true);
    expect(fs.readFileSync(artifact!, 'utf8')).toContain('competing-fence-mutation');
  });
});

describe('put_page write-through — trust gating', () => {
  test('subagent sandbox write (viaSubagent without allowedSlugPrefixes) stays DB-only', async () => {
    const ctx = makeCtx({
      remote: true,
      viaSubagent: true,
      subagentId: 42,
      // No allowedSlugPrefixes — sandbox writes only.
    });
    const result = (await putPage.handler(ctx, {
      slug: 'wiki/agents/42/scratch',
      content: '---\ntitle: S\n---\n\nbody',
    })) as { write_through?: { written: boolean; skipped?: string } };
    expect(result.write_through?.written).toBe(false);
    expect(result.write_through?.skipped).toBe('subagent_sandbox');
    expect(fs.existsSync(path.join(brainDir, 'wiki/agents/42/scratch.md'))).toBe(false);
  });

  test('trusted-workspace subagent (viaSubagent + allowedSlugPrefixes) writes through', async () => {
    const ctx = makeCtx({
      remote: true,
      viaSubagent: true,
      subagentId: 7,
      allowedSlugPrefixes: ['wiki/personal/reflections/*'],
    });
    const result = (await putPage.handler(ctx, {
      slug: 'wiki/personal/reflections/note',
      content: '---\ntitle: R\n---\n\nreflection',
    })) as { write_through?: { written: boolean; path?: string } };
    expect(result.write_through?.written).toBe(true);
    expect(fs.existsSync(result.write_through!.path!)).toBe(true);
  });

  test('dry-run stays DB-only (early-return before importFromContent)', async () => {
    const ctx = makeCtx({ dryRun: true });
    const result = (await putPage.handler(ctx, {
      slug: 'inbox/dryrun',
      content: '---\ntitle: D\n---\n\nbody',
    })) as { dry_run?: boolean; write_through?: { skipped?: string } };
    // put_page's existing handler short-circuits on dry-run BEFORE
    // importFromContent, so write_through never fires. The legacy dry_run
    // contract is what callers see.
    expect(result.dry_run).toBe(true);
    expect(fs.existsSync(path.join(brainDir, 'inbox/dryrun.md'))).toBe(false);
  });
});

describe('put_page write-through — config edge cases', () => {
  test('repo not configured → skipped no_repo_configured', async () => {
    // No deleteConfig helper; remove via raw SQL.
    await engine.executeRaw("DELETE FROM config WHERE key = 'sync.repo_path'");
    const ctx = makeCtx();
    const result = (await putPage.handler(ctx, {
      slug: 'inbox/no-repo',
      content: '---\ntitle: N\n---\n\nbody',
    })) as { write_through?: { skipped?: string } };
    expect(result.write_through?.skipped).toBe('no_repo_configured');
  });

  test('repo path points at a missing directory → put_page rejects, no orphan row', async () => {
    await engine.setConfig('sync.repo_path', path.join(tmpRoot, 'does-not-exist'));
    const ctx = makeCtx();
    await expect(
      putPage.handler(ctx, {
        slug: 'inbox/missing-repo',
        content: '---\ntitle: M\n---\n\nbody',
      }),
    ).rejects.toBeInstanceOf(OperationError);
    expect(await ctx.engine.getPage('inbox/missing-repo', { sourceId: 'default' })).toBeNull();
  });
});

describe('put_page write-through — multi-source filing', () => {
  test('non-default source lands at brainDir/.sources/<id>/<slug>.md', async () => {
    // Create a non-default source row first. Schema fields: id (PK),
    // name (UNIQUE), plus the v0.26.5 archive columns with defaults.
    await engine.executeRaw(
      "INSERT INTO sources (id, name) VALUES ('team-x', 'team-x')",
    );
    const ctx = makeCtx({ sourceId: 'team-x' });
    const result = (await putPage.handler(ctx, {
      slug: 'shared/page',
      content: '---\ntitle: X\n---\n\nbody',
    })) as { write_through?: { written: boolean; path?: string } };
    expect(result.write_through?.written).toBe(true);
    expect(result.write_through?.path).toBe(path.join(brainDir, '.sources/team-x/shared/page.md'));
    expect(fs.existsSync(result.write_through!.path!)).toBe(true);
  });
});

describe('put_page write-through — failure isolation', () => {
  test('disk-write failure rejects the call and rolls back the new page (no index-only orphan)', async () => {
    // Point the config at a path that exists but isn't writable so the
    // write fails. Best portable trick: a regular file (writeFileSync to
    // a path inside a regular file fails with ENOTDIR).
    const blockFile = path.join(tmpRoot, 'block');
    fs.writeFileSync(blockFile, 'i am a file, not a dir');
    await engine.setConfig('sync.repo_path', blockFile);

    const ctx = makeCtx();
    await expect(
      putPage.handler(ctx, {
        slug: 'inbox/fail-isolated',
        content: '---\ntitle: F\n---\n\nbody',
      }),
    ).rejects.toBeInstanceOf(OperationError);

    // The markdown file is the system of record; a page that only exists
    // as a DB row is an orphan the caller can't see or fix. Since this was
    // a brand-new slug, the failed write is rolled back entirely.
    const page = await engine.getPage('inbox/fail-isolated');
    expect(page).toBeNull();
  });
});
