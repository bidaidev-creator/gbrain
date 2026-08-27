import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import {
  __setChatTransportForTests,
  configureGateway,
  resetGateway,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => { await engine.disconnect(); });

afterEach(() => {
  __setChatTransportForTests(null);
  resetGateway();
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function handler() {
  const handlers = new Map<string, (job: any) => Promise<any>>();
  await registerBuiltinHandlers({
    register(name: string, fn: (job: any) => Promise<any>) { handlers.set(name, fn); },
  } as never, engine, { quiet: true });
  const fn = handlers.get('facts-absorb-v2');
  if (!fn) throw new Error('facts-absorb-v2 handler not registered');
  return fn;
}

describe('facts-absorb-v2 revision fence', () => {
  test('worker cancellation stops the facts pipeline before model work', async () => {
    const body = 'cancelled worker source content '.repeat(8);
    const slug = 'meetings/cancelled-worker';
    const root = mkdtempSync(join(tmpdir(), 'gbrain-facts-cancel-'));
    const filePath = join(root, `${slug}.md`);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, body);
    await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
    await engine.putPage(slug, {
      type: 'meeting', title: 'Cancelled Worker', compiled_truth: body, timeline: '', frontmatter: {},
    });
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    let chatCalls = 0;
    __setChatTransportForTests(async (): Promise<ChatResult> => {
      chatCalls++;
      return {
        text: '{"facts":[]}', blocks: [], stopReason: 'end',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'test:stub', providerId: 'test',
      };
    });
    const controller = new AbortController();
    controller.abort(new Error('cancelled worker'));
    try {
      await expect((await handler())({
        id: 9000,
        name: 'facts-absorb-v2',
        data: {
          slug, sourceId: 'default', source: 'mcp:put_page',
          compiledTruthSha256: sha256(body), canonicalFileSha256: sha256(body), provenanceVersion: 2,
        },
        signal: controller.signal,
      })).rejects.toThrow('cancelled worker');
      expect(chatCalls).toBe(0);
    } finally {
      await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('extracted facts keep the job origin when the page origin changed', async () => {
    const body = 'queued provenance source content '.repeat(8);
    const slug = 'meetings/queued-provenance';
    const root = mkdtempSync(join(tmpdir(), 'gbrain-facts-origin-'));
    const filePath = join(root, `${slug}.md`);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, body);
    await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
    await engine.putPage(slug, {
      type: 'meeting', title: 'Queued Provenance', compiled_truth: body, timeline: '', frontmatter: {},
      origin_profile: 'profile-page-recreated',
    });
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    __setChatTransportForTests(async (): Promise<ChatResult> => ({
      text: JSON.stringify({ facts: [{
        fact: 'job-origin-proof', kind: 'fact', entity: null, confidence: 1, notability: 'high',
      }] }),
      blocks: [], stopReason: 'end',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'test:stub', providerId: 'test',
    }));
    try {
      const result = await (await handler())({
        id: 9003,
        name: 'facts-absorb-v2',
        data: {
          slug, sourceId: 'default', source: 'mcp:put_page',
          compiledTruthSha256: sha256(body), canonicalFileSha256: sha256(body), provenanceVersion: 2,
        },
        origin_profile: 'profile-job-enqueued',
        signal: new AbortController().signal,
      });
      const rows = await engine.executeRaw<{ origin_profile: string | null }>(
        'SELECT origin_profile FROM facts WHERE id = $1',
        [result.fact_ids[0]],
      );
      expect(rows[0]?.origin_profile).toBe('profile-job-enqueued');
    } finally {
      await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an explicitly null job origin does not inherit a later page origin', async () => {
    const body = 'queued unknown provenance source content '.repeat(8);
    const slug = 'meetings/queued-unknown-provenance';
    const root = mkdtempSync(join(tmpdir(), 'gbrain-facts-null-origin-'));
    const filePath = join(root, `${slug}.md`);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, body);
    await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
    await engine.putPage(slug, {
      type: 'meeting', title: 'Queued Unknown Provenance', compiled_truth: body, timeline: '', frontmatter: {},
      origin_profile: 'profile-page-recreated',
    });
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'sk-ant-test' },
    });
    __setChatTransportForTests(async (): Promise<ChatResult> => ({
      text: JSON.stringify({ facts: [{
        fact: 'null-job-origin-proof', kind: 'fact', entity: null, confidence: 1, notability: 'high',
      }] }),
      blocks: [], stopReason: 'end',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'test:stub', providerId: 'test',
    }));
    try {
      const result = await (await handler())({
        id: 9004,
        name: 'facts-absorb-v2',
        data: {
          slug, sourceId: 'default', source: 'mcp:put_page',
          compiledTruthSha256: sha256(body), canonicalFileSha256: sha256(body), provenanceVersion: 2,
        },
        origin_profile: null,
        signal: new AbortController().signal,
      });
      const rows = await engine.executeRaw<{ origin_profile: string | null }>(
        'SELECT origin_profile FROM facts WHERE id = $1',
        [result.fact_ids[0]],
      );
      expect(rows[0]?.origin_profile).toBeNull();
    } finally {
      await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('disabled-state pilot override requires both exact job id and frozen queue', async () => {
    const body = 'pilot source content '.repeat(12);
    const slug = 'notes/pilot-origin';
    await engine.putPage(slug, {
      type: 'note', title: 'Pilot Origin', compiled_truth: body, timeline: '', frontmatter: {},
    });
    await engine.setConfig('facts.extraction_enabled', 'false');
    const data = {
      slug, sourceId: 'default', source: 'mcp:put_page',
      compiledTruthSha256: sha256(body), canonicalFileSha256: sha256(body), provenanceVersion: 2,
    };
    const queue = new MinionQueue(engine);
    const wrongId = await queue.add('facts-absorb-v2', data, { queue: 'facts-provenance-v2-frozen' });
    const wrongQueue = await queue.add('facts-absorb-v2', data, { queue: 'default' });
    const exact = await queue.add('facts-absorb-v2', data, { queue: 'facts-provenance-v2-frozen' });
    try {
      await withEnv({ GBRAIN_FACTS_V2_PILOT_JOB_ID: String(exact.id) }, async () => {
        const run = await handler();
        expect((await run({ id: wrongId.id, name: 'facts-absorb-v2', data })).skipped)
          .toBe('extraction_disabled');
        expect((await run({ id: wrongQueue.id, name: 'facts-absorb-v2', data })).skipped)
          .toBe('extraction_disabled');
        expect((await run({ id: exact.id, name: 'facts-absorb-v2', data })).skipped)
          .not.toBe('extraction_disabled');
      });
    } finally {
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.executeRaw('DELETE FROM minion_jobs WHERE id = ANY($1::bigint[])', [[wrongId.id, wrongQueue.id, exact.id]]);
    }
  });

  test('rejects a job after the DB page advances past its submitted revision', async () => {
    const revisionA = 'revision A source content '.repeat(8);
    const revisionB = 'revision B changed content '.repeat(8);
    await engine.putPage('notes/stale-source', {
      type: 'note', title: 'Stale Source', compiled_truth: revisionB, timeline: '', frontmatter: {},
    });
    const result = await (await handler())({
      id: 9001,
      name: 'facts-absorb-v2',
      data: {
        slug: 'notes/stale-source', sourceId: 'default', source: 'mcp:put_page',
        compiledTruthSha256: sha256(revisionA),
        canonicalFileSha256: sha256('canonical revision A'),
        provenanceVersion: 2,
      },
    });
    expect(result).toEqual({ skipped: 'stale_source_revision', slug: 'notes/stale-source', sourceId: 'default' });
  });

  test('rejects jobs without both provenance-v2 hashes', async () => {
    const body = 'legacy payload source content '.repeat(8);
    await engine.putPage('notes/legacy-payload', {
      type: 'note', title: 'Legacy Payload', compiled_truth: body, timeline: '', frontmatter: {},
    });
    const result = await (await handler())({
      id: 9002,
      name: 'facts-absorb-v2',
      data: { slug: 'notes/legacy-payload', sourceId: 'default', source: 'mcp:put_page' },
    });
    expect(result).toEqual({ skipped: 'missing_provenance', slug: 'notes/legacy-payload', sourceId: 'default' });
  });
});
