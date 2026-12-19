'use strict';

/**
 * ByteBoundedCache (RAM-002)
 *
 * LRU cache bounded by BOTH entry count AND estimated byte size,
 * with per-entry max byte limit, TTL expiry, and eviction telemetry.
 */

function defaultSizeOf(value) {
  if (value === null || value === undefined) return 8;
  if (Buffer.isBuffer(value)) return value.length;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return value.byteLength || 0;
  }
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (typeof value === 'number' || typeof value === 'boolean') return 8;
  try {
    const serialized = JSON.stringify(value);
    return serialized ? Buffer.byteLength(serialized, 'utf8') : 16;
  } catch {
    return 1024;
  }
}

class ByteBoundedCache {
  constructor(options = {}) {
    this.name = options.name || 'ByteBoundedCache';
    this.maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 500;
    this.maxSizeBytes = Number.isFinite(options.maxSizeBytes) && options.maxSizeBytes > 0 ? options.maxSizeBytes : 10 * 1024 * 1024;
    this.maxEntryBytes = Number.isFinite(options.maxEntryBytes) && options.maxEntryBytes > 0 ? options.maxEntryBytes : Math.min(2 * 1024 * 1024, this.maxSizeBytes);
    this.ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : 30 * 60 * 1000;
    this._sizeOf = typeof options.sizeOf === 'function' ? options.sizeOf : defaultSizeOf;

    this._map = new Map(); // key -> { value, bytes, expiresAt }
    this._currentBytes = 0;

    this._metrics = {
      hits: 0,
      misses: 0,
      sets: 0,
      oversizedRejected: 0,
      evictionsByCount: 0,
      evictionsByBytes: 0,
      evictionsByTtl: 0,
    };
  }

  get size() {
    return this._map.size;
  }

  get byteSize() {
    return this._currentBytes;
  }

  get(key) {
    const entry = this._map.get(key);
    if (!entry) {
      this._metrics.misses++;
      return undefined;
    }
    const now = Date.now();
    if (entry.expiresAt <= now) {
      this._removeEntry(key, entry, 'ttl');
      this._metrics.misses++;
      return undefined;
    }
    // Refresh LRU order
    this._map.delete(key);
    this._map.set(key, entry);
    this._metrics.hits++;
    return entry.value;
  }

  has(key) {
    const entry = this._map.get(key);
    if (!entry) return false;
    if (entry.expiresAt <= Date.now()) {
      this._removeEntry(key, entry, 'ttl');
      return false;
    }
    return true;
  }

  set(key, value, customTtlMs) {
    const bytes = Math.max(0, Number(this._sizeOf(value)) || 0);
    if (bytes > this.maxEntryBytes) {
      this._metrics.oversizedRejected++;
      return false;
    }

    const existing = this._map.get(key);
    if (existing) {
      this._currentBytes = Math.max(0, this._currentBytes - existing.bytes);
      this._map.delete(key);
    }

    const ttl = Number.isFinite(customTtlMs) && customTtlMs > 0 ? customTtlMs : this.ttlMs;
    const entry = { value, bytes, expiresAt: Date.now() + ttl };

    // Evict expired first if under pressure
    if (this._currentBytes + bytes > this.maxSizeBytes || this._map.size >= this.maxEntries) {
      this.sweep();
    }

    // Evict LRU entries until both count & byte budgets fit
    while (this._map.size >= this.maxEntries) {
      const oldestKey = this._map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this._map.get(oldestKey);
      this._removeEntry(oldestKey, oldest, 'count');
    }

    while (this._currentBytes + bytes > this.maxSizeBytes && this._map.size > 0) {
      const oldestKey = this._map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this._map.get(oldestKey);
      this._removeEntry(oldestKey, oldest, 'bytes');
    }

    this._map.set(key, entry);
    this._currentBytes += bytes;
    this._metrics.sets++;
    return true;
  }

  delete(key) {
    const entry = this._map.get(key);
    if (!entry) return false;
    this._removeEntry(key, entry, null);
    return true;
  }

  clear() {
    this._map.clear();
    this._currentBytes = 0;
  }

  sweep(now = Date.now()) {
    let removed = 0;
    for (const [key, entry] of this._map.entries()) {
      if (entry.expiresAt <= now) {
        this._removeEntry(key, entry, 'ttl');
        removed++;
      }
    }
    return removed;
  }

  keys() {
    this.sweep();
    return this._map.keys();
  }

  values() {
    this.sweep();
    const out = [];
    for (const entry of this._map.values()) out.push(entry.value);
    return out;
  }

  _removeEntry(key, entry, reason) {
    this._map.delete(key);
    if (entry) {
      this._currentBytes = Math.max(0, this._currentBytes - entry.bytes);
    }
    if (reason === 'ttl') this._metrics.evictionsByTtl++;
    else if (reason === 'count') this._metrics.evictionsByCount++;
    else if (reason === 'bytes') this._metrics.evictionsByBytes++;
  }

  getStats() {
    return {
      name: this.name,
      size: this._map.size,
      maxEntries: this.maxEntries,
      byteSize: this._currentBytes,
      maxSizeBytes: this.maxSizeBytes,
      maxEntryBytes: this.maxEntryBytes,
      ...this._metrics,
    };
  }
}

module.exports = { ByteBoundedCache, defaultSizeOf };
