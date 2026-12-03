import * as fs from "fs";
import * as os from "os";
import path from "path";
import Fastify, { FastifyInstance } from "fastify";
import { Config } from "../Config";
import {
  EmailsDataInit,
  EmailFeedsListAll,
  EmailItemsBatchSave,
} from "../emails/EmailsData";
import { EmailItem } from "../emails/EmailFetcher";
import { RssFeedDocumentCacheStats } from "../emails/RssFeedDocumentCache";
import {
  FeedIdentityEnsureTokens,
  FeedIdentityGetFeedUrlId,
  FeedIdentityInit,
} from "../feeds/FeedIdentity";
import { FeedSettingsSave } from "../feeds/FeedSettings";
import {
  ServerStatusRecordFetchError,
  ServerStatusRecordFetchSuccess,
} from "../ServerStatus";
import * as OTelContextMock from "../OTelContext";
import { RssRoutes } from "./RssRoutes";

// The route logger is a module-level constant, so OTelContext must be mocked
// before RssRoutes is imported (jest hoists this call).
jest.mock("../OTelContext", () => {
  const logger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
  return {
    OTelLogger: () => ({ createModuleLogger: () => logger }),
    OTelRequestSpan: () => ({}),
    OTelRunWithRequestContext: (
      _request: unknown,
      handler: () => unknown,
    ) => handler(),
    OTelTracer: () => ({ startSpan: () => ({ end: jest.fn() }) }),
    __mockLogger: logger,
  };
});

interface LoggerMock {
  debug: jest.Mock;
  info: jest.Mock;
  warn: jest.Mock;
  error: jest.Mock;
}

const mockLogger = (
  OTelContextMock as unknown as { __mockLogger: LoggerMock }
).__mockLogger;

function loggedText(): string {
  return [
    ...mockLogger.debug.mock.calls,
    ...mockLogger.info.mock.calls,
    ...mockLogger.warn.mock.calls,
    ...mockLogger.error.mock.calls,
  ]
    .flat()
    .map((arg) => String(arg))
    .join("\n");
}

function makeItem(overrides: Partial<EmailItem> = {}): EmailItem {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    messageId: "<daily-1@example.com>",
    senderName: "The Daily",
    senderEmail: "news@example.com",
    subject: "Daily issue",
    body: "<p>Daily issue body</p>",
    dateReceived: "2026-10-15T08:00:00.000Z",
    dateCreated: "2026-10-15T08:00:00.000Z",
    ...overrides,
  };
}

let dataDir: string;
let fastify: FastifyInstance;
let config: Config;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rssroutes-"));
  EmailsDataInit(7, dataDir);
  FeedIdentityInit({
    ignoreList: "",
    overrides: {},
    privateUrls: true,
    dataDir,
  });
  EmailItemsBatchSave([makeItem()]);
  config = Object.assign(new Config(), {
    PUBLIC_URL: "",
    DATA_DIR: dataDir,
  });
  fastify = Fastify();
  fastify.register(new RssRoutes(config).getRoutes, { prefix: "/rss" });
  // Seeding emits info logs of its own; only request logs are under test.
  jest.clearAllMocks();
});

afterEach(async () => {
  await fastify.close();
});

describe("feed token redaction in logs", () => {
  it("logs only the feed id when a feed token is invalid", async () => {
    const wrongToken = "0".repeat(24);
    const response = await fastify.inject({
      method: "GET",
      url: `/rss/thedaily.${wrongToken}`,
    });
    expect(response.statusCode).toBe(404);

    expect(loggedText()).toContain("thedaily");
    expect(loggedText()).not.toContain(wrongToken);
    expect(mockLogger.info).toHaveBeenCalledWith(
      "Invalid feed token for feed: thedaily",
      expect.anything(),
    );
  });

  it("never logs the token of a valid tokenized feed request", async () => {
    const urlId = FeedIdentityGetFeedUrlId("thedaily");
    const token = urlId.slice(urlId.indexOf(".") + 1);
    expect(token.length).toBeGreaterThan(0);
    jest.clearAllMocks();

    const response = await fastify.inject({
      method: "GET",
      url: `/rss/${urlId}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/rss+xml");
    expect(loggedText()).not.toContain(token);
  });
});

describe("feed ids without Latin characters", () => {
  it("serves a tokenized feed for a non-Latin sender and 404s unknown fallback ids", async () => {
    EmailItemsBatchSave([
      makeItem({
        id: "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        messageId: "<cn-news@example.com>",
        senderName: "中文日报",
        senderEmail: "cn@example.com",
        subject: "今日要闻",
      }),
    ]);
    const feed = EmailFeedsListAll().find(
      (entry) => entry.senderName === "中文日报",
    );
    expect(feed?.feedId).toMatch(/^sender-[0-9a-f]{8}$/);
    FeedIdentityEnsureTokens([feed!.feedId]);
    const urlId = FeedIdentityGetFeedUrlId(feed!.feedId);
    expect(urlId.startsWith(".")).toBe(false);

    const response = await fastify.inject({
      method: "GET",
      url: `/rss/${urlId}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/rss+xml");

    const unknown = await fastify.inject({
      method: "GET",
      url: "/rss/sender-deadbeef",
    });
    expect(unknown.statusCode).toBe(404);
  });

  it("does not write feed-tokens.json while serving listings", async () => {
    FeedIdentityEnsureTokens(["thedaily"]);
    const tokensPath = path.join(dataDir, "feed-tokens.json");
    const before = fs.readFileSync(tokensPath, "utf8");
    const mtime = fs.statSync(tokensPath).mtimeMs;

    const listResponse = await fastify.inject({ method: "GET", url: "/rss/" });
    const opmlResponse = await fastify.inject({
      method: "GET",
      url: "/rss/opml",
    });
    expect(listResponse.statusCode).toBe(200);
    expect(opmlResponse.statusCode).toBe(200);

    expect(fs.readFileSync(tokensPath, "utf8")).toBe(before);
    expect(fs.statSync(tokensPath).mtimeMs).toBe(mtime);
  });
});

describe("feed archive", () => {
  it("serves a tokenized archive with subject, summary, date and view link", async () => {
    const urlId = FeedIdentityGetFeedUrlId("thedaily");
    const response = await fastify.inject({
      method: "GET",
      url: `/rss/${urlId}/archive`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("Daily issue");
    expect(response.body).toContain("Daily issue body");
    expect(response.body).toContain("Thu, 15 Oct 2026 08:00:00 GMT");
    expect(response.body).toContain(
      "/view/11111111-1111-4111-8111-111111111111",
    );
    expect(response.body).not.toContain("<script");
    expect(response.body).toContain("1 retained email(s)");
  });

  it("accepts bare ids by default and rejects them in strict private mode", async () => {
    const bare = await fastify.inject({ method: "GET", url: "/rss/thedaily/archive" });
    expect(bare.statusCode).toBe(200);

    const urlId = FeedIdentityGetFeedUrlId("thedaily");
    FeedIdentityInit({
      ignoreList: "",
      overrides: {},
      privateUrls: true,
      privateUrlsStrict: true,
      dataDir,
    });
    const strictBare = await fastify.inject({
      method: "GET",
      url: "/rss/thedaily/archive",
    });
    expect(strictBare.statusCode).toBe(404);
    const strictTokenized = await fastify.inject({
      method: "GET",
      url: `/rss/${urlId}/archive`,
    });
    expect(strictTokenized.statusCode).toBe(200);
  });

  it("returns 404 for an invalid token without logging it", async () => {
    const wrongToken = "0".repeat(24);
    const response = await fastify.inject({
      method: "GET",
      url: `/rss/thedaily.${wrongToken}/archive`,
    });
    expect(response.statusCode).toBe(404);
    expect(loggedText()).toContain("thedaily");
    expect(loggedText()).not.toContain(wrongToken);
  });

  it("returns 404 for an unknown feed", async () => {
    const response = await fastify.inject({
      method: "GET",
      url: "/rss/ghostfeed/archive",
    });
    expect(response.statusCode).toBe(404);
  });

  it("answers conditional requests and changes the ETag after an append", async () => {
    const urlId = FeedIdentityGetFeedUrlId("thedaily");
    const url = `/rss/${urlId}/archive`;
    const first = await fastify.inject({ method: "GET", url });
    expect(first.statusCode).toBe(200);
    expect(first.headers.etag).toMatch(/^".+"$/);
    expect(first.headers["last-modified"]).toBeTruthy();
    expect(first.headers["cache-control"]).toBe("private, no-cache");

    const notModified = await fastify.inject({
      method: "GET",
      url,
      headers: { "if-none-match": first.headers.etag as string },
    });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.body).toBe("");

    EmailItemsBatchSave([
      makeItem({
        id: "99999999-9999-4999-8999-999999999999",
        messageId: "<daily-archive-new@example.com>",
        subject: "Fresh archive issue",
        body: "<p>Fresh archive body</p>",
        dateReceived: new Date().toISOString(),
        dateCreated: new Date().toISOString(),
      }),
    ]);
    const changed = await fastify.inject({
      method: "GET",
      url,
      headers: { "if-none-match": first.headers.etag as string },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(first.headers.etag);
    expect(changed.body).toContain("Fresh archive issue");
  });

  it("lists every retained email while the feed is capped", async () => {
    EmailItemsBatchSave([
      makeItem({
        id: "22222222-2222-4222-8222-222222222222",
        messageId: "<daily-2@example.com>",
        subject: "Second daily issue",
        body: "<p>Second body</p>",
        dateReceived: "2026-10-16T08:00:00.000Z",
        dateCreated: "2026-10-16T08:00:00.000Z",
      }),
      makeItem({
        id: "33333333-3333-4333-8333-333333333333",
        messageId: "<daily-3@example.com>",
        subject: "Third daily issue",
        body: "<p>Third body</p>",
        dateReceived: "2026-10-17T08:00:00.000Z",
        dateCreated: "2026-10-17T08:00:00.000Z",
      }),
    ]);
    config.FEED_MAX_ITEMS = 1;

    const feed = await fastify.inject({ method: "GET", url: "/rss/thedaily" });
    expect(feed.statusCode).toBe(200);
    expect((feed.body.match(/<item>/g) || [])).toHaveLength(1);
    expect(feed.body).toContain("Third daily issue");
    expect(feed.body).not.toContain("Second daily issue");

    const archive = await fastify.inject({
      method: "GET",
      url: "/rss/thedaily/archive",
    });
    expect(archive.statusCode).toBe(200);
    for (const subject of [
      "Daily issue",
      "Second daily issue",
      "Third daily issue",
    ]) {
      expect(archive.body).toContain(subject);
    }
    expect(archive.body).toContain(
      "3 retained email(s). The RSS feed serves the newest 1.",
    );
  });
});

describe("feed conditional requests", () => {
  it("serves 200 then 304 from the cached document, and rebuilds after an append", async () => {
    const url = "/rss/thedaily";
    const first = await fastify.inject({ method: "GET", url });
    expect(first.statusCode).toBe(200);
    expect(first.headers.etag).toMatch(/^".+"$/);
    expect(first.headers["last-modified"]).toBeTruthy();
    expect(first.headers["cache-control"]).toBe("private, no-cache");
    expect(first.body).toContain("Daily issue");
    expect(RssFeedDocumentCacheStats().entries).toBe(1);

    const notModified = await fastify.inject({
      method: "GET",
      url,
      headers: { "if-none-match": first.headers.etag as string },
    });
    expect(notModified.statusCode).toBe(304);
    expect(notModified.body).toBe("");
    expect(notModified.headers.etag).toBe(first.headers.etag);
    // The conditional hit reuses the cached entry instead of rebuilding.
    expect(RssFeedDocumentCacheStats().entries).toBe(1);

    EmailItemsBatchSave([
      makeItem({
        id: "99999999-9999-4999-8999-999999999999",
        messageId: "<daily-feed-new@example.com>",
        subject: "Fresh feed issue",
        body: "<p>Fresh feed body</p>",
        dateReceived: new Date().toISOString(),
        dateCreated: new Date().toISOString(),
      }),
    ]);

    const changed = await fastify.inject({
      method: "GET",
      url,
      headers: { "if-none-match": first.headers.etag as string },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(first.headers.etag);
    expect(changed.body).toContain("Fresh feed issue");
  });
});

describe("archive pagination", () => {
  function seedFive(): void {
    EmailItemsBatchSave([
      makeItem({
        id: "22222222-2222-4222-8222-222222222222",
        messageId: "<page-2@example.com>",
        subject: "Page item 2",
        dateReceived: "2026-10-16T08:00:00.000Z",
        dateCreated: "2026-10-16T08:00:00.000Z",
      }),
      makeItem({
        id: "33333333-3333-4333-8333-333333333333",
        messageId: "<page-3@example.com>",
        subject: "Page item 3",
        dateReceived: "2026-10-17T08:00:00.000Z",
        dateCreated: "2026-10-17T08:00:00.000Z",
      }),
      makeItem({
        id: "44444444-4444-4444-8444-444444444444",
        messageId: "<page-4@example.com>",
        subject: "Page item 4",
        dateReceived: "2026-10-18T08:00:00.000Z",
        dateCreated: "2026-10-18T08:00:00.000Z",
      }),
      makeItem({
        id: "55555555-5555-4555-8555-555555555555",
        messageId: "<page-5@example.com>",
        subject: "Page item 5",
        dateReceived: "2026-10-19T08:00:00.000Z",
        dateCreated: "2026-10-19T08:00:00.000Z",
      }),
    ]);
  }

  it("serves one bounded page at a time with newer/older links", async () => {
    seedFive();
    config.FEED_ARCHIVE_PAGE_SIZE = 2;
    const url = "/rss/thedaily/archive";

    const page1 = await fastify.inject({ method: "GET", url });
    expect(page1.statusCode).toBe(200);
    expect(page1.body).toContain("Page item 5");
    expect(page1.body).toContain("Page item 4");
    expect(page1.body).not.toContain("Page item 3");
    expect(page1.body).not.toContain(">Daily issue<");
    expect(page1.body).toContain("5 retained email(s)");
    expect(page1.body).toContain("Page 1 of 3");
    expect(page1.body).not.toContain("&larr; Newer</a>");
    expect(page1.body).toContain("?page=2");

    const page2 = await fastify.inject({
      method: "GET",
      url: `${url}?page=2`,
    });
    expect(page2.body).toContain("Page item 3");
    expect(page2.body).toContain("Page item 2");
    expect(page2.body).not.toContain("Page item 5");
    expect(page2.body).toContain("Page 2 of 3");
    expect(page2.body).toContain("?page=1");
    expect(page2.body).toContain("?page=3");

    const page3 = await fastify.inject({
      method: "GET",
      url: `${url}?page=3`,
    });
    expect(page3.body).toContain("Page 3 of 3");
    expect(page3.body).toContain(">Daily issue<");
    expect(page3.body).not.toContain("Older &rarr;</a>");
  });

  it("clamps an out-of-range page and defaults an invalid one", async () => {
    seedFive();
    config.FEED_ARCHIVE_PAGE_SIZE = 2;
    const url = "/rss/thedaily/archive";

    const last = await fastify.inject({ method: "GET", url: `${url}?page=999` });
    expect(last.body).toContain("Page 3 of 3");
    expect(last.body).toContain(">Daily issue<");

    const first = await fastify.inject({ method: "GET", url: `${url}?page=abc` });
    expect(first.body).toContain("Page 1 of 3");
    expect(first.body).toContain("Page item 5");
  });
});

describe("feed settings: hidden and merged feeds", () => {
  function seedBrew(): void {
    EmailItemsBatchSave([
      makeItem({
        id: "22222222-2222-4222-8222-222222222222",
        messageId: "<brew-1@example.com>",
        senderName: "Morning Brew",
        senderEmail: "brew@morningbrew.com",
        subject: "Brew issue",
      }),
    ]);
    FeedIdentityEnsureTokens(["thedaily", "morningbrew"]);
  }

  it("returns 404 for a hidden feed and its archive, then restores it", async () => {
    const urlId = FeedIdentityGetFeedUrlId("thedaily");
    FeedSettingsSave({ version: 1, feeds: { thedaily: { hidden: true } } });

    const feed = await fastify.inject({ method: "GET", url: `/rss/${urlId}` });
    expect(feed.statusCode).toBe(404);
    const archive = await fastify.inject({
      method: "GET",
      url: `/rss/${urlId}/archive`,
    });
    expect(archive.statusCode).toBe(404);

    FeedSettingsSave({ version: 1, feeds: {} });
    const restored = await fastify.inject({
      method: "GET",
      url: `/rss/${urlId}`,
    });
    expect(restored.statusCode).toBe(200);
  });

  it("redirects a merged source to the target feed and archive", async () => {
    seedBrew();
    FeedSettingsSave({
      version: 1,
      feeds: { morningbrew: { mergeInto: "thedaily" } },
    });
    const sourceUrlId = FeedIdentityGetFeedUrlId("morningbrew");
    const targetUrlId = FeedIdentityGetFeedUrlId("thedaily");

    const feed = await fastify.inject({
      method: "GET",
      url: `/rss/${sourceUrlId}`,
    });
    expect(feed.statusCode).toBe(302);
    expect(feed.headers.location).toBe(
      `http://localhost:80/rss/${targetUrlId}`,
    );

    const followed = await fastify.inject({
      method: "GET",
      url: new URL(String(feed.headers.location)).pathname,
    });
    expect(followed.statusCode).toBe(200);
    expect(followed.body).toContain("Daily issue");
    expect(followed.body).toContain("Brew issue");

    const archive = await fastify.inject({
      method: "GET",
      url: `/rss/${sourceUrlId}/archive`,
    });
    expect(archive.statusCode).toBe(302);
    expect(archive.headers.location).toBe(
      `http://localhost:80/rss/${targetUrlId}/archive`,
    );
  });

  it("builds redirects from PUBLIC_URL so a sub-path proxy works", async () => {
    seedBrew();
    FeedSettingsSave({
      version: 1,
      feeds: { morningbrew: { mergeInto: "thedaily" } },
    });
    config.PUBLIC_URL = "https://example.com/newsletters/";
    const sourceUrlId = FeedIdentityGetFeedUrlId("morningbrew");
    const targetUrlId = FeedIdentityGetFeedUrlId("thedaily");

    const feed = await fastify.inject({
      method: "GET",
      url: `/rss/${sourceUrlId}`,
    });
    expect(feed.statusCode).toBe(302);
    expect(feed.headers.location).toBe(
      `https://example.com/newsletters/rss/${targetUrlId}`,
    );

    const archive = await fastify.inject({
      method: "GET",
      url: `/rss/${sourceUrlId}/archive`,
    });
    expect(archive.statusCode).toBe(302);
    expect(archive.headers.location).toBe(
      `https://example.com/newsletters/rss/${targetUrlId}/archive`,
    );
  });

  it("returns 404 for a source whose final merge target is hidden", async () => {
    seedBrew();
    FeedSettingsSave({
      version: 1,
      feeds: {
        morningbrew: { mergeInto: "thedaily" },
        thedaily: { hidden: true },
      },
    });
    const response = await fastify.inject({
      method: "GET",
      url: `/rss/${FeedIdentityGetFeedUrlId("morningbrew")}`,
    });
    expect(response.statusCode).toBe(404);
  });

  it("serves per-feed privacy and item settings", async () => {
    const pixel = makeItem({
      id: "33333333-3333-4333-8333-333333333333",
      messageId: "<pixel@example.com>",
      subject: "Pixel issue",
      body: '<p>Pixel</p><img src="https://tracker.example/p.gif" width="1">',
    });
    EmailItemsBatchSave([pixel]);
    config.EMAIL_STRIP_TRACKING_PIXELS = false;
    FeedSettingsSave({
      version: 1,
      feeds: { thedaily: { stripTrackingPixels: true, maxItems: 0 } },
    });

    const response = await fastify.inject({
      method: "GET",
      url: `/rss/${FeedIdentityGetFeedUrlId("thedaily")}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("tracker.example");
  });
});

describe("index filter, activity sort and preview", () => {
  function seedMore(): void {
    EmailItemsBatchSave([
      makeItem({
        id: "22222222-2222-4222-8222-222222222222",
        messageId: "<daily-2@example.com>",
        subject: "Second daily issue",
        body: "<p>Second body</p>",
        dateReceived: "2026-10-16T08:00:00.000Z",
        dateCreated: "2026-10-16T08:00:00.000Z",
      }),
      makeItem({
        id: "33333333-3333-4333-8333-333333333333",
        messageId: "<daily-3@example.com>",
        subject: "Third daily issue",
        body: "<p>Third body</p>",
        dateReceived: "2026-10-17T08:00:00.000Z",
        dateCreated: "2026-10-17T08:00:00.000Z",
      }),
      makeItem({
        id: "44444444-4444-4444-8444-444444444444",
        messageId: "<brew-1@example.com>",
        senderName: "Morning Brew",
        senderEmail: "brew@morningbrew.com",
        subject: "Brew issue",
        body: "<p>Brew body</p>",
        dateReceived: "2026-10-18T08:00:00.000Z",
        dateCreated: "2026-10-18T08:00:00.000Z",
      }),
    ]);
  }

  it("filters the HTML index server-side with q", async () => {
    seedMore();
    const response = await fastify.inject({
      method: "GET",
      url: "/rss/?q=brew",
      headers: { accept: "text/html" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Showing 1 of 2 feed(s) matching");
    expect(response.body).toContain("Morning Brew");
    expect(response.body).not.toContain("The Daily");
    expect(response.body).toContain('<a class="clear-filter" href="/rss/">');
  });

  it("sorts the index by recent activity", async () => {
    seedMore();
    const response = await fastify.inject({
      method: "GET",
      url: "/rss/",
      headers: { accept: "text/html" },
    });
    expect(response.body.indexOf("Morning Brew")).toBeLessThan(
      response.body.indexOf("The Daily"),
    );
  });

  it("shows a two-item preview while the archive keeps every retained email", async () => {
    seedMore();
    const urlId = FeedIdentityGetFeedUrlId("thedaily");
    const index = await fastify.inject({
      method: "GET",
      url: "/rss/",
      headers: { accept: "text/html" },
    });
    expect(index.body).toContain("Latest issues");
    expect(index.body).toContain("Third daily issue");
    expect(index.body).toContain("Second daily issue");
    expect(index.body).not.toContain(">Daily issue<");

    const archive = await fastify.inject({
      method: "GET",
      url: `/rss/${urlId}/archive`,
    });
    expect(archive.body).toContain("Third daily issue");
    expect(archive.body).toContain("Second daily issue");
    expect(archive.body).toContain(">Daily issue<");
    expect(archive.body).toContain("3 retained email(s)");
  });

  it("keeps the JSON list unfiltered and in title order", async () => {
    seedMore();
    const response = await fastify.inject({
      method: "GET",
      url: "/rss/?q=brew",
    });
    const feeds = response.json() as { feedId: string }[];
    expect(feeds.map((feed) => feed.feedId)).toEqual([
      "morningbrew",
      "thedaily",
    ]);
  });

  it("shows a stale banner, escapes the last error and links to /status", async () => {
    try {
      ServerStatusRecordFetchSuccess(Date.now() - 3 * 60 * 60 * 1000);
      ServerStatusRecordFetchError(
        new Error('<script>alert(1)</script> connection refused'),
      );
      const response = await fastify.inject({
        method: "GET",
        url: "/rss/",
        headers: { accept: "text/html" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('class="banner" role="status"');
      expect(response.body).toContain("Ingestion looks stale");
      expect(response.body).toContain('<a href="/status">Ingestion status</a>');
      expect(response.body).toContain(
        "&lt;script&gt;alert(1)&lt;/script&gt; connection refused",
      );
      expect(response.body).not.toContain("<script>alert(1)</script>");
    } finally {
      ServerStatusRecordFetchSuccess();
    }
  });

  it("shows no banner while ingestion is healthy", async () => {
    ServerStatusRecordFetchSuccess();
    const response = await fastify.inject({
      method: "GET",
      url: "/rss/",
      headers: { accept: "text/html" },
    });
    expect(response.body).not.toContain('class="banner"');
  });
});
