'use strict';

const crypto = require('crypto');

const RELEASE_DISTRIBUTED_LOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

// Bir vaqtda kelgan so'rovlarni qat'iy FIFO navbatiga tizuvchi,
// xotira tozalanishi kafolatlangan, AbortSignal & fencing-token bilan himoyalangan "Qulf" (Lock) tizimi
class Mutex {
  constructor(defaultTimeoutMs = 15000) {
    this._locks = new Map();
    this.defaultTimeoutMs = defaultTimeoutMs;
    this._nextFencingToken = 1;
  }

  /**
   * Berilgan kalit bo'yicha eksklyuziv qulf (lock) oladi.
   * Qat'iy FIFO promise zanjiridan foydalanadi va deadlocklarning oldini olish uchun
   * xavfsizlik taymeriga (default: 15 soniya) ega.
   *
   * @param {string|number} key - Qulflanuvchi resurs identifikatori (masalan, `chatId`).
   * @param {number} [timeoutMs=15000] - Navbatda kutish yoki ushlab turish maksimal vaqti (ms).
   * @returns {Promise<() => void>} Qulfni bo'shatuvchi (unlock) funksiya.
   */
  async lock(key, timeoutMs = this.defaultTimeoutMs) {
    const lockKey = String(key);
    const prevEntry = this._locks.get(lockKey) || { promise: Promise.resolve(), count: 0 };
    prevEntry.count += 1;

    let release;
    const nextPromise = new Promise((resolve) => {
      release = resolve;
    });

    const chainedPromise = prevEntry.promise.catch(() => {}).then(() => nextPromise);
    this._locks.set(lockKey, { promise: chainedPromise, count: prevEntry.count });

    let released = false;
    let holdTimer = null;

    const doRelease = () => {
      if (released) return;
      released = true;
      if (holdTimer) clearTimeout(holdTimer);
      const entry = this._locks.get(lockKey);
      if (entry) {
        entry.count -= 1;
        if (entry.count <= 0) {
          this._locks.delete(lockKey);
        }
      }
      release();
    };

    let waitTimer = null;
    try {
      await Promise.race([
        prevEntry.promise.catch(() => {}),
        new Promise((_, reject) => {
          waitTimer = setTimeout(() => {
            reject(new Error(`Mutex queue timeout for key: ${lockKey}`));
          }, timeoutMs);
          if (waitTimer.unref) waitTimer.unref();
        }),
      ]);
    } catch (err) {
      doRelease();
      throw err;
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }

    holdTimer = setTimeout(() => {
      doRelease();
    }, timeoutMs);
    if (holdTimer.unref) holdTimer.unref();

    return doRelease;
  }

  /**
   * Berilgan kalit bo'yicha eksklyuziv lock olib, funksiyani bajaradi va
   * bajarilgach (hatto xatolik yuz bersa ham) qulfni kafolatli bo'shatadi.
   * Timeout bo'lganda AbortController.abort() chaqirilib, fencingToken muddati tugatiladi,
   * shunda sekin qolib ketgan operatsiyalar keyingi bosqichda state'ni buza olmaydi.
   *
   * @param {string|number} key - Qulflanuvchi resurs identifikatori.
   * @param {(ctx: { signal: AbortSignal, fencingToken: number, assertActive: () => void }) => Promise<any>} fn
   * @param {number} [timeoutMs=15000] - Maksimal bajarish vaqti (ms).
   * @returns {Promise<any>}
   */
  async runExclusive(key, fn, timeoutMs = this.defaultTimeoutMs) {
    const unlock = await this.lock(key, timeoutMs);
    const fencingToken = this._nextFencingToken++;
    const controller = new AbortController();
    let leaseActive = true;
    const assertActive = () => {
      if (!leaseActive || controller.signal.aborted) {
        const leaseErr = new Error(`Mutex lease expired (fencingToken=${fencingToken}) for key: ${key}`);
        leaseErr.code = 'MUTEX_LEASE_EXPIRED';
        throw leaseErr;
      }
    };

    let execTimer;
    const timeoutPromise = new Promise((_, reject) => {
      execTimer = setTimeout(() => {
        leaseActive = false;
        const err = new Error(`Mutex execution timeout exceeded (${timeoutMs}ms) for key: ${key}`);
        controller.abort(err);
        reject(err);
      }, timeoutMs);
      if (execTimer.unref) execTimer.unref();
    });

    try {
      return await Promise.race([
        Promise.resolve().then(() => fn({ signal: controller.signal, fencingToken, assertActive })),
        timeoutPromise,
      ]);
    } finally {
      leaseActive = false;
      if (execTimer) clearTimeout(execTimer);
      unlock();
    }
  }

  /**
   * Test va monitoring uchun: ayni paytda faol qulflar soni.
   */
  get size() {
    return this._locks.size;
  }

  /**
   * Stale/orphaned locks tozalash (Memory hygiene)
   */
  cleanup() {
    for (const [key, entry] of this._locks.entries()) {
      if (!entry || entry.count <= 0) {
        this._locks.delete(key);
      }
    }
  }
}

/**
 * Acquires a Redis-backed distributed lock with unique owner token + monotonic fencing token.
 * Falls back cleanly to a local token when Redis is offline/dummy.
 */
async function acquireDistributedLock(redis, key, ttlMs = 15000) {
  const lockKey = `dlock:${key}`;
  const ownerToken = crypto.randomBytes(12).toString('hex');
  if (!redis || redis.isDummy || typeof redis.set !== 'function') {
    return { acquired: true, lockKey, ownerToken, fencingToken: Date.now(), isLocalFallback: true };
  }
  try {
    const res = await redis.set(lockKey, ownerToken, 'PX', ttlMs, 'NX');
    if (res !== 'OK') {
      return { acquired: false, lockKey, ownerToken: null, fencingToken: 0, isLocalFallback: false };
    }
    let fencingToken = Date.now();
    if (typeof redis.incr === 'function') {
      try {
        fencingToken = Number(await redis.incr(`${lockKey}:fence`)) || fencingToken;
      } catch {}
    }
    return { acquired: true, lockKey, ownerToken, fencingToken, isLocalFallback: false };
  } catch {
    return { acquired: true, lockKey, ownerToken, fencingToken: Date.now(), isLocalFallback: true };
  }
}

async function releaseDistributedLock(redis, lockInfo) {
  if (!lockInfo || lockInfo.isLocalFallback || !lockInfo.ownerToken || !redis || redis.isDummy) {
    return true;
  }
  try {
    if (typeof redis.eval === 'function') {
      await redis.eval(RELEASE_DISTRIBUTED_LOCK_LUA, 1, lockInfo.lockKey, lockInfo.ownerToken);
      return true;
    }
    const current = await redis.get(lockInfo.lockKey);
    if (current === lockInfo.ownerToken) {
      await redis.del(lockInfo.lockKey);
    }
    return true;
  } catch {
    return false;
  }
}

async function runDistributedExclusive(redis, key, fn, ttlMs = 15000) {
  const lock = await acquireDistributedLock(redis, key, ttlMs);
  if (!lock.acquired) {
    const busyErr = new Error(`Distributed lock busy for key: ${key}`);
    busyErr.code = 'DLOCK_BUSY';
    throw busyErr;
  }
  try {
    return await fn(lock);
  } finally {
    await releaseDistributedLock(redis, lock);
  }
}

const defaultMutex = new Mutex();
defaultMutex.Mutex = Mutex;
defaultMutex.acquireDistributedLock = acquireDistributedLock;
defaultMutex.releaseDistributedLock = releaseDistributedLock;
defaultMutex.runDistributedExclusive = runDistributedExclusive;
defaultMutex.RELEASE_DISTRIBUTED_LOCK_LUA = RELEASE_DISTRIBUTED_LOCK_LUA;
module.exports = defaultMutex;