import { SaxesParser } from "saxes";
import * as fs from "fs";
import * as os from "os";
import path from "path";
import { Config } from "../Config";
import { OTelSetTracer, OTelTracer } from "../OTelContext";
import { StandardTracer } from "@devopsplaybook.io/otel-utils";
import { EmailsDataInit, EmailItemsBatchSave } from "./EmailsData";
import { EmailItem } from "./EmailFetcher";
import { FeedIdentityInit } from "../feeds/FeedIdentity";
import { RssFeedGeneratorBuildFeedById } from "./RssFeedGenerator";
import { SanitizedBodyCacheStats } from "./SanitizedBodyCache";

function makeItem(overrides: Partial<EmailItem> = {}): EmailItem {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    messageId: "<msg-1@example.com>",
    senderName: "The Daily",
    senderEmail: "news@example.com",
    subject: "Issue #42",
    body: "<p>Hello <b>world</b><script>alert('xss')</script></p><img src=\"https://tracker.example/p\" width=\"1\" height=\"1\">",
    dateReceived: "2026-10-15T08:00:00.000Z",
    dateCreated: "2026-10-15T08:00:00.000Z",
    ...overrides,
  };
}

let dataDir: string;

beforeAll(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rssgen-"));
  EmailsDataInit(7, dataDir);
  FeedIdentityInit({
    ignoreList: "",
    overrides: {},
    privateUrls: false,
    dataDir,
  });
  OTelSetTracer(new StandardTracer(new Config()));
});

describe("RssFeedGeneratorBuildFeedById", () => {
  it("emits sanitized content:encoded and a plain-text description", () => {
    EmailItemsBatchSave([makeItem()]);
    const span = OTelTracer().startSpan("test");
    const xml = RssFeedGeneratorBuildFeedById(
      span,
      "thedaily",
      "https://svc.example.com",
    ) as string;
    expect(xml).toContain("<content:encoded>");
    expect(xml).toContain("<p>Hello <b>world</b></p>");
    expect(xml).not.toContain("<script>");
    expect(xml).not.toContain("tracker.example");
    expect(xml).toContain("<description><![CDATA[Hello world]]></description>");
  });

  it("links items to the view permalink instead of the feed URL", () => {
    EmailItemsBatchSave([makeItem()]);
    const span = OTelTracer().startSpan("test");
    const xml = RssFeedGeneratorBuildFeedById(
      span,
      "thedaily",
      "https://svc.example.com",
    ) as string;
    expect(xml).toContain(
      "<link>https://svc.example.com/view/11111111-1111-4111-8111-111111111111</link>",
    );
  });

  it("declares the newsletter namespace and a ttl", () => {
    EmailItemsBatchSave([makeItem()]);
    const span = OTelTracer().startSpan("test");
    const xml = RssFeedGeneratorBuildFeedById(
      span,
      "thedaily",
      "https://svc.example.com",
    ) as string;
    expect(xml).toContain('xmlns:newsletter="https://github.com/DidierHoarau/feedwatcher-newsletter/ns/1.0"');
    expect(xml).toContain("<ttl>60</ttl>");
    expect(xml).toContain("<newsletter:messageId>");
  });

  it("strips one-dimension tracking pixels by default", () => {
    EmailItemsBatchSave([
      makeItem({
        id: "22222222-2222-4222-8222-222222222222",
        messageId: "<one-dimension@example.com>",
        body: '<p>Hi</p><img src="https://tracker.example/one" width="1">',
      }),
    ]);
    const span = OTelTracer().startSpan("test");
    const xml = RssFeedGeneratorBuildFeedById(
      span,
      "thedaily",
      "https://svc.example.com",
    ) as string;
    expect(xml).not.toContain("tracker.example/one");
  });

  it("keeps tracking pixels when stripping is disabled", () => {
    EmailItemsBatchSave([
      makeItem({
        id: "33333333-3333-4333-8333-333333333333",
        messageId: "<keep-pixel@example.com>",
        body: '<p>Hi</p><img src="https://tracker.example/keep" width="1">',
      }),
    ]);
    const span = OTelTracer().startSpan("test");
    const xml = RssFeedGeneratorBuildFeedById(
      span,
      "thedaily",
      "https://svc.example.com",
      false,
    ) as string;
    expect(xml).toContain("tracker.example/keep");
  });

  it("blocks remote images in content:encoded when enabled", () => {
    EmailItemsBatchSave([
      makeItem({
        id: "66666666-6666-4666-8666-666666666666",
        messageId: "<remote-image@example.com>",
        body: '<p>Hi</p><img src="https://cdn.example/hero.jpg" alt="Hero">',
      }),
    ]);
    const allowed = RssFeedGeneratorBuildFeedById(
      OTelTracer().startSpan("test"),
      "thedaily",
      "https://svc.example.com",
    ) as string;
    expect(allowed).toContain("cdn.example/hero.jpg");

    const blocked = RssFeedGeneratorBuildFeedById(
      OTelTracer().startSpan("test"),
      "thedaily",
      "https://svc.example.com",
      true,
      true,
    ) as string;
    expect(blocked).not.toContain("cdn.example");
    expect(blocked).toContain('alt="Hero"');
  });

  it("builds byte-identical documents for unchanged data", () => {
    EmailItemsBatchSave([
      makeItem({
        id: "44444444-4444-4444-8444-444444444444",
        messageId: "<deterministic@example.com>",
      }),
    ]);
    const span = OTelTracer().startSpan("test");
    const first = RssFeedGeneratorBuildFeedById(
      span,
      "thedaily",
      "https://svc.example.com",
    ) as string;
    const cachedEntries = SanitizedBodyCacheStats().entries;
    const second = RssFeedGeneratorBuildFeedById(
      OTelTracer().startSpan("test"),
      "thedaily",
      "https://svc.example.com",
    ) as string;
    expect(second).toBe(first);
    expect(first).toMatch(
      /<lastBuildDate>[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT<\/lastBuildDate>/,
    );
    // The second build reuses the sanitized bodies instead of caching anew.
    expect(SanitizedBodyCacheStats().entries).toBe(cachedEntries);
  });

  it("returns undefined for an unknown feed id and creates no token", () => {
    const tokensDir = fs.mkdtempSync(path.join(os.tmpdir(), "rssgen-tokens-"));
    FeedIdentityInit({
      ignoreList: "",
      overrides: {},
      privateUrls: true,
      dataDir: tokensDir,
    });
    try {
      const span = OTelTracer().startSpan("test");
      const xml = RssFeedGeneratorBuildFeedById(
        span,
        "ghostfeed",
        "https://svc.example.com",
      );
      expect(xml).toBeUndefined();
      expect(fs.existsSync(path.join(tokensDir, "feed-tokens.json"))).toBe(
        false,
      );
    } finally {
      FeedIdentityInit({
        ignoreList: "",
        overrides: {},
        privateUrls: false,
        dataDir,
      });
    }
  });
});

describe("RssFeedGeneratorBuildFeedById — CDATA safety", () => {
  function parseTitles(xml: string): string[] {
    const parser = new SaxesParser();
    const titles: string[] = [];
    let current = "";
    let inTitle = false;
    parser.on("opentag", (node) => {
      if (node.name === "title") {
        inTitle = true;
        current = "";
      }
    });
    parser.on("text", (text) => {
      if (inTitle) current += text;
    });
    parser.on("cdata", (text) => {
      if (inTitle) current += text;
    });
    parser.on("closetag", (node) => {
      if (node.name === "title") {
        titles.push(current);
        inTitle = false;
      }
    });
    parser.write(xml).close();
    return titles;
  }

  it("keeps the feed well-formed when the body and subject contain ]]>", () => {
    const subject = "Tricky ]]> subject";
    EmailItemsBatchSave([
      makeItem({
        id: "77777777-7777-4777-8777-777777777777",
        messageId: "<cdata@example.com>",
        subject,
        body: "<p>before ]]> after</p>",
      }),
    ]);

    const xml = RssFeedGeneratorBuildFeedById(
      OTelTracer().startSpan("test"),
      "thedaily",
      "https://svc.example.com",
    ) as string;

    // A strict parser rejects a stray `]]>` in character data.
    expect(() => new SaxesParser().write(xml).close()).not.toThrow();
    expect(parseTitles(xml)).toContain(subject);
  });
});

describe("RssFeedGeneratorBuildFeedById — sender dates", () => {  it("clamps a future item date in <pubDate>", () => {
    const now = Date.now();
    const future = new Date(now + 10 * 24 * 60 * 60 * 1000).toISOString();
    const created = new Date(now - 60 * 60 * 1000).toISOString();
    EmailItemsBatchSave([
      makeItem({
        id: "55555555-eeee-4eee-8eee-eeeeeeeeeeee",
        messageId: "<future-pubdate@example.com>",
        dateReceived: future,
        dateCreated: created,
      }),
    ]);

    const xml = RssFeedGeneratorBuildFeedById(
      OTelTracer().startSpan("test"),
      "thedaily",
      "https://svc.example.com",
    ) as string;

    const expectedPubDate = new Date(created).toUTCString();
    expect(xml).toContain(`<pubDate>${expectedPubDate}</pubDate>`);
    const pubDates = [...xml.matchAll(/<pubDate>([^<]+)<\/pubDate>/g)].map(
      (match) => Date.parse(match[1]),
    );
    expect(pubDates.length).toBeGreaterThan(0);
    for (const publishedAt of pubDates) {
      expect(publishedAt).toBeLessThanOrEqual(Date.now());
    }
    // Provenance keeps the sender's header value.
    expect(xml).toContain(`<newsletter:dateReceived>${future}</newsletter:dateReceived>`);
  });
});

describe("RssFeedGeneratorBuildFeedById — feed window", () => {
  let isolatedDir: string;
  const ITEM_IDS = [
    "50000001-0000-4000-8000-000000000001",
    "50000002-0000-4000-8000-000000000002",
    "50000003-0000-4000-8000-000000000003",
    "50000004-0000-4000-8000-000000000004",
    "50000005-0000-4000-8000-000000000005",
  ];

  function titles(xml: string): string[] {
    return [...xml.matchAll(/<title>(?:<!\[CDATA\[)?([^<\]]*)/g)]
      .map((match) => match[1].trim())
      .filter((title) => title.startsWith("Cap issue"));
  }

  function guids(xml: string): string[] {
    return [...xml.matchAll(/<guid[^>]*>([^<]+)<\/guid>/g)].map(
      (match) => match[1],
    );
  }

  function lastBuildDate(xml: string): string {
    return (xml.match(/<lastBuildDate>([^<]*)<\/lastBuildDate>/) || [])[1];
  }

  function build(maxItems?: number): string {
    return RssFeedGeneratorBuildFeedById(
      OTelTracer().startSpan("test"),
      "thedaily",
      "https://svc.example.com",
      true,
      false,
      maxItems,
    ) as string;
  }

  beforeEach(() => {
    isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), "rssgen-window-"));
    EmailsDataInit(7, isolatedDir);
    FeedIdentityInit({
      ignoreList: "",
      overrides: {},
      privateUrls: false,
      dataDir: isolatedDir,
    });
    EmailItemsBatchSave(
      ITEM_IDS.map((id, index) =>
        makeItem({
          id,
          messageId: `<cap-${index + 1}@example.com>`,
          subject: `Cap issue ${index + 1}`,
          body: `<p>Cap body ${index + 1}</p>`,
          dateReceived: `2026-10-${10 + index}T08:00:00.000Z`,
          dateCreated: `2026-10-${10 + index}T08:00:00.000Z`,
        }),
      ),
    );
  });

  afterEach(() => {
    EmailsDataInit(7, dataDir);
    FeedIdentityInit({
      ignoreList: "",
      overrides: {},
      privateUrls: false,
      dataDir,
    });
  });

  it("serves the newest items up to the cap, in order and without duplicates", () => {
    const xml = build(2);
    expect(titles(xml)).toEqual(["Cap issue 5", "Cap issue 4"]);
    expect(guids(xml)).toEqual([ITEM_IDS[4], ITEM_IDS[3]]);
    expect(new Set(guids(xml)).size).toBe(guids(xml).length);
  });

  it("serves every item when the cap is above the item count or unlimited", () => {
    expect(titles(build(10))).toEqual([
      "Cap issue 5",
      "Cap issue 4",
      "Cap issue 3",
      "Cap issue 2",
      "Cap issue 1",
    ]);
    expect(titles(build(5))).toHaveLength(5);
    expect(titles(build(0))).toHaveLength(5);
  });

  it("keeps <lastBuildDate> identical for capped and uncapped builds", () => {
    const capped = build(2);
    const uncapped = build(0);
    expect(lastBuildDate(capped)).toBe(lastBuildDate(uncapped));
    expect(capped).not.toBe(uncapped);
  });
});
