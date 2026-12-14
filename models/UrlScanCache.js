/**
 * models/UrlScanCache.js — 3-Hour TTL Cache for 4-Layer URL Scan Results
 * ------------------------------------------------------------------------
 * Uses MongoDB TTL index (expireAfterSeconds: 10800) when Mongoose is connected,
 * and falls back transparently to a bounded 500-entry in-memory TTL cache.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');

const TTL_SECONDS = 10800; // 3 hours
const MEMORY_MAX_ENTRIES = 500;

const urlScanCacheSchema = new mongoose.Schema({
  urlHash: { type: String, required: true, unique: true, index: true },
  normalizedUrl: { type: String, required: true },
  result: { type: mongoose.Schema.Types.Mixed, required: true },
  createdAt: { type: Date, default: Date.now, expires: TTL_SECONDS }
});

const UrlScanCache = mongoose.models.UrlScanCache || mongoose.model('UrlScanCache', urlScanCacheSchema);

const memoryCache = new Map(); // urlHash -> { result, expiresAt }

function hashNormalizedUrl(normalizedUrl) {
  return crypto.createHash('sha256').update(String(normalizedUrl)).digest('hex');
}

function pruneMemoryCache() {
  const now = Date.now();
  for (const [k, entry] of memoryCache.entries()) {
    if (entry.expiresAt <= now) {
      memoryCache.delete(k);
    }
  }
  while (memoryCache.size > MEMORY_MAX_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    memoryCache.delete(oldestKey);
  }
}

async function getCachedUrlScan(normalizedUrl) {
  const urlHash = hashNormalizedUrl(normalizedUrl);
  const now = Date.now();

  if (mongoose.connection.readyState === 1) {
    try {
      const doc = await UrlScanCache.findOne({ urlHash }).lean();
      if (doc && doc.result) {
        const ageMs = now - new Date(doc.createdAt).getTime();
        if (ageMs < TTL_SECONDS * 1000) {
          return doc.result;
        }
      }
    } catch (err) {
      console.warn('[UrlScanCache Mongo Read Warning]:', err.message);
    }
  }

  const memEntry = memoryCache.get(urlHash);
  if (memEntry) {
    if (memEntry.expiresAt > now) {
      return memEntry.result;
    }
    memoryCache.delete(urlHash);
  }

  return null;
}

async function setCachedUrlScan(normalizedUrl, result) {
  const urlHash = hashNormalizedUrl(normalizedUrl);
  const expiresAt = Date.now() + TTL_SECONDS * 1000;

  // Always update in-memory cache as fast local layer
  memoryCache.set(urlHash, { result, expiresAt });
  pruneMemoryCache();

  if (mongoose.connection.readyState === 1) {
    try {
      await UrlScanCache.findOneAndUpdate(
        { urlHash },
        {
          urlHash,
          normalizedUrl,
          result,
          createdAt: new Date()
        },
        { upsert: true, new: true }
      );
    } catch (err) {
      console.warn('[UrlScanCache Mongo Write Warning]:', err.message);
    }
  }
}

module.exports = {
  UrlScanCache,
  getCachedUrlScan,
  setCachedUrlScan,
  TTL_SECONDS
};
