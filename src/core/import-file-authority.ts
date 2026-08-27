import type { BrainEngine } from './engine.ts';

export type SealedRootMcpRestore = 'not-applicable' | 'allowed' | 'denied';

/** Classify the narrow root-MCP path/slug fallback without trusting the file. */
export async function classifySealedRootMcpRestore(
  engine: BrainEngine,
  slug: string,
  normalizedRelativePath: string,
  sourceId: string,
  trustedCanonicalReplay: boolean,
): Promise<SealedRootMcpRestore> {
  if (slug.includes('/') || normalizedRelativePath !== `mcp/pages/${slug}.md`) {
    return 'not-applicable';
  }
  const existing = await engine.getPage(slug, { sourceId });
  if (existing?.source_kind === 'mcp:put_page') return 'allowed';
  // Trusted replay may establish the marker only when no target row exists.
  // It is not an authority escalation for an occupied non-MCP root slug.
  return trustedCanonicalReplay && existing === null ? 'allowed' : 'denied';
}

export function sealedRootMcpDeniedResult(
  expectedSlug: string,
  declaredSlug: string,
  normalizedRelativePath: string,
) {
  return {
    slug: expectedSlug,
    status: 'skipped' as const,
    chunks: 0,
    error:
      `Frontmatter slug "${declaredSlug}" maps from sealed MCP path "${normalizedRelativePath}", ` +
      `but the target is not an MCP-owned page. Use trusted canonical replay only for a reviewed rebuild artifact.`,
  };
}
