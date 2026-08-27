/**
 * Migration v143 reconciles the private fork's historical v125 collision.
 *
 * The private database recorded v125 after adding immutable origin_profile
 * provenance. Upstream used the same version for per-claim take-proposal
 * idempotency. A new migration must therefore enforce both postconditions for
 * fork-shaped upgrades, upstream-shaped upgrades, and fresh databases.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { LATEST_VERSION, MIGRATIONS, runMigrations } from '../src/core/migrate.ts';

const V143 = 143;
const ORIGIN_COLUMNS = [
  ['facts', 'origin_profile'],
  ['minion_jobs', 'origin_profile'],
  ['oauth_clients', 'origin_profile'],
  ['pages', 'origin_profile'],
] as const;

let engine: PGLiteEngine;
let freshColumns: string[] = [];
let freshIndexes: string[] = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  freshColumns = await presentOriginColumns();
  freshIndexes = await presentOriginIndexes();
});

afterAll(async () => {
  await engine.disconnect();
});

async function presentOriginColumns(): Promise<string[]> {
  const rows = await engine.executeRaw<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE (table_name, column_name) IN (
        ('pages', 'origin_profile'),
        ('facts', 'origin_profile'),
        ('oauth_clients', 'origin_profile'),
        ('minion_jobs', 'origin_profile')
      )
      ORDER BY table_name, column_name`,
  );
  return rows.map(row => `${row.table_name}.${row.column_name}`);
}

async function presentOriginIndexes(): Promise<string[]> {
  const rows = await engine.executeRaw<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes
      WHERE indexname IN ('idx_pages_origin_profile', 'idx_facts_origin_profile')
      ORDER BY indexname`,
  );
  return rows.map(row => row.indexname);
}

async function resetToUpstream142(): Promise<void> {
  await engine.executeRaw('DELETE FROM facts');
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw('DELETE FROM take_proposals');
  await engine.executeRaw('DROP TRIGGER IF EXISTS facts_inherit_origin_profile ON facts');
  await engine.executeRaw('DROP TRIGGER IF EXISTS pages_preserve_origin_profile ON pages');
  await engine.executeRaw('DROP FUNCTION IF EXISTS inherit_fact_origin_profile_fn()');
  await engine.executeRaw('DROP FUNCTION IF EXISTS preserve_page_origin_profile_fn()');
  await engine.executeRaw('DROP INDEX IF EXISTS idx_facts_origin_profile');
  await engine.executeRaw('DROP INDEX IF EXISTS idx_pages_origin_profile');
  for (const [table, column] of ORIGIN_COLUMNS) {
    await engine.executeRaw(`ALTER TABLE ${table} DROP COLUMN IF EXISTS ${column}`);
  }
  await engine.executeRaw('DROP INDEX IF EXISTS take_proposals_idempotency_idx');
  await engine.executeRaw(`
    CREATE UNIQUE INDEX take_proposals_idempotency_idx
      ON take_proposals (source_id, page_slug, content_hash, prompt_version, md5(claim_text))
  `);
  await engine.setConfig('version', '142');
}

async function resetToFork125(): Promise<void> {
  await resetToUpstream142();
  const migration = MIGRATIONS.find(item => item.version === V143);
  expect(migration).toBeDefined();
  const originOnlySql = migration!.sql
    .replace(/DROP INDEX IF EXISTS take_proposals_idempotency_idx;[\s\S]*?md5\(claim_text\)\);/, '');
  await engine.runMigration(V143, originOnlySql);
  await engine.executeRaw('DROP INDEX IF EXISTS take_proposals_idempotency_idx');
  await engine.executeRaw(`
    CREATE UNIQUE INDEX take_proposals_idempotency_idx
      ON take_proposals (source_id, page_slug, content_hash, prompt_version)
  `);
  await engine.setConfig('version', '125');
}

async function insertProposal(claimText: string): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO take_proposals (
       source_id, page_slug, content_hash, prompt_version, proposal_run_id,
       claim_text, kind, holder, weight, model_id
     ) VALUES (
       'default', 'wiki/reconcile-probe', 'content-hash', 'prompt-v1',
       'run-v143', $1, 'observation', 'user', 1, 'test-model'
     )`,
    [claimText],
  );
}

async function assertExplicitNullReplayPreserved(path: string): Promise<void> {
  const pageSlug = `wiki/replay-null-origin-${path}`;
  const factText = `explicit null replay ${path}`;
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, origin_profile)
     VALUES ('default', $1, 'note', 'Known origin replay', 'body', '', '{}', 'profile-a')`,
    [pageSlug],
  );
  await engine.executeRaw(
    `INSERT INTO facts (
       source_id, entity_slug, fact, kind, visibility, source,
       source_markdown_slug, origin_profile, valid_from
     ) VALUES (
       'default', 'people/replay-example', $1, 'fact', 'private',
       'fence:reconcile', $2, NULL, now()
     )`,
    [factText, pageSlug],
  );
  const rows = await engine.executeRaw<{ origin_profile: string | null }>(
    `SELECT origin_profile FROM facts
      WHERE source_id = 'default' AND fact = $1`,
    [factText],
  );
  expect(rows).toEqual([{ origin_profile: null }]);
}

async function assertReconciledBehavior(): Promise<void> {
  expect(await presentOriginColumns()).toEqual([
    'facts.origin_profile',
    'minion_jobs.origin_profile',
    'oauth_clients.origin_profile',
    'pages.origin_profile',
  ]);
  expect(await presentOriginIndexes()).toEqual([
    'idx_facts_origin_profile',
    'idx_pages_origin_profile',
  ]);

  await insertProposal('first distinct claim');
  await insertProposal('second distinct claim');
  await expect(insertProposal('first distinct claim')).rejects.toThrow();

  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, origin_profile)
     VALUES ('default', 'wiki/origin-known', 'note', 'Known', 'body', '', '{}', 'profile-a'),
            ('default', 'wiki/origin-unknown', 'note', 'Unknown', 'body', '', '{}', NULL)`,
  );
  await engine.executeRaw(
    `UPDATE pages SET origin_profile = 'profile-b'
      WHERE source_id = 'default' AND slug IN ('wiki/origin-known', 'wiki/origin-unknown')`,
  );
  const pages = await engine.executeRaw<{ slug: string; origin_profile: string | null }>(
    `SELECT slug, origin_profile FROM pages
      WHERE source_id = 'default' AND slug LIKE 'wiki/origin-%'
      ORDER BY slug`,
  );
  expect(pages).toEqual([
    { slug: 'wiki/origin-known', origin_profile: 'profile-a' },
    { slug: 'wiki/origin-unknown', origin_profile: null },
  ]);

  await engine.executeRaw(
    `INSERT INTO facts (
       source_id, entity_slug, fact, kind, visibility, source,
       source_markdown_slug, origin_profile, valid_from
     ) VALUES
       ('default', 'people/known-example', 'known page fact', 'fact', 'private',
        'test', 'wiki/origin-known', 'spoofed', now()),
       ('default', 'people/unknown-example', 'unknown page fact', 'fact', 'private',
        'test', 'wiki/origin-unknown', 'spoofed', now()),
       ('default', 'people/missing-example', 'missing page fact', 'fact', 'private',
        'test', 'wiki/missing-origin', 'profile-a', now())`,
  );
  const facts = await engine.executeRaw<{ fact: string; origin_profile: string | null }>(
    `SELECT fact, origin_profile FROM facts
      WHERE fact IN ('known page fact', 'unknown page fact', 'missing page fact')
      ORDER BY fact`,
  );
  expect(facts).toEqual([
    { fact: 'known page fact', origin_profile: 'profile-a' },
    { fact: 'missing page fact', origin_profile: 'profile-a' },
    { fact: 'unknown page fact', origin_profile: null },
  ]);
}

describe('migration v143 registry and fresh schema', () => {
  test('uses a unique new version and carries both reconciliation postconditions', () => {
    const versions = MIGRATIONS.map(item => item.version);
    expect(new Set(versions).size).toBe(versions.length);
    const migration = MIGRATIONS.find(item => item.version === V143);
    expect(migration?.name).toBe('reconcile_origin_profile_and_take_proposals');
    expect(migration?.idempotent).toBe(true);
    expect(migration?.sql).toContain('md5(claim_text)');
    expect(migration?.sql).toContain('ALTER TABLE pages ADD COLUMN IF NOT EXISTS origin_profile TEXT');
    expect(LATEST_VERSION).toBe(V143);
  });

  test('fresh init reaches latest with all origin columns and indexes', () => {
    expect(freshColumns).toEqual([
      'facts.origin_profile',
      'minion_jobs.origin_profile',
      'oauth_clients.origin_profile',
      'pages.origin_profile',
    ]);
    expect(freshIndexes).toEqual(['idx_facts_origin_profile', 'idx_pages_origin_profile']);
  });

  test('fresh schema preserves an explicit-null canonical replay under a known-origin page', async () => {
    await assertExplicitNullReplayPreserved('fresh');
  });
});

describe('migration v143 upgrade reconciliation', () => {
  test('upstream-shaped v142 reaches both postconditions', async () => {
    await resetToUpstream142();
    const result = await runMigrations(engine);
    expect(result).toEqual({ applied: 1, current: V143 });
    await assertExplicitNullReplayPreserved('upstream');
    await assertReconciledBehavior();
  });

  test('fork-shaped v125 preserves known origins and repairs the old index', async () => {
    await resetToFork125();
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, origin_profile)
       VALUES ('default', 'wiki/preserved-before-upgrade', 'note', 'Preserved', 'body', '', '{}', 'profile-a')`,
    );

    const result = await runMigrations(engine);
    expect(result.applied).toBeGreaterThanOrEqual(1);
    expect(result.current).toBe(V143);
    const preserved = await engine.executeRaw<{ origin_profile: string | null }>(
      `SELECT origin_profile FROM pages
        WHERE source_id = 'default' AND slug = 'wiki/preserved-before-upgrade'`,
    );
    expect(preserved[0]?.origin_profile).toBe('profile-a');
    await engine.executeRaw(
      `DELETE FROM pages WHERE source_id = 'default' AND slug = 'wiki/preserved-before-upgrade'`,
    );
    await assertExplicitNullReplayPreserved('fork');
    await assertReconciledBehavior();
  });

  test('ledger and SQL re-runs are idempotent', async () => {
    const rerun = await runMigrations(engine);
    expect(rerun).toEqual({ applied: 0, current: V143 });
    const migration = MIGRATIONS.find(item => item.version === V143)!;
    await engine.runMigration(V143, migration.sql);
    expect(await presentOriginColumns()).toHaveLength(4);
    expect(await presentOriginIndexes()).toHaveLength(2);
  });
});
