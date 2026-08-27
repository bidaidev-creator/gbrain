/** Real-Postgres parity for trusted enqueue-time fact provenance. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { NewFact } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;

if (skip) {
  test.skip('trusted-job origin Postgres E2E skipped (DATABASE_URL unset)', () => {});
}

describe.skipIf(skip)('trusted enqueue-time fact provenance against real Postgres', () => {
  let pg: PostgresEngine;

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(DATABASE_URL!);
    pg = new PostgresEngine();
    await pg.connect({ database_url: DATABASE_URL! });
    await pg.initSchema();
  }, 60_000);

  afterAll(async () => {
    if (pg) await pg.disconnect();
  }, 30_000);

  beforeEach(async () => {
    await pg.executeRaw('DELETE FROM facts');
    await pg.executeRaw('DELETE FROM pages');
  });

  test('keeps job origin and skips a duplicate fence key idempotently', async () => {
    const slug = 'notes/trusted-origin-postgres';
    await pg.putPage(slug, {
      type: 'note',
      title: 'Trusted origin Postgres',
      compiled_truth: 'body',
      timeline: '',
      frontmatter: {},
      origin_profile: 'profile-page-current',
    });
    const row: NewFact & { row_num: number; source_markdown_slug: string } = {
      fact: 'trusted-origin-postgres-claim',
      kind: 'fact',
      entity_slug: slug,
      visibility: 'private',
      notability: 'high',
      source: 'test:trusted-job',
      confidence: 1,
      row_num: 1,
      source_markdown_slug: slug,
      origin_profile: 'profile-job-enqueued',
    };

    const first = await pg.insertFacts(
      [row],
      { source_id: 'default' },
      { originProfileAuthority: 'trusted-job' },
    );
    const second = await pg.insertFacts(
      [row],
      { source_id: 'default' },
      { originProfileAuthority: 'trusted-job' },
    );

    expect(first.inserted).toBe(1);
    expect(second.inserted).toBe(0);
    const stored = await pg.executeRaw<{
      origin_profile: string | null;
      source_markdown_slug: string | null;
    }>(
      `SELECT origin_profile, source_markdown_slug
         FROM facts
        WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num = 1`,
      ['default', slug],
    );
    expect(stored).toEqual([{
      origin_profile: 'profile-job-enqueued',
      source_markdown_slug: slug,
    }]);
  }, 30_000);

  test('serializes concurrent trusted retries on the same fence key', async () => {
    const slug = 'notes/trusted-origin-postgres-concurrent';
    await pg.putPage(slug, {
      type: 'note',
      title: 'Trusted origin Postgres concurrent',
      compiled_truth: 'body',
      timeline: '',
      frontmatter: {},
      origin_profile: 'profile-page-current',
    });
    const row: NewFact & { row_num: number; source_markdown_slug: string } = {
      fact: 'trusted-origin-postgres-concurrent-claim',
      kind: 'fact',
      entity_slug: slug,
      visibility: 'private',
      notability: 'high',
      source: 'test:trusted-job',
      confidence: 1,
      row_num: 1,
      source_markdown_slug: slug,
      origin_profile: 'profile-job-enqueued',
    };

    // Widen the old unlocked SELECT→temporary-NULL INSERT window so both
    // transactions deterministically pass the existence check before either
    // restores the unique fence coordinate.
    await pg.executeRaw(`
      CREATE OR REPLACE FUNCTION test_delay_trusted_origin_insert_fn()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.source_markdown_slug IS NULL THEN
          PERFORM pg_sleep(0.2);
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS test_delay_trusted_origin_insert ON facts;
      CREATE TRIGGER test_delay_trusted_origin_insert
      BEFORE INSERT ON facts
      FOR EACH ROW EXECUTE FUNCTION test_delay_trusted_origin_insert_fn();
    `);

    try {
      const settled = await Promise.allSettled([
        pg.insertFacts([row], { source_id: 'default' }, { originProfileAuthority: 'trusted-job' }),
        pg.insertFacts([row], { source_id: 'default' }, { originProfileAuthority: 'trusted-job' }),
      ]);
      expect(settled.every(result => result.status === 'fulfilled')).toBe(true);
      const fulfilled = settled.filter(
        (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof pg.insertFacts>>> =>
          result.status === 'fulfilled',
      );
      expect(fulfilled.map(result => result.value.inserted).sort()).toEqual([0, 1]);
      const stored = await pg.executeRaw<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM facts
          WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num = 1`,
        ['default', slug],
      );
      expect(Number(stored[0]?.count ?? 0)).toBe(1);
    } finally {
      await pg.executeRaw('DROP TRIGGER IF EXISTS test_delay_trusted_origin_insert ON facts');
      await pg.executeRaw('DROP FUNCTION IF EXISTS test_delay_trusted_origin_insert_fn()');
    }
  }, 30_000);

  test('explicit unknown job origin does not inherit the recreated page profile', async () => {
    const slug = 'notes/trusted-origin-null-postgres';
    await pg.putPage(slug, {
      type: 'note',
      title: 'Trusted unknown origin Postgres',
      compiled_truth: 'body',
      timeline: '',
      frontmatter: {},
      origin_profile: 'profile-page-current',
    });
    const row: NewFact & { row_num: number; source_markdown_slug: string } = {
      fact: 'trusted-origin-null-postgres-claim',
      kind: 'fact',
      entity_slug: slug,
      visibility: 'private',
      notability: 'high',
      source: 'test:trusted-job',
      confidence: 1,
      row_num: 1,
      source_markdown_slug: slug,
      origin_profile: null,
    };

    const result = await pg.insertFacts(
      [row],
      { source_id: 'default' },
      { originProfileAuthority: 'trusted-job' },
    );
    expect(result.inserted).toBe(1);
    const stored = await pg.executeRaw<{ origin_profile: string | null }>(
      'SELECT origin_profile FROM facts WHERE id = $1',
      [result.ids[0]],
    );
    expect(stored).toEqual([{ origin_profile: null }]);
  }, 30_000);

  test('atomically rejects sealed root-MCP overwrite of a non-MCP owner', async () => {
    const slug = 'postgres-root-authority-conflict';
    await pg.putPage(slug, {
      type: 'note', title: 'Protected local owner',
      compiled_truth: 'protected body', timeline: '', frontmatter: {},
      source_kind: 'local:capture', ingested_via: 'capture-cli',
    });

    await expect(pg.putPage(slug, {
      type: 'note', title: 'Forged MCP owner',
      compiled_truth: 'hijacked body', timeline: '', frontmatter: {},
      source_kind: 'mcp:put_page', ingested_via: 'mcp:put_page',
    }, {
      sourceId: 'default',
      sourceKindGuard: { expected: 'mcp:put_page', allowInsert: true },
    })).rejects.toThrow(/source_kind authority conflict/);

    const page = await pg.getPage(slug, { sourceId: 'default' });
    expect(page?.title).toBe('Protected local owner');
    expect(page?.compiled_truth).toBe('protected body');
    expect(page?.source_kind).toBe('local:capture');
  }, 30_000);

  test('sealed root-MCP authority guard permits fresh trusted insert and owned update', async () => {
    const slug = 'postgres-root-authority-owned';
    const first = await pg.putPage(slug, {
      type: 'note', title: 'Fresh MCP owner',
      compiled_truth: 'first body', timeline: '', frontmatter: {},
      source_kind: 'mcp:put_page', ingested_via: 'mcp:put_page',
    }, {
      sourceId: 'default',
      sourceKindGuard: { expected: 'mcp:put_page', allowInsert: true },
    });
    expect(first.source_kind).toBe('mcp:put_page');

    const second = await pg.putPage(slug, {
      type: 'note', title: 'Updated MCP owner',
      compiled_truth: 'second body', timeline: '', frontmatter: {},
      source_kind: 'mcp:put_page', ingested_via: 'mcp:put_page',
    }, {
      sourceId: 'default',
      sourceKindGuard: { expected: 'mcp:put_page', allowInsert: false },
    });
    expect(second.title).toBe('Updated MCP owner');
    expect(second.compiled_truth).toBe('second body');
  }, 30_000);

  test('DB-only exact-active fallback retries and concurrent attempts are idempotent', async () => {
    const fact: NewFact = {
      fact: 'postgres DB-only durable retry claim',
      kind: 'event', entity_slug: 'people/postgres-retry-safe',
      visibility: 'private', notability: 'high',
      source: 'test:db-only-fallback', source_session: 'session-retry-safe',
      context: 'meetings/retry-safe', origin_profile: 'profile-job',
      embedding: null,
    };
    const opts = { source_id: 'default', idempotency: 'exact-active' as const };

    const first = await pg.insertFact(fact, opts);
    const retry = await pg.insertFact(fact, opts);
    expect(first.status).toBe('inserted');
    expect(retry).toEqual({ id: first.id, status: 'duplicate' });

    await pg.executeRaw('DELETE FROM facts');
    const concurrent = await Promise.all([pg.insertFact(fact, opts), pg.insertFact(fact, opts)]);
    expect(concurrent.map(result => result.status).sort()).toEqual(['duplicate', 'inserted']);
    expect(new Set(concurrent.map(result => result.id)).size).toBe(1);
    const rows = await pg.executeRaw<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM facts WHERE fact = $1', [fact.fact],
    );
    expect(Number(rows[0]?.count ?? 0)).toBe(1);
  }, 30_000);

  test('implicit and explicit valid_from attempts share the exact-active lock domain', async () => {
    const explicitDate = new Date('2024-05-06T07:08:09.000Z');
    const common: NewFact = {
      fact: 'postgres mixed-date durable retry claim',
      kind: 'event', entity_slug: 'people/postgres-mixed-date',
      visibility: 'private', notability: 'high',
      source: 'test:db-only-fallback', source_session: 'session-mixed-date',
      context: 'meetings/mixed-date', origin_profile: 'profile-job',
      embedding: null,
    };
    const opts = { source_id: 'default', idempotency: 'exact-active' as const };
    await pg.executeRaw(`
      CREATE OR REPLACE FUNCTION test_delay_explicit_fact_insert_fn()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.fact = 'postgres mixed-date durable retry claim'
           AND NEW.valid_from = TIMESTAMPTZ '2024-05-06T07:08:09.000Z' THEN
          PERFORM pg_sleep(0.3);
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS test_delay_explicit_fact_insert ON facts;
      CREATE TRIGGER test_delay_explicit_fact_insert
      BEFORE INSERT ON facts
      FOR EACH ROW EXECUTE FUNCTION test_delay_explicit_fact_insert_fn();
    `);

    try {
      const explicit = pg.insertFact({ ...common, valid_from: explicitDate }, opts);
      await new Promise(resolve => setTimeout(resolve, 75));
      const implicit = pg.insertFact(common, opts);
      const results = await Promise.all([explicit, implicit]);
      expect(results.map(result => result.status).sort()).toEqual(['duplicate', 'inserted']);
      expect(new Set(results.map(result => result.id)).size).toBe(1);
      const rows = await pg.executeRaw<{ count: number }>(
        'SELECT COUNT(*)::int AS count FROM facts WHERE fact = $1', [common.fact],
      );
      expect(Number(rows[0]?.count ?? 0)).toBe(1);
    } finally {
      await pg.executeRaw('DROP TRIGGER IF EXISTS test_delay_explicit_fact_insert ON facts');
      await pg.executeRaw('DROP FUNCTION IF EXISTS test_delay_explicit_fact_insert_fn()');
    }
  }, 30_000);
});
