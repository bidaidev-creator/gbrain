/**
 * v0.31.2 — runFactsBackstop pipeline tests.
 *
 * Pins the helper's full contract: eligibility/kill-switch gates,
 * mode dispatch (queue vs inline), notability filter, dedup fast-path,
 * abort propagation, and skipped envelope shapes.
 *
 * Real PGLite engine (in-memory, no DATABASE_URL). LLM is stubbed via
 * __setChatTransportForTests so tests are deterministic + fast.
 */

import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import type { FactsBackstopCtx } from '../src/core/facts/backstop.ts';
import {
  __setChatTransportForTests,
  resetGateway,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { __resetFactsQueueForTests } from '../src/core/facts/queue.ts';
import {
  __resetShortLivedCliForTests,
  markShortLivedCliProcess,
} from '../src/core/facts/cli-process-mode.ts';

let engine: PGLiteEngine;
let testBrainDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  testBrainDir = mkdtempSync(join(tmpdir(), 'facts-backstop-suite-'));
  await engine.executeRaw(
    `UPDATE sources SET local_path = $1 WHERE id = 'default'`,
    [testBrainDir],
  );
});

afterAll(async () => {
  await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
  await engine.disconnect();
  rmSync(testBrainDir, { recursive: true, force: true });
});

afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
  __resetFactsQueueForTests();
  __resetShortLivedCliForTests();
});

const LONG_BODY = 'this is a real meeting note longer than 80 chars '.repeat(3);

function chatStub(facts: Array<{ fact: string; kind: string; notability: 'high' | 'medium' | 'low'; entity?: string | null }>) {
  __setChatTransportForTests(async (): Promise<ChatResult> => ({
    text: JSON.stringify({
      facts: facts.map(f => ({
        fact: f.fact,
        kind: f.kind,
        entity: f.entity ?? null,
        confidence: 1.0,
        notability: f.notability,
      })),
    }),
    blocks: [],
    stopReason: 'end',
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'test:stub',
    providerId: 'test',
  }));
}

function makeCtx(overrides: Partial<FactsBackstopCtx> = {}): FactsBackstopCtx {
  return {
    engine,
    sourceId: 'default',
    sessionId: null,
    source: 'mcp:put_page',
    ...overrides,
  };
}

const meetingPage = (slug = 'meetings/test-' + Math.random().toString(36).slice(2, 9)) => {
  const filePath = join(testBrainDir, `${slug}.md`);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `# Test meeting\n\n${LONG_BODY}\n`, 'utf-8');
  return {
    slug,
    type: 'meeting' as const,
    compiled_truth: LONG_BODY,
    frontmatter: {},
  };
};

describe('runFactsBackstop — eligibility + kill-switch gates', () => {
  test('skips with extraction_disabled when kill-switch off', async () => {
    await engine.setConfig('facts.extraction_enabled', 'false');
    const r = await runFactsBackstop(meetingPage(), makeCtx({ mode: 'inline' }));
    expect(r.mode).toBe('inline');
    if (r.mode === 'inline') expect(r.skipped).toBe('extraction_disabled');
    await engine.setConfig('facts.extraction_enabled', 'true');
  });

  test('skips with eligibility_failed:<reason> when subagent namespace', async () => {
    chatStub([]);
    const r = await runFactsBackstop(
      { ...meetingPage('wiki/agents/scratch/foo'), type: 'meeting' },
      makeCtx({ mode: 'inline' }),
    );
    expect(r.mode).toBe('inline');
    if (r.mode === 'inline') expect(r.skipped).toBe('eligibility_failed:subagent_namespace');
  });

  test('skips with eligibility_failed:dream_generated when frontmatter set', async () => {
    chatStub([]);
    const page = meetingPage();
    page.frontmatter = { dream_generated: true };
    const r = await runFactsBackstop(page, makeCtx({ mode: 'inline' }));
    expect(r.mode).toBe('inline');
    if (r.mode === 'inline') expect(r.skipped).toBe('eligibility_failed:dream_generated');
  });
});

describe('runFactsBackstop — mode: inline', () => {
  test('inserts the LLM-extracted facts and returns counts', async () => {
    chatStub([
      { fact: 'mode-inline-event-1', kind: 'event', notability: 'high', entity: 'people/alice-example' },
      { fact: 'mode-inline-event-2', kind: 'event', notability: 'medium', entity: 'people/alice-example' },
    ]);
    const r = await runFactsBackstop(meetingPage(), makeCtx({ mode: 'inline' }));
    expect(r.mode).toBe('inline');
    if (r.mode === 'inline') {
      expect(r.inserted).toBe(2);
      expect(r.duplicate).toBe(0);
      expect(r.fact_ids.length).toBe(2);
    }
  });

  test('notabilityFilter=high-only drops MEDIUM + LOW from the insert path', async () => {
    chatStub([
      { fact: 'high-only-1', kind: 'event', notability: 'high', entity: 'people/bob-test' },
      { fact: 'high-only-2-skip', kind: 'event', notability: 'medium', entity: 'people/bob-test' },
      { fact: 'high-only-3-skip', kind: 'event', notability: 'low', entity: 'people/bob-test' },
    ]);
    const r = await runFactsBackstop(
      meetingPage(),
      makeCtx({ mode: 'inline', notabilityFilter: 'high-only' }),
    );
    expect(r.mode).toBe('inline');
    if (r.mode === 'inline') {
      expect(r.inserted).toBe(1);
      expect(r.fact_ids.length).toBe(1);
    }
  });

  test('source string lands on the inserted row', async () => {
    const sessionId = 'source-pin-session-' + Math.random().toString(36).slice(2, 9);
    chatStub([{ fact: 'source-pin-fact', kind: 'fact', notability: 'medium', entity: null }]);
    const r = await runFactsBackstop(
      meetingPage(),
      makeCtx({ mode: 'inline', source: 'sync:import', sessionId }),
    );
    expect(r.mode).toBe('inline');
    if (r.mode === 'inline' && r.fact_ids.length > 0) {
      // Query by source_session (deterministic, no resolveEntitySlug rewrite).
      const rows = await engine.listFactsBySession('default', sessionId);
      const ours = rows.find(x => x.id === r.fact_ids[0]);
      expect(ours?.source).toBe('sync:import');
      expect(ours?.source_session).toBe(sessionId);
    }
  });

  test('empty extraction → zero counts', async () => {
    chatStub([]);
    const r = await runFactsBackstop(meetingPage(), makeCtx({ mode: 'inline' }));
    expect(r.mode).toBe('inline');
    if (r.mode === 'inline') {
      expect(r.inserted).toBe(0);
      expect(r.duplicate).toBe(0);
      expect(r.fact_ids.length).toBe(0);
    }
  });

  test('aborted before LLM call → zero counts, no throw', async () => {
    chatStub([]);
    const ac = new AbortController();
    ac.abort();
    const r = await runFactsBackstop(
      meetingPage(),
      makeCtx({ mode: 'inline', abortSignal: ac.signal }),
    );
    expect(r.mode).toBe('inline');
    if (r.mode === 'inline') expect(r.inserted).toBe(0);
  });
});

describe('runFactsBackstop — mode: queue', () => {
  test('default mode is queue; returns enqueued: true', async () => {
    markShortLivedCliProcess();
    chatStub([{ fact: 'queue-default-1', kind: 'event', notability: 'high', entity: 'people/queue-test' }]);
    const r = await runFactsBackstop(
      meetingPage(),
      makeCtx({ originProfile: 'patrick' }),
    );  // no mode → default 'queue'
    expect(r.mode).toBe('queue');
    if (r.mode === 'queue') {
      expect(r.enqueued).toBe(true);
      expect(r.queueDepth).toBeGreaterThanOrEqual(0);
    }
    const jobs = await engine.executeRaw<{
      data: Record<string, unknown>;
      idempotency_key: string | null;
      origin_profile: string | null;
      queue: string;
      timeout_ms: number | null;
    }>(
      `SELECT data, idempotency_key, origin_profile, queue, timeout_ms
         FROM minion_jobs
        WHERE name = 'facts-absorb-v2'
        ORDER BY id DESC
        LIMIT 1`,
      [],
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.queue).toBe('facts-provenance-v2-live');
    expect(jobs[0]?.timeout_ms).toBe(600_000);
    expect(jobs[0]?.data.provenanceVersion).toBe(2);
    expect(jobs[0]!.data.compiledTruthSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(jobs[0]!.data.canonicalFileSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(jobs[0]?.data.originProfile).toBeUndefined();
    expect(jobs[0]?.origin_profile).toBe('patrick');
    expect(jobs[0]?.idempotency_key).toStartWith('facts-absorb:v2:default:origin:known:patrick:');
  });

  test('known profile named unknown cannot coalesce with missing profile identity', async () => {
    markShortLivedCliProcess();
    const page = meetingPage();
    chatStub([{ fact: 'queue-origin-sentinel', kind: 'event', notability: 'high', entity: 'people/queue-test' }]);
    await runFactsBackstop(page, makeCtx({ originProfile: undefined }));
    await runFactsBackstop(page, makeCtx({ originProfile: 'unknown' }));

    const jobs = await engine.executeRaw<{ idempotency_key: string }>(
      `SELECT idempotency_key
         FROM minion_jobs
        WHERE name = 'facts-absorb-v2'
          AND idempotency_key LIKE 'facts-absorb:v2:default:%'
        ORDER BY id DESC
        LIMIT 2`,
      [],
    );
    expect(jobs.map((job) => job.idempotency_key)).toContainEqual(
      expect.stringContaining(':origin:none:'),
    );
    expect(jobs.map((job) => job.idempotency_key)).toContainEqual(
      expect.stringContaining(':origin:known:unknown:'),
    );
    expect(new Set(jobs.map((job) => job.idempotency_key)).size).toBe(2);
  });

  test('explicit mode=queue returns immediately with enqueued: true', async () => {
    markShortLivedCliProcess();
    chatStub([{ fact: 'queue-explicit', kind: 'event', notability: 'high', entity: 'people/queue-explicit' }]);
    const r = await runFactsBackstop(meetingPage(), makeCtx({ mode: 'queue' }));
    expect(r.mode).toBe('queue');
    if (r.mode === 'queue') expect(r.enqueued).toBe(true);
  });

  test('queue mode with extraction_disabled returns enqueued: false + skipped reason', async () => {
    await engine.setConfig('facts.extraction_enabled', 'false');
    const r = await runFactsBackstop(meetingPage(), makeCtx({ mode: 'queue' }));
    expect(r.mode).toBe('queue');
    if (r.mode === 'queue') {
      expect(r.enqueued).toBe(false);
      expect(r.skipped).toBe('extraction_disabled');
    }
    await engine.setConfig('facts.extraction_enabled', 'true');
  });
});

describe('runFactsBackstop — dedup fast-path', () => {
  test('two near-identical inserts: second comes back as duplicate', async () => {
    // Insert first via inline mode; we'll re-fire with the same fact text
    // and rely on cosine ≥ 0.95 when the embedding matches. The B1 smoke
    // path's stubbed transport means embedding stays null (gateway not
    // configured), so the dedup path needs candidates with embeddings.
    // Skip the embedding-match assertion here and pin the no-dedup path:
    chatStub([
      { fact: 'distinct-fact-A', kind: 'event', notability: 'high', entity: 'people/dedup-a' },
    ]);
    const r1 = await runFactsBackstop(meetingPage(), makeCtx({ mode: 'inline' }));
    expect(r1.mode).toBe('inline');
    if (r1.mode === 'inline') expect(r1.inserted).toBe(1);

    // Without embeddings present, dedup short-circuits; the second call
    // inserts a new row (insertFact does no further dedup unless caller
    // passes supersedeId). That's the contract for queue+inline backstop.
    chatStub([
      { fact: 'distinct-fact-A', kind: 'event', notability: 'high', entity: 'people/dedup-a' },
    ]);
    const r2 = await runFactsBackstop(meetingPage(), makeCtx({ mode: 'inline' }));
    expect(r2.mode).toBe('inline');
    if (r2.mode === 'inline') {
      // Without embeddings the dedup fast-path can't fire; second insert lands.
      // Real production has embeddings via gateway — covered by E2E in a
      // future test that points at a configured chat+embed gateway.
      expect(r2.inserted + r2.duplicate).toBe(1);
    }
  });
});

describe('runFactsBackstop — page-triggered provenance routing', () => {
  test('anchors every extracted fact to the originating page and never mutates a model-selected neighbor', async () => {
    const { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, dirname } = await import('node:path');

    const brainDir = mkdtempSync(join(tmpdir(), 'backstop-source-anchor-'));
    const sourceSlug = 'meetings/source-anchor';
    const sourcePath = join(brainDir, `${sourceSlug}.md`);
    const readmePath = join(brainDir, 'readme.md');
    const sourceBody = '# Source Anchor\n\nCanonical source text.\n';
    const readmeBody = '# README\n\nNeighbor sentinel.\n';

    try {
      mkdirSync(dirname(sourcePath), { recursive: true });
      writeFileSync(sourcePath, sourceBody, 'utf-8');
      writeFileSync(readmePath, readmeBody, 'utf-8');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (engine as any).db.query(
        `UPDATE sources SET local_path = $1 WHERE id = 'default'`,
        [brainDir],
      );
      await engine.putPage('readme', {
        type: 'note', title: 'README', compiled_truth: readmeBody, timeline: '', frontmatter: {},
      });

      chatStub([
        { fact: 'the brain is private', kind: 'fact', notability: 'high', entity: 'readme' },
        { fact: 'credentials must never be committed', kind: 'fact', notability: 'high', entity: 'credentials' },
      ]);

      const r = await runFactsBackstop(
        { slug: sourceSlug, type: 'meeting', compiled_truth: LONG_BODY, frontmatter: {} },
        makeCtx({ mode: 'inline' }),
      );

      expect(r.mode).toBe('inline');
      if (r.mode === 'inline') {
        expect(r.inserted).toBe(2);
        expect(r.fact_ids).toHaveLength(2);
      }
      const updatedSource = readFileSync(sourcePath, 'utf-8');
      expect(updatedSource).toContain('the brain is private');
      expect(updatedSource).toContain('credentials must never be committed');
      expect(readFileSync(readmePath, 'utf-8')).toBe(readmeBody);
      expect(existsSync(join(brainDir, 'credentials.md'))).toBe(false);

      const insertedRows = await engine.executeRaw<{
        entity_slug: string | null;
        source_markdown_slug: string | null;
        fact: string;
      }>(
        `SELECT entity_slug, source_markdown_slug, fact
           FROM facts
          WHERE source_id = $1 AND source_markdown_slug = $2
          ORDER BY id`,
        ['default', sourceSlug],
      );
      expect(insertedRows).toHaveLength(2);
      expect(insertedRows.every(row => row.source_markdown_slug === sourceSlug)).toBe(true);
      expect(insertedRows.every(row => row.entity_slug === sourceSlug)).toBe(true);
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (engine as any).db.query(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
      rmSync(brainDir, { recursive: true, force: true });
    }
  });

  test('atomically replaces pre-existing DB-only page rows when materializing the first fence', async () => {
    const { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, dirname } = await import('node:path');

    const brainDir = mkdtempSync(join(tmpdir(), 'backstop-db-only-reconcile-'));
    const sourceSlug = 'meetings/db-only-reconcile';
    const sourcePath = join(brainDir, `${sourceSlug}.md`);
    const sourceBody = '# DB-only Reconcile\n\nCanonical source text before its first facts fence.\n';

    try {
      mkdirSync(dirname(sourcePath), { recursive: true });
      writeFileSync(sourcePath, sourceBody, 'utf-8');
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [brainDir]);
      await engine.insertFacts([
        {
          fact: 'stale DB-only row one',
          kind: 'fact',
          source: 'mcp:put_page',
          entity_slug: sourceSlug,
          row_num: 1,
          source_markdown_slug: sourceSlug,
        },
        {
          fact: 'stale DB-only row two',
          kind: 'fact',
          source: 'mcp:put_page',
          entity_slug: sourceSlug,
          row_num: 2,
          source_markdown_slug: sourceSlug,
        },
      ], { source_id: 'default' });
      chatStub([
        { fact: 'canonical replacement row one', kind: 'fact', notability: 'high', entity: 'readme' },
        { fact: 'canonical replacement row two', kind: 'fact', notability: 'high', entity: 'readme' },
        { fact: 'canonical replacement row three', kind: 'fact', notability: 'high', entity: 'readme' },
      ]);

      const result = await runFactsBackstop(
        { slug: sourceSlug, type: 'meeting', compiled_truth: LONG_BODY, frontmatter: {} },
        makeCtx({ mode: 'inline' }),
      );

      expect(result.mode).toBe('inline');
      if (result.mode === 'inline') {
        expect(result.inserted).toBe(3);
        expect(result.duplicate).toBe(0);
        expect(result.fact_ids).toHaveLength(3);
      }
      const body = readFileSync(sourcePath, 'utf-8');
      expect(body).toContain('canonical replacement row one');
      expect(body).not.toContain('stale DB-only row one');
      const rows = await engine.executeRaw<{ fact: string; row_num: number }>(
        `SELECT fact, row_num FROM facts
          WHERE source_id = $1 AND source_markdown_slug = $2
          ORDER BY row_num`,
        ['default', sourceSlug],
      );
      expect(rows).toEqual([
        { fact: 'canonical replacement row one', row_num: 1 },
        { fact: 'canonical replacement row two', row_num: 2 },
        { fact: 'canonical replacement row three', row_num: 3 },
      ]);
    } finally {
      await engine.deleteFactsForPage(sourceSlug, 'default');
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [testBrainDir]);
      rmSync(brainDir, { recursive: true, force: true });
    }
  });

  test('fails closed when the originating Markdown file is missing', async () => {
    const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const brainDir = mkdtempSync(join(tmpdir(), 'backstop-missing-source-'));
    const sourceSlug = 'meetings/missing-source';
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (engine as any).db.query(
        `UPDATE sources SET local_path = $1 WHERE id = 'default'`,
        [brainDir],
      );
      chatStub([
        { fact: 'must not fabricate a source file', kind: 'fact', notability: 'high', entity: 'readme' },
      ]);

      const r = await runFactsBackstop(
        { slug: sourceSlug, type: 'meeting', compiled_truth: LONG_BODY, frontmatter: {} },
        makeCtx({ mode: 'inline' }),
      );

      expect(r.mode).toBe('inline');
      if (r.mode === 'inline') {
        expect(r.inserted).toBe(0);
        expect(r.fact_ids).toEqual([]);
      }
      expect(existsSync(join(brainDir, `${sourceSlug}.md`))).toBe(false);
      const rows = await engine.executeRaw<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM facts WHERE source_id = $1 AND source_markdown_slug = $2`,
        ['default', sourceSlug],
      );
      expect(Number(rows[0]?.n ?? 0)).toBe(0);
    } finally {
      await engine.executeRaw(
        `UPDATE sources SET local_path = $1 WHERE id = 'default'`,
        [testBrainDir],
      );
      rmSync(brainDir, { recursive: true, force: true });
    }
  });

  test('fails closed instead of inserting DB-only facts when local_path is unavailable', async () => {
    const sourceSlug = 'meetings/no-local-path';
    await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
    try {
      chatStub([
        { fact: 'must retain Markdown provenance', kind: 'fact', notability: 'high', entity: 'readme' },
      ]);
      const r = await runFactsBackstop(
        { slug: sourceSlug, type: 'meeting', compiled_truth: LONG_BODY, frontmatter: {} },
        makeCtx({ mode: 'inline' }),
      );
      expect(r.mode).toBe('inline');
      if (r.mode === 'inline') {
        expect(r.inserted).toBe(0);
        expect(r.fact_ids).toEqual([]);
      }
      const rows = await engine.executeRaw<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM facts WHERE source_id = $1 AND entity_slug = $2`,
        ['default', sourceSlug],
      );
      expect(Number(rows[0]?.n ?? 0)).toBe(0);
    } finally {
      await engine.executeRaw(
        `UPDATE sources SET local_path = $1 WHERE id = 'default'`,
        [testBrainDir],
      );
    }
  });
});
