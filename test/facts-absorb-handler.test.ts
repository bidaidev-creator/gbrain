import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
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
