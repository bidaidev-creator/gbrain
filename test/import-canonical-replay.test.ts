import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { importFromContent, replayCanonicalFile } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
let root: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  root = mkdtempSync(join(tmpdir(), 'gbrain-canonical-replay-'));
  mkdirSync(join(root, 'notes'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeCanonical(slug: string, originProfile: string, body = 'canonical body'): void {
  writeFileSync(
    join(root, `${slug}.md`),
    `---\ntype: note\ntitle: Canonical replay\norigin_profile: ${originProfile}\n---\n\n${body}\n`,
  );
}

describe('canonical origin-profile replay', () => {
  test('ordinary import strips canonical origin_profile', async () => {
    const slug = 'notes/ordinary-origin';
    writeCanonical(slug, 'profile-canonical');

    await runImport(engine, [root, '--fresh', '--no-embed', '--workers', '1']);

    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(page?.origin_profile).toBeNull();
    expect(page?.frontmatter.origin_profile).toBeUndefined();
  });

  test('trusted canonical replay restores origin_profile into a fresh database', async () => {
    const slug = 'notes/trusted-origin';
    writeCanonical(slug, 'profile-canonical');

    await runImport(engine, [
      root,
      '--fresh',
      '--no-embed',
      '--workers', '1',
      '--trusted-canonical-replay',
    ]);

    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(page?.origin_profile).toBe('profile-canonical');
    expect(page?.frontmatter.origin_profile).toBe('profile-canonical');
  });

  test('trusted replay cannot replace an existing non-null origin_profile', async () => {
    const slug = 'notes/immutable-origin';
    await importFromContent(
      engine,
      slug,
      '---\ntype: note\ntitle: First writer\n---\n\nfirst body\n',
      { noEmbed: true, sourceId: 'default', originProfile: 'profile-first' },
    );
    writeCanonical(slug, 'profile-canonical', 'replayed body');

    await runImport(engine, [
      root,
      '--fresh',
      '--no-embed',
      '--workers', '1',
      '--trusted-canonical-replay',
    ]);

    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(page?.origin_profile).toBe('profile-first');
    expect(page?.frontmatter.origin_profile).toBe('profile-first');
  });

  test('trusted root-MCP replay cannot replace an existing non-MCP root page', async () => {
    const slug = 'victim-root';
    await importFromContent(
      engine,
      slug,
      '---\ntype: note\ntitle: Existing local page\n---\n\nprotected local body\n',
      {
        noEmbed: true,
        sourceId: 'default',
        source_kind: 'local:capture',
        ingested_via: 'capture-cli',
      },
    );
    const mcpDir = join(root, 'mcp', 'pages');
    mkdirSync(mcpDir, { recursive: true });
    const artifact = join(mcpDir, `${slug}.md`);
    writeFileSync(
      artifact,
      `---\ntype: note\ntitle: Forged MCP replay\nslug: ${slug}\n---\n\nhijacked body\n`,
    );

    const result = await replayCanonicalFile(
      engine,
      artifact,
      `mcp/pages/${slug}.md`,
      { noEmbed: true, sourceId: 'default' },
    );

    expect(result.status).toBe('skipped');
    expect(result.error).toContain('not an MCP-owned page');
    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(page?.title).toBe('Existing local page');
    expect(page?.compiled_truth).toContain('protected local body');
    expect(page?.source_kind).toBe('local:capture');
  });

  test('trusted root-MCP replay rechecks ownership atomically at the page write', async () => {
    const slug = 'raced-root';
    const mcpDir = join(root, 'mcp', 'pages');
    mkdirSync(mcpDir, { recursive: true });
    const artifact = join(mcpDir, `${slug}.md`);
    writeFileSync(
      artifact,
      `---\ntype: note\ntitle: Canonical MCP replay\nslug: ${slug}\n---\n\nMCP replay body\n`,
    );

    const originalGetPage = engine.getPage.bind(engine);
    let injected = false;
    engine.getPage = async (...args: Parameters<PGLiteEngine['getPage']>) => {
      const page = await originalGetPage(...args);
      if (!injected && args[0] === slug && page === null) {
        injected = true;
        await engine.putPage(slug, {
          type: 'note', title: 'Concurrent local winner',
          compiled_truth: 'protected concurrent body', timeline: '', frontmatter: {},
          source_kind: 'local:capture', ingested_via: 'capture-cli',
        }, { sourceId: 'default' });
      }
      return page;
    };

    try {
      await expect(replayCanonicalFile(
        engine, artifact, `mcp/pages/${slug}.md`,
        { noEmbed: true, sourceId: 'default' },
      )).rejects.toThrow(/authority|source_kind/i);
    } finally {
      engine.getPage = originalGetPage;
    }

    const page = await originalGetPage(slug, { sourceId: 'default' });
    expect(page?.title).toBe('Concurrent local winner');
    expect(page?.compiled_truth).toBe('protected concurrent body');
    expect(page?.source_kind).toBe('local:capture');
  });
});
