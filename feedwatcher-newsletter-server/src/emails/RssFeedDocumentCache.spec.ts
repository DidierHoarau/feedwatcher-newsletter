import { HttpConditionalEtag } from "../rss/HttpConditional";
import {
  RSS_FEED_CACHE_MAX_BYTES,
  RSS_FEED_CACHE_MAX_ENTRIES,
  RssFeedDocumentCacheGet,
  RssFeedDocumentCacheKey,
  RssFeedDocumentCachePut,
  RssFeedDocumentCacheReset,
  RssFeedDocumentCacheStats,
} from "./RssFeedDocumentCache";

const baseParams = {
  feedId: "thedaily",
  baseUrl: "https://svc.example.com",
  stripTrackingPixels: true,
  blockRemoteImages: false,
  maxItems: 200,
  lastModifiedMs: 1000,
};

beforeEach(() => {
  RssFeedDocumentCacheReset();
});

describe("RssFeedDocumentCacheKey", () => {
  it("varies with every document-affecting parameter", () => {
    const base = RssFeedDocumentCacheKey(baseParams);
    expect(RssFeedDocumentCacheKey({ ...baseParams })).toBe(base);
    for (const patch of [
      { feedId: "other" },
      { baseUrl: "https://other.example.com" },
      { stripTrackingPixels: false },
      { blockRemoteImages: true },
      { maxItems: 10 },
      { lastModifiedMs: 2000 },
    ]) {
      expect(RssFeedDocumentCacheKey({ ...baseParams, ...patch })).not.toBe(
        base,
      );
    }
  });
});

describe("RssFeedDocumentCache", () => {
  it("stores a document and returns it with an ETag derived from the bytes", () => {
    const key = RssFeedDocumentCacheKey(baseParams);
    const document = RssFeedDocumentCachePut(key, "<rss>v1</rss>");
    expect(document.etag).toBe(HttpConditionalEtag("<rss>v1</rss>"));

    const hit = RssFeedDocumentCacheGet(key);
    expect(hit?.xml).toBe("<rss>v1</rss>");
    expect(hit?.etag).toBe(document.etag);
    expect(RssFeedDocumentCacheStats().entries).toBe(1);
  });

  it("returns undefined for a miss", () => {
    expect(RssFeedDocumentCacheGet("missing")).toBeUndefined();
  });

  it("replaces an existing key without leaking bytes", () => {
    RssFeedDocumentCachePut("k", "<rss>a</rss>");
    RssFeedDocumentCachePut("k", "<rss>bb</rss>");
    expect(RssFeedDocumentCacheStats().entries).toBe(1);
    expect(RssFeedDocumentCacheStats().bytes).toBe(
      Buffer.byteLength("<rss>bb</rss>", "utf8"),
    );
    expect(RssFeedDocumentCacheGet("k")?.xml).toBe("<rss>bb</rss>");
  });

  it("evicts the least recently used entry at the entry bound", () => {
    for (let i = 0; i < RSS_FEED_CACHE_MAX_ENTRIES; i++) {
      RssFeedDocumentCachePut(`k${i}`, `<rss>${i}</rss>`);
    }
    // A hit promotes k0, so k1 is now the least recently used.
    expect(RssFeedDocumentCacheGet("k0")).toBeDefined();
    RssFeedDocumentCachePut("k-new", "<rss>new</rss>");

    expect(RssFeedDocumentCacheGet("k0")).toBeDefined();
    expect(RssFeedDocumentCacheGet("k1")).toBeUndefined();
    expect(RssFeedDocumentCacheGet("k-new")).toBeDefined();
    expect(RssFeedDocumentCacheStats().entries).toBe(
      RSS_FEED_CACHE_MAX_ENTRIES,
    );
  });

  it("evicts the oldest document when the byte budget is exceeded", () => {
    // Two documents each just over half the budget exceed it together.
    const doc = "x".repeat(Math.floor(RSS_FEED_CACHE_MAX_BYTES / 2) + 1);
    RssFeedDocumentCachePut("a", doc);
    RssFeedDocumentCachePut("b", doc);

    expect(RssFeedDocumentCacheGet("a")).toBeUndefined();
    expect(RssFeedDocumentCacheGet("b")).toBeDefined();
    expect(RssFeedDocumentCacheStats().bytes).toBe(
      Buffer.byteLength(doc, "utf8"),
    );
  });

  it("serves but does not cache a document larger than the whole budget", () => {
    const doc = "x".repeat(RSS_FEED_CACHE_MAX_BYTES + 1);
    const document = RssFeedDocumentCachePut("big", doc);

    expect(document.xml).toBe(doc);
    expect(document.etag).toBe(HttpConditionalEtag(doc));
    expect(RssFeedDocumentCacheGet("big")).toBeUndefined();
    expect(RssFeedDocumentCacheStats()).toEqual({ entries: 0, bytes: 0 });
  });

  it("clears every entry on reset", () => {
    RssFeedDocumentCachePut("k", "<rss>v1</rss>");
    RssFeedDocumentCacheReset();
    expect(RssFeedDocumentCacheGet("k")).toBeUndefined();
    expect(RssFeedDocumentCacheStats()).toEqual({ entries: 0, bytes: 0 });
  });
});
