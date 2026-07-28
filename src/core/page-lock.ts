/**
 * Per-page cross-process lock for Markdown read-modify-write operations.
 *
 * Lock identity is the normalized `(sourceId, slug)` coordinate. Lock files
 * are created by macOS `shlock`, which publishes a complete PID file via the
 * atomic link(2) "dot locking" algorithm and safely reclaims dead-PID owners.
 * A separate owner-token sidecar prevents an old in-process handle from
 * releasing a later owner after out-of-protocol filesystem intervention.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gbrainPath } from './config.ts';
import { validateSlug } from './utils.ts';

const LOCK_TTL_MS = 5 * 60 * 1000;
const SHLOCK_PATH = '/usr/bin/shlock';

export interface PageLockHandle {
  /** Release the lock if this token still owns it. Idempotent. */
  release: () => Promise<void>;
  /** Refresh the lock and owner-sidecar mtimes. */
  refresh: () => Promise<void>;
  /** Normalized slug the lock was acquired for. */
  slug: string;
}

export interface AcquirePageLockOpts {
  /** Total wait budget before giving up. Default 0 (fail fast). */
  timeoutMs?: number;
  /** Polling interval while waiting. Default 200ms. */
  pollMs?: number;
  /** Override lock root for tests. */
  lockRoot?: string;
  /** Optional source coordinate so equal slugs in different sources do not contend. */
  sourceId?: string;
  /** Retained for heartbeat tuning/backward API compatibility. */
  staleMs?: number;
  /** Override automatic renewal interval. Set to 0 to disable. */
  heartbeatMs?: number;
}

function lockPathFor(slug: string, lockRoot?: string, sourceId?: string): string {
  const canonicalSlug = validateSlug(slug);
  const coordinate = sourceId === undefined
    ? canonicalSlug
    : JSON.stringify([sourceId, canonicalSlug]);
  const sha = createHash('sha256').update(coordinate).digest('hex');
  return join(lockRoot ?? gbrainPath('page-locks'), `${sha}.lock`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function readAsciiPid(path: string): number | null {
  try {
    const value = readFileSync(path, 'utf-8');
    if (!/^\d+\n?$/.test(value)) return null;
    const pid = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}


function writeOwnerToken(ownerPath: string, token: string): void {
  const temp = `${ownerPath}.${process.pid}.${token}.tmp`;
  writeFileSync(temp, `${token}\n`, { encoding: 'utf-8', mode: 0o600 });
  renameSync(temp, ownerPath);
}

function readOwnerToken(ownerPath: string): string | null {
  try {
    return readFileSync(ownerPath, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Atomically acquire through shlock. Existing malformed/legacy records always
 * fail closed: conforming code cannot publish one, and automatic unlink would
 * let concurrent cleaners race with a newly acquired valid lock. Operators
 * may remove malformed residue only after verifying no writer is active.
 */
function tryAcquireOnce(lockPath: string): string | null {
  mkdirSync(join(lockPath, '..'), { recursive: true });

  if (existsSync(lockPath) && readAsciiPid(lockPath) === null) {
    return null;
  }

  const result = spawnSync(SHLOCK_PATH, ['-f', lockPath, '-p', String(process.pid)], {
    encoding: 'utf-8',
    stdio: 'ignore',
  });
  if (result.error) {
    throw new Error(`page lock requires ${SHLOCK_PATH}: ${result.error.message}`);
  }
  if (result.status !== 0) return null;

  const token = randomUUID();
  try {
    writeOwnerToken(`${lockPath}.owner`, token);
  } catch (err) {
    try { unlinkSync(lockPath); } catch { /* best effort rollback */ }
    throw err;
  }
  return token;
}

export async function acquirePageLock(
  slug: string,
  opts: AcquirePageLockOpts = {},
): Promise<PageLockHandle | null> {
  const canonicalSlug = validateSlug(slug);
  const lockPath = lockPathFor(canonicalSlug, opts.lockRoot, opts.sourceId);
  const ownerPath = `${lockPath}.owner`;
  const deadline = Date.now() + (opts.timeoutMs ?? 0);
  const pollMs = opts.pollMs ?? 200;
  let token = tryAcquireOnce(lockPath);
  while (token === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, pollMs));
    token = tryAcquireOnce(lockPath);
  }
  if (token === null) return null;
  const ownedToken = token;

  return {
    slug: canonicalSlug,
    refresh: async () => {
      try {
        if (readOwnerToken(ownerPath) !== ownedToken) return;
        if (readAsciiPid(lockPath) !== process.pid) return;
        const now = new Date();
        utimesSync(lockPath, now, now);
        utimesSync(ownerPath, now, now);
      } catch {
        /* non-fatal; PID liveness remains authoritative */
      }
    },
    release: async () => {
      try {
        if (readOwnerToken(ownerPath) !== ownedToken) return;
        if (readAsciiPid(lockPath) !== process.pid) return;
        unlinkSync(lockPath);
      } catch {
        return;
      }
      try {
        if (readOwnerToken(ownerPath) === ownedToken) unlinkSync(ownerPath);
      } catch {
        /* already gone or replaced */
      }
    },
  };
}

export async function withPageLock<T>(
  slug: string,
  fn: () => Promise<T>,
  opts: AcquirePageLockOpts = {},
): Promise<T> {
  const handle = await acquirePageLock(slug, { timeoutMs: 30_000, ...opts });
  if (!handle) {
    throw new Error(
      `acquirePageLock: could not acquire lock for slug "${slug}" within ${opts.timeoutMs ?? 30_000}ms`,
    );
  }
  const heartbeatMs = opts.heartbeatMs
    ?? Math.max(1_000, Math.floor((opts.staleMs ?? LOCK_TTL_MS) / 3));
  const heartbeat = heartbeatMs > 0
    ? setInterval(() => { void handle.refresh(); }, heartbeatMs)
    : null;
  try {
    return await fn();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await handle.release();
  }
}
