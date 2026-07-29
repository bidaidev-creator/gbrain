import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import {
  __setChatTransportForTests,
  resetGateway,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
});

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function captureFactsAbsorbHandler() {
  const handlers = new Map<string, (job: any) => Promise<any>>();
  const fakeWorker = {
    register(name: string, handler: (job: any) => Promise<any>) {
      handlers.set(name, handler);
    },
  };
  await registerBuiltinHandlers(fakeWorker as never, engine, { quiet: true });
  const handler = handlers.get('facts-absorb-v2');
  if (!handler) throw new Error('facts-absorb-v2 handler not registered');
  return handler;
}

describe('facts-absorb-v2 handler provenance', () => {
  test('rejects a queued job when the current page content no longer matches its immutable hash', async () => {
    const revisionA = 'revision A source content '.repeat(8);
    const revisionB = 'revision B changed content '.repeat(8);
    await engine.putPage('notes/stale-source', {
      type: 'note',
      title: 'Stale Source',
      compiled_truth: revisionB,
      timeline: '',
      frontmatter: {},
    });
    __setChatTransportForTests(async (): Promise<ChatResult> => ({
      text: JSON.stringify({ facts: [] }),
      blocks: [],
      stopReason: 'end',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'test:stub',
      providerId: 'test',
    }));

    const handler = await captureFactsAbsorbHandler();
    const result = await handler({
      id: 9001,
      name: 'facts-absorb-v2',
      data: {
        slug: 'notes/stale-source',
        sourceId: 'default',
        source: 'mcp:put_page',
        compiledTruthSha256: sha256(revisionA),
        canonicalFileSha256: sha256('canonical revision A'),
        provenanceVersion: 2,
      },
    });

    expect(result).toEqual({
      skipped: 'stale_source_revision',
      slug: 'notes/stale-source',
      sourceId: 'default',
    });
  });

  test('rejects legacy queued jobs that do not carry provenance-v2 content hashes', async () => {
    const body = 'legacy payload source content '.repeat(8);
    await engine.putPage('notes/legacy-payload', {
      type: 'note',
      title: 'Legacy Payload',
      compiled_truth: body,
      timeline: '',
      frontmatter: {},
    });

    const handler = await captureFactsAbsorbHandler();
    const result = await handler({
      id: 9002,
      name: 'facts-absorb-v2',
      data: {
        slug: 'notes/legacy-payload',
        sourceId: 'default',
        source: 'mcp:put_page',
      },
    });

    expect(result).toEqual({
      skipped: 'missing_provenance',
      slug: 'notes/legacy-payload',
      sourceId: 'default',
    });
  });

  test('pilot override requires the exact configured job ID on the frozen queue', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-facts-pilot-gate-'));
    const testJobIds: number[] = [];
    const slug = 'notes/pilot-gate';
    const body = 'The private pilot gate fixture belongs only to its canonical origin page. '.repeat(4);
    const filePath = join(root, `${slug}.md`);
    mkdirSync(join(root, 'notes'), { recursive: true });
    writeFileSync(filePath, body);

    try {
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
      await engine.setConfig('facts.extraction_enabled', 'false');
      await engine.putPage(slug, {
        type: 'note',
        title: 'Pilot Gate',
        compiled_truth: body,
        timeline: '',
        frontmatter: {},
      });
      __setChatTransportForTests(async (): Promise<ChatResult> => ({
        text: JSON.stringify({ facts: [{
          fact: 'The private pilot gate is anchored to its source page.',
          kind: 'fact',
          entity: 'readme',
          confidence: 0.99,
          notability: 'high',
        }] }),
        blocks: [],
        stopReason: 'end',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'test:stub',
        providerId: 'test',
      }));
      const data = {
        slug,
        sourceId: 'default',
        source: 'mcp:put_page',
        compiledTruthSha256: sha256(body),
        canonicalFileSha256: sha256(body),
        provenanceVersion: 2,
      };
      const queue = new MinionQueue(engine);
      const wrongIdJob = await queue.add('facts-absorb-v2', data, {
        queue: 'facts-provenance-v2-frozen',
      });
      const wrongQueueJob = await queue.add('facts-absorb-v2', data, {
        queue: 'default',
      });
      const exactJob = await queue.add('facts-absorb-v2', data, {
        queue: 'facts-provenance-v2-frozen',
      });
      testJobIds.push(wrongIdJob.id, wrongQueueJob.id, exactJob.id);
      process.env.GBRAIN_FACTS_V2_PILOT_JOB_ID = String(exactJob.id);

      const handler = await captureFactsAbsorbHandler();

      const wrongId = await handler({
        id: wrongIdJob.id,
        name: 'facts-absorb-v2',
        data,
      });
      expect(wrongId.skipped).toBe('extraction_disabled');

      const wrongQueue = await handler({
        id: wrongQueueJob.id,
        name: 'facts-absorb-v2',
        data,
      });
      expect(wrongQueue.skipped).toBe('extraction_disabled');

      const exactPilot = await handler({
        id: exactJob.id,
        name: 'facts-absorb-v2',
        data,
      });
      expect(exactPilot.mode).toBe('inline');
      expect(exactPilot.inserted).toBe(1);
      expect(exactPilot.skipped).toBeUndefined();
      expect(readFileSync(filePath, 'utf-8')).toContain('## Facts');
    } finally {
      delete process.env.GBRAIN_FACTS_V2_PILOT_JOB_ID;
      for (const id of testJobIds) {
        await engine.executeRaw(`DELETE FROM minion_jobs WHERE id = $1`, [id]);
      }
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a real worker completes v2 while leaving a legacy facts-absorb row byte-for-byte untouched', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-facts-worker-coexist-'));
    const slug = 'notes/worker-coexistence';
    const body = 'The worker coexistence fixture belongs only to its origin page. '.repeat(4);
    const filePath = join(root, `${slug}.md`);
    mkdirSync(join(root, 'notes'), { recursive: true });
    writeFileSync(filePath, body);

    try {
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
      await engine.putPage(slug, {
        type: 'note',
        title: 'Worker Coexistence',
        compiled_truth: body,
        timeline: '',
        frontmatter: {},
        origin_profile: 'patrick',
      });
      __setChatTransportForTests(async (): Promise<ChatResult> => ({
        text: JSON.stringify({ facts: [{
          fact: 'The coexistence fixture is source anchored.',
          kind: 'fact',
          entity: 'readme',
          confidence: 0.99,
          notability: 'high',
        }] }),
        blocks: [],
        stopReason: 'end',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'test:stub',
        providerId: 'test',
      }));

      const queue = new MinionQueue(engine);
      const legacy = await queue.add('facts-absorb', { legacyPayload: true }, { queue: 'default' });
      const v2 = await queue.add('facts-absorb-v2', {
        slug,
        sourceId: 'default',
        source: 'mcp:put_page',
        originProfile: 'default',
        compiledTruthSha256: sha256(body),
        canonicalFileSha256: sha256(body),
        provenanceVersion: 2,
      }, { queue: 'facts-provenance-v2-live', origin_profile: 'default' });
      const [legacyBefore] = await engine.executeRaw<Record<string, unknown>>(
        `SELECT * FROM minion_jobs WHERE id = $1`, [legacy.id],
      );

      const worker = new MinionWorker(engine, { queue: 'facts-provenance-v2-live', pollInterval: 10 });
      await registerBuiltinHandlers(worker, engine, { quiet: true });
      const running = worker.start();
      let completed = false;
      for (let i = 0; i < 200; i++) {
        const current = await queue.getJob(v2.id);
        if (current?.status === 'completed') { completed = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      worker.stop();
      await running;

      const [legacyAfter] = await engine.executeRaw<Record<string, unknown>>(
        `SELECT * FROM minion_jobs WHERE id = $1`, [legacy.id],
      );
      const finished = await queue.getJob(v2.id);
      expect(completed).toBe(true);
      expect(finished?.status).toBe('completed');
      expect(legacyAfter).toEqual(legacyBefore);
      expect(readFileSync(filePath, 'utf-8')).toContain('## Facts');
      const inserted = await engine.executeRaw<{ origin_profile: string | null }>(
        `SELECT origin_profile FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1`,
        [slug],
      );
      expect(inserted.length).toBeGreaterThan(0);
      expect(inserted.every(row => row.origin_profile === 'patrick')).toBe(true);
    } finally {
      await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
