const ORIGIN_PROFILE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Normalize an operator-controlled profile identifier for durable provenance. */
export function normalizeOriginProfile(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return ORIGIN_PROFILE_RE.test(normalized) ? normalized : undefined;
}

/**
 * Resolve trusted local-process identity. Remote HTTP callers never use this:
 * their identity comes from authenticated OAuth client metadata.
 */
export function resolveLocalOriginProfile(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = normalizeOriginProfile(env.GBRAIN_ORIGIN_PROFILE);
  if (explicit) return explicit;

  const hermesProfile = normalizeOriginProfile(env.HERMES_PROFILE);
  if (hermesProfile) return hermesProfile;

  const home = env.HERMES_HOME?.replace(/\/+$/, '');
  if (!home) return undefined;
  if (/(^|\/)\.hermes$/.test(home)) return 'default';
  const match = home.match(/\/\.hermes\/profiles\/([^/]+)$/);
  return normalizeOriginProfile(match?.[1]);
}
