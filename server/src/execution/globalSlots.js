import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { config } from '../config.js';

/**
 * A run-slot limit shared by every server instance, kept in Postgres.
 *
 * The code-runner provider refuses requests past its plan's concurrency
 * (HTTP 429) for the whole account. On Vercel each request may land on a
 * different instance, so the in-memory semaphore in runner.js only limits one
 * instance. This leases one row of `exec_slots` per run instead: at most
 * `limit` rows can be held at once, whatever the number of instances.
 *
 * A lease expires on its own, so a function that is killed mid-run frees its
 * slot after LEASE_SECONDS rather than holding it forever.
 */

const LEASE_SECONDS = 150;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function globalLimit() {
  return Math.min(32, Math.max(1, config.exec.remote.globalConcurrency));
}

async function tryAcquire(holder, limit) {
  const row = await db.get(
    `UPDATE exec_slots SET holder = ?, lease_until = NOW() + (? || ' seconds')::interval
     WHERE slot = (
       SELECT slot FROM exec_slots
       WHERE slot <= ? AND (holder IS NULL OR lease_until < NOW())
       ORDER BY slot LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING slot`,
    holder,
    String(LEASE_SECONDS),
    limit,
  );
  return row?.slot ?? null;
}

/**
 * Wait for a free slot. Resolves to a release function, or throws a 503
 * "busy" error once `maxWaitMs` has passed without one.
 */
export async function acquireGlobalSlot({ maxWaitMs = config.exec.remote.slotWaitMs } = {}) {
  const holder = crypto.randomUUID();
  const limit = globalLimit();
  const deadline = Date.now() + maxWaitMs;
  let delay = 200;
  for (;;) {
    const slot = await tryAcquire(holder, limit);
    if (slot !== null) {
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          await db.run('UPDATE exec_slots SET holder = NULL, lease_until = NULL WHERE slot = ? AND holder = ?', slot, holder);
        } catch (err) {
          // The lease runs out on its own; nothing else to do.
          console.error('[exec] could not release run slot:', err.message);
        }
      };
    }
    if (Date.now() + delay > deadline) {
      throw Object.assign(new Error('The code runner is busy. Try again in a moment.'), { status: 503, slotWaitTimeout: true });
    }
    // Jitter so waiting instances don't all retry in the same millisecond.
    await sleep(delay + Math.floor(Math.random() * delay));
    delay = Math.min(1500, Math.round(delay * 1.5));
  }
}

/** How many slots are held right now (for /api/health). */
export async function globalSlotsInUse() {
  const row = await db.get(
    'SELECT COUNT(*) AS n FROM exec_slots WHERE slot <= ? AND holder IS NOT NULL AND lease_until >= NOW()',
    globalLimit(),
  );
  return row?.n ?? 0;
}
