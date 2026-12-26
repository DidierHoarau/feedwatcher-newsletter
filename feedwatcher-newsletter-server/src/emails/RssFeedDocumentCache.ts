import { HttpConditionalEtag } from "../rss/HttpConditional";

// Bounded LRU of serialized feed documents. A /rss/:id request (including a
// conditional 304) reuses the cached bytes and their ETag instead of rebuilding
// and re-hashing the XML, so its cost tracks the served window, not the
// retained feed size. Entries are keyed by everything that changes the document
// (feed, base URL, sanitizer flags, served window, content timestamp), so a
// changed key never returns a stale document. 64 MiB holds the measured working
// set of all retained feeds (~30 feeds, ~63 MB) without eviction thrash, still
// bounded by the entry count.
export const RSS_FEED_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const RSS_FEED_CACHE_MAX_ENTRIES = 128;

export interface RssFeedDocument {
  xml: string;
  etag: string;
  bytes: number;
}

export interface RssFeedDocumentKeyParams {
  feedId: string;
  baseUrl: string;
  stripTrackingPixels: boolean;
  blockRemoteImages: boolean;
  maxItems: number;
  lastModifiedMs: number;
}

const cache = new Map<string, RssFeedDocument>();
let cachedBytes = 0;

export function RssFeedDocumentCacheKey(params: RssFeedDocumentKeyParams): string {
  return [
    params.feedId,
    params.baseUrl,
    params.stripTrackingPixels ? "strip" : "keep",
    params.blockRemoteImages ? "block" : "allow",
    params.maxItems,
    params.lastModifiedMs,
  ].join("|");
}

function evictOldest(): void {
  const oldestKey = cache.keys().next().value;
  if (oldestKey === undefined) return;
  const oldest = cache.get(oldestKey);
  cache.delete(oldestKey);
  if (oldest) {
    cachedBytes -= oldest.bytes;
  }
}

export function RssFeedDocumentCacheGet(
  key: string,
): RssFeedDocument | undefined {
  const existing = cache.get(key);
  if (!existing) {
    return undefined;
  }
  // Map iteration order is insertion order: re-insert on hit to keep the least
  // recently used entries at the front.
  cache.delete(key);
  cache.set(key, existing);
  return existing;
}

export function RssFeedDocumentCachePut(
  key: string,
  xml: string,
): RssFeedDocument {
  const bytes = Buffer.byteLength(xml, "utf8");
  const document: RssFeedDocument = {
    xml,
    etag: HttpConditionalEtag(xml),
    bytes,
  };
  // A single document over the whole budget is served but never retained, so
  // the cache bound always holds.
  if (bytes > RSS_FEED_CACHE_MAX_BYTES) {
    return document;
  }
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cachedBytes -= existing.bytes;
  }
  cache.set(key, document);
  cachedBytes += bytes;
  while (
    cache.size > RSS_FEED_CACHE_MAX_ENTRIES ||
    cachedBytes > RSS_FEED_CACHE_MAX_BYTES
  ) {
    evictOldest();
  }
  return document;
}

export function RssFeedDocumentCacheReset(): void {
  cache.clear();
  cachedBytes = 0;
}

export function RssFeedDocumentCacheStats(): {
  entries: number;
  bytes: number;
} {
  return { entries: cache.size, bytes: cachedBytes };
}
