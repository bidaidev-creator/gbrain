/**
 * v0.28: per-page file lock for atomic markdown read-modify-write.
 *
 * Scoped per page so two parallel `gbrain takes add` calls + a refresh-mode
 * `takes seed` running in autopilot can't race on the same `<slug>.md` file.
 *
 * Lock file path: `~/.gbrain/page-locks/<sha256-of-slug>.lock`. SHA-256
 * keeps filenames safe regardless of slug content (slashes, unicode, etc.).
 *
 * File contents: `{pid}\n{iso-timestamp}\n{ownership-token}`. The pid line
 * is DIAGNOSTIC ONLY. Staleness = mtime older than `LOCK_TTL_MS` (5 min) —
 * i.e. heartbeat/lease recency, nothing else (#2840). PID liveness
 * (`process.kill(pid, 0)`) is deliberately NOT consulted: a PID is only
 * meaningful inside the namespace that produced it, so in containerized
 * deploys sharing `GBRAIN_HOME` across PID namespaces (e.g. `gbrain serve`
 * + `gbrain jobs work` as sibling containers) a LIVE holder resolves to
 * ESRCH and would be stolen milliseconds after it heartbeated — silent
 * last-writer-wins on facts/takes. Same family as the sync lock's
 * refresh-recency rule (GBRAIN_LOCK_STEAL_GRACE): a holder that heartbeated
 * recently is never stolen; dead holders stop refreshing and age past the
 * TTL. Cost: a crashed holder blocks the page for up to the TTL (bounded
 * wait) instead of being reaped instantly on the same host.
 *
 * Ownership for release()/refresh() is the per-acquire random token, never
 * the bare PID — PIDs collide across namespaces, so a same-pid lockfile is
 * not proof it is ours (#2840 false-self direction).
 *
 * Usage:
 *
 *   const lock = await acquirePageLock(slug, { timeoutMs: 30_000 });
 *   try {
 *     // read-modify-write the markdown file
 *   } finally {
 *     await lock.release();
 *   }
 */

import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gbrainPath } from './config.ts';
import { validateSlug } from './utils.ts';

const LOCK_TTL_MS = 5 * 60 * 1000; // 5 minutes — matches eng-review fold spec
// Reaper guards cover only synchronous filesystem calls, but use the same
// conservative lease as page locks so a paused live reclaimer is never stolen.
// A crashed reclaimer therefore causes bounded delay, not a permanent wedge.
const REAPER_GUARD_TTL_MS = LOCK_TTL_MS;

export interface PageLockHandle {
  /** Release the lock if we still hold it. Idempotent. */
  release: () => Promise<void>;
  /** Refresh the mtime + timestamp so the TTL doesn't expire mid-operation. */
  refresh: () => Promise<void>;
  /** Slug the lock was acquired for (for diagnostics). */
  slug: string;
}

export interface AcquirePageLockOpts {
  /** Total wait budget before giving up. Default 0 (no wait — fail fast). */
  timeoutMs?: number;
  /** Polling interval while waiting. Default 200ms. */
  pollMs?: number;
  /** Override lock root for tests. */
  lockRoot?: string;
  /** Optional source coordinate so equal slugs in different sources do not contend. */
  sourceId?: string;
  /**
   * Heartbeat cadence used by withPageLock. Defaults to one third of the
   * five-minute lease. Exposed so short-TTL adversarial tests can exercise
   * renewal without sleeping for minutes; acquirePageLock itself ignores it.
   */
  heartbeatMs?: number;
}

function lockPathFor(slug: string, lockRoot?: string, sourceId?: string): string {
  const canonicalSlug = validateSlug(slug);
  const coordinate = sourceId === undefined
    ? canonicalSlug
    : JSON.stringify([sourceId, canonicalSlug]);
  const sha = createHash('sha256').update(coordinate).digest('hex');
  const dir = lockRoot ?? gbrainPath('page-locks');
  return join(dir, `${sha}.lock`);
}

/** Line 3 of the lock file. Empty string when absent (pre-#2840 format). */
function tokenOf(content: string): string {
  return content.trim().split('\n')[2] ?? '';
}

function makeHandle(slug: string, lockPath: string, pid: number, token: string): PageLockHandle {
  return {
    slug,
    refresh: async () => {
      try {
        // Only heartbeat a lock we still own — if our TTL lapsed and another
        // process reclaimed it, overwriting would clobber ITS heartbeat.
        if (tokenOf(readFileSync(lockPath, 'utf-8')) !== token) return;
        writeFileSync(lockPath, `${pid}\n${new Date().toISOString()}\n${token}\n`);
      } catch {
        /* non-fatal — next acquirer will see it as stale */
      }
    },
    release: async () => {
      try {
        // Token match, not PID match: a foreign-namespace process can share
        // our PID number, and unlinking its lock reopens the #2840 race.
        if (tokenOf(readFileSync(lockPath, 'utf-8')) === token) unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
    },
  };
}

function createOwnedLock(slug: string, lockPath: string, pid: number, token: string): PageLockHandle | null {
  try {
    writeFileSync(lockPath, `${pid}\n${new Date().toISOString()}\n${token}\n`, { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  }
  return makeHandle(slug, lockPath, pid, token);
}

function acquireReaperGuard(guardPath: string, pid: number, token: string): boolean {
  const content = `${pid}\n${new Date().toISOString()}\n${token}\n`;
  const create = (): boolean => {
    try {
      writeFileSync(guardPath, content, { flag: 'wx' });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
    }
  };
  if (create()) return true;

  // A guard can survive process death. Reap only an unchanged guard whose own
  // lease expired; fresh guards always win. The guarded page generation is
  // checked again below before any page lock is removed.
  try {
    const observed = readFileSync(guardPath, 'utf-8');
    if (Date.now() - statSync(guardPath).mtimeMs < REAPER_GUARD_TTL_MS) return false;
    if (readFileSync(guardPath, 'utf-8') !== observed) return false;
    if (Date.now() - statSync(guardPath).mtimeMs < REAPER_GUARD_TTL_MS) return false;
    unlinkSync(guardPath);
  } catch {
    return false;
  }
  return create();
}

/**
 * Serialize stale takeover by the exact observed lease generation. The winner
 * re-reads that generation while holding the guard, replaces it, and creates
 * its new lease before releasing the guard. A delayed observer can therefore
 * never unlink the fresh winner it did not originally inspect.
 */
function tryReclaimStaleLock(
  slug: string,
  lockPath: string,
  observedContent: string,
  pid: number,
  token: string,
): PageLockHandle | null {
  const generation = createHash('sha256').update(observedContent).digest('hex');
  const guardPath = `${lockPath}.reap-${generation}`;
  if (!acquireReaperGuard(guardPath, pid, token)) return null;

  try {
    let currentContent: string;
    let currentAgeMs: number;
    try {
      currentContent = readFileSync(lockPath, 'utf-8');
      currentAgeMs = Date.now() - statSync(lockPath).mtimeMs;
    } catch {
      return null;
    }
    if (currentContent !== observedContent || currentAgeMs < LOCK_TTL_MS) return null;
    try { unlinkSync(lockPath); } catch { return null; }
    return createOwnedLock(slug, lockPath, pid, token);
  } finally {
    try { unlinkSync(guardPath); } catch { /* already gone */ }
  }
}

/** Test seam for a delayed stale-generation observer. */
export function __tryReclaimStalePageLockForTests(
  slug: string,
  lockPath: string,
  observedContent: string,
): PageLockHandle | null {
  return tryReclaimStaleLock(slug, lockPath, observedContent, process.pid, randomUUID());
}

function tryAcquireOnce(slug: string, lockPath: string): PageLockHandle | null {
  const dir = join(lockPath, '..');
  mkdirSync(dir, { recursive: true });
  const pid = process.pid;
  // Namespace-stable per-acquire identity. Release/refresh ownership keys on
  // this, never on the PID (#2840: PIDs collide across PID namespaces).
  const token = randomUUID();

  if (existsSync(lockPath)) {
    try {
      const observedContent = readFileSync(lockPath, 'utf-8');
      const ageMs = Date.now() - statSync(lockPath).mtimeMs;
      // Liveness = heartbeat recency ONLY. Do not consult PID liveness:
      // kill(pid, 0) answers "does this PID exist in MY namespace", which is
      // the wrong question for a lockfile on a volume shared across
      // containers — a live foreign holder is ESRCH here and would be
      // stolen while it works (#2840).
      if (ageMs < LOCK_TTL_MS) return null;
      return tryReclaimStaleLock(slug, lockPath, observedContent, pid, token);
    } catch {
      // The lock vanished mid-check; the exclusive create below decides.
    }
  }

  return createOwnedLock(slug, lockPath, pid, token);
}

/**
 * Acquire a per-page lock. By default fails fast (timeoutMs=0) — a live
 * holder returns null. Pass timeoutMs > 0 to poll until acquired or the
 * deadline expires.
 */
export async function acquirePageLock(
  slug: string,
  opts: AcquirePageLockOpts = {},
): Promise<PageLockHandle | null> {
  const canonicalSlug = validateSlug(slug);
  const lockPath = lockPathFor(canonicalSlug, opts.lockRoot, opts.sourceId);
  const deadline = Date.now() + (opts.timeoutMs ?? 0);
  const pollMs = opts.pollMs ?? 200;

  let attempt = tryAcquireOnce(canonicalSlug, lockPath);
  if (attempt) return attempt;

  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollMs));
    attempt = tryAcquireOnce(canonicalSlug, lockPath);
    if (attempt) return attempt;
  }

  return null;
}

/** Keep a manually acquired lock leased across an async critical section. */
export function startPageLockHeartbeat(
  handle: PageLockHandle,
  heartbeatMs = Math.floor(LOCK_TTL_MS / 3),
): () => void {
  const heartbeat = setInterval(() => {
    void handle.refresh();
  }, Math.max(1, heartbeatMs));
  heartbeat.unref?.();
  return () => clearInterval(heartbeat);
}

/**
 * Convenience wrapper: acquire, run fn, release. Throws if the lock
 * cannot be acquired within the timeout.
 */
export async function withPageLock<T>(
  slug: string,
  fn: () => Promise<T>,
  opts: AcquirePageLockOpts = {},
): Promise<T> {
  const handle = await acquirePageLock(slug, { timeoutMs: 30_000, ...opts });
  if (!handle) {
    throw new Error(`acquirePageLock: could not acquire lock for slug "${slug}" within ${opts.timeoutMs ?? 30_000}ms`);
  }
  const stopHeartbeat = startPageLockHeartbeat(handle, opts.heartbeatMs);
  try {
    return await fn();
  } finally {
    stopHeartbeat();
    await handle.release();
  }
}
