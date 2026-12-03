# Feed-serving benchmark

Repeatable before/after measurement for the "make feed serving cheap" change
(code review finding M1 plus HTTP caching/compression). The benchmark drives
the real Fastify app with `app.inject` (handler latency, no network) against a
synthetic journal, so the same script runs on revisions without the in-memory
index and the numbers stay comparable.

## Method

```bash
cd feedwatcher-newsletter-server
npx tsx docs/bench/feed-serving-benchmark.ts --out after.json
```

Options (defaults in brackets): `--records [1000]`, `--feeds [50]`,
`--body-bytes [100000]`, `--iterations [30]`, `--warmup [3]`,
`--out <file>`, `--keep` (keep the temporary fixture).

The fixture is written directly as `emails.jsonl` (so the script works on both
revisions): one record per email, 50 senders × 20 emails, one ~100 KB HTML body
per sender, dates within the retention window. `EmailsDataInit` is called once
(after the change this builds the index), `FeedIdentityInit` runs with
`privateUrls: false`, and the app is built against the fixture directory.

The fixture has 20 emails per feed, below the default `FEED_MAX_ITEMS` cap of
200, so the recorded feed numbers stay comparable after the bounded-feed-window
change; the cap scales `/rss/<id>` cost with the served window rather than the
retained journal.

Endpoints measured: `/rss/` JSON, `/rss/` HTML, `/rss/opml`, the largest feed
(`/rss/sender0`), the first and second pages of its HTML archive
(`/rss/sender0/archive` and `?page=2`), one `/view/<itemId>` page, and one
conditional `If-None-Match` request for `/rss/sender0` (the ETag of a priming
request is reused). Each endpoint gets one cold request, `--warmup` warmups and
`--iterations` measured requests; the report lists cold, p50, p95, mean and max
in milliseconds plus the response body size in bytes. `process.memoryUsage()` is
sampled after init and on every request; the peak RSS/heap is reported.

## Environment

- Node.js `v26.12.0`, Linux x64, CPU `Intel(R) N100`
- Journal: 1,000 records, 95.63 MB; 50 feeds; iteration count 30, warmup 3

## Revisions

- **Before**: `dd42808` (main, without this change) — run 2026-10-23.
- **After**: `89316bf` (this change) — same machine, same fixture settings.

## Results

Latency in ms.

### Before (`dd42808`)

| Endpoint | Cold | p50 | p95 | Mean | Max |
| --- | --- | --- | --- | --- | --- |
| GET /rss/ (JSON) | 203.81 | 151.76 | 179.41 | 156.15 | 199.09 |
| GET /rss/ (HTML) | 169.47 | 186.84 | 261.73 | 197.88 | 272.01 |
| GET /rss/opml | 204.11 | 167.61 | 283.81 | 182.67 | 313.98 |
| GET /rss/sender0 | 244.92 | 271.49 | 644.71 | 319.04 | 733.87 |
| GET /view/&lt;item&gt; | 174.29 | 174.07 | 230.93 | 181.77 | 248.94 |
| GET /rss/sender0 (If-None-Match) | 277.26 | 340.79 | 374.55 | 338.41 | 404.06 |

Status: all 200 (the revision has no ETag, so the conditional request is a
normal 200 and never short-circuits).

### After (`89316bf`)

| Endpoint | Cold | p50 | p95 | Mean | Max | p95 change |
| --- | --- | --- | --- | --- | --- | --- |
| GET /rss/ (JSON) | 2.75 | 1.18 | 2.12 | 1.55 | 11.10 | −98.8% |
| GET /rss/ (HTML) | 1.57 | 1.16 | 1.65 | 1.27 | 4.23 | −99.4% |
| GET /rss/opml | 1.99 | 0.83 | 1.15 | 0.84 | 1.23 | −99.6% |
| GET /rss/sender0 | 20.89 | 26.32 | 66.59 | 30.34 | 80.21 | −89.7% |
| GET /view/&lt;item&gt; | 1.60 | 0.99 | 1.72 | 0.97 | 1.87 | −99.3% |
| GET /rss/sender0 (If-None-Match) | 17.59 | 12.75 | 21.40 | 14.15 | 22.58 | 304 |

For reference, the review baseline was 93 ms average / 333 ms p95 for
`RssFeedGeneratorBuildFeedById` over 6,097 traced builds in 7 days, and
124–186 ms per 108 MB journal scan. `/rss/sender0` still has to serialize
20 × 100 KB bodies (~2 MB of XML) plus hash it for the ETag, so its cost now
tracks the requested feed size (p95 66.59 ms in this deliberately large-body
fixture) instead of the 95.63 MB journal. The other endpoints dropped to
~1–2 ms because the index and the sanitized-body cache remove all journal I/O
and sanitization from the request path. A conditional request returns 304 but
still builds the document to compute its ETag; the win there is bandwidth.

## Memory

| | RSS after init | Peak RSS | Peak heap |
| --- | --- | --- | --- |
| Before (`dd42808`) | 147.52 MB | 480.15 MB | 100.82 MB |
| After (`89316bf`) | 341.02 MB | 538.98 MB | 226.12 MB |

The before revision re-parses the whole 95.63 MB journal on every request,
which is why its peak RSS is also high. The after revision keeps one parsed
copy (~96 MB of body strings) plus the 32 MiB sanitized cache (accounted at
raw UTF-16 size, so up to ~64 MB of heap) — 539 MB peak with a 1 GiB container
limit leaves roughly 480 MB of headroom. Retention bounds the journal, so the
index does not grow without limit.

# Sanitizer policy size impact

Repeatable measurement of the payload impact of the newsletter layout-fidelity
policy (safe table attributes and inline styles preserved). The same reduced
corpus is sanitized with the pre-change options (baseline at `23001dd`,
measurement only) and with the current `HtmlSanitizerSanitize`.

## Method

```bash
cd feedwatcher-newsletter-server
npx tsx docs/bench/sanitizer-size-impact.ts
```

The script loads the four reduced fixtures in `src/emails/fixtures/` (TLDR,
Morning Brew, SCMP, Kessel-family), sanitizes each with both option sets and
prints raw, legacy and current byte counts plus the relative change. No
network, no journal and no app instance are needed.

## Result (2026-11-18)

| Fixture | Raw | Legacy | Current | Current vs legacy | Current vs raw |
| --- | --- | --- | --- | --- | --- |
| tldr | 6,200 | 3,027 | 5,480 | +81.0% | −11.6% |
| morning-brew | 4,033 | 1,710 | 3,611 | +111.2% | −10.5% |
| scmp | 4,695 | 2,107 | 4,199 | +99.3% | −10.6% |
| kessel | 4,485 | 1,439 | 3,035 | +110.9% | −32.3% |
| **total** | **19,413** | **8,283** | **16,325** | **+97.1%** | **−15.9%** |

The fixtures are dense, style-heavy reconstructions, so the increase over the
previous sanitized payload is larger than the 10–30% expected for typical
newsletters. The sanitized body still ends up 16% smaller than the raw sender
HTML. The trade-off is intentional: layout fidelity on every served item.

# Code review D — bound feed-serving work and archive size

Before/after for the change that bounds `/rss/:id` work by the served window
(bounded accessors + serialized-document cache) and paginates the HTML archive.
The same script and fixture generator run against both revisions (the updated
script is copied into the "before" worktree), so only the server code differs.
`app.inject` timings include handler work but no network.

## Environment

- Node.js `v26.13.1`, Linux x64, CPU `Intel(R) N100`
- Iterations 30, warmup 3 on every endpoint

## Revisions

- **Before**: `ef5c10e` (main, without this change).
- **After**: `e1e8b48` (this change).

## Scenario A — default catalogue

1,000 records, 50 feeds, ~100 KB bodies; journal 95.63 MB. Each feed holds 20
items, below the `FEED_MAX_ITEMS` cap, so the archive is a single page and the
bounded window does not shrink the item count. The win here is the serialized
document cache: repeated identical `/rss/:id` requests no longer rebuild or
re-sanitize, and the conditional request is answered from the cached document.

Latency in ms; bytes are the response body size.

| Endpoint | Cold | p50 | p95 | Mean | Max | Bytes |
| --- | --- | --- | --- | --- | --- | --- |
| GET /rss/sender0 — before | 13.69 | 16.85 | 23.60 | 16.73 | 24.11 | 2,027,923 |
| GET /rss/sender0 — after | 6.42 | 12.08 | 19.57 | 12.03 | 27.03 | 2,027,923 |
| GET /rss/sender0/archive — before | 1.49 | 0.58 | 0.94 | 0.67 | 1.45 | 23,213 |
| GET /rss/sender0/archive — after | 2.75 | 0.73 | 0.96 | 0.76 | 1.05 | 23,430 |
| GET /rss/sender0/archive?page=2 — before | 1.13 | 0.55 | 1.14 | 0.97 | 10.09 | 23,213 |
| GET /rss/sender0/archive?page=2 — after | 1.10 | 0.80 | 0.94 | 0.81 | 1.65 | 23,430 |
| GET /rss/sender0 (If-None-Match) — before | 7.63 | 7.07 | 11.11 | 7.83 | 11.59 | 0 (304) |
| GET /rss/sender0 (If-None-Match) — after | 0.88 | 0.30 | 0.39 | 0.31 | 0.43 | 0 (304) |

The archive body is essentially unchanged (~1% larger, 23,213 → 23,430 bytes):
with 20 items on a single page the pagination nav is not rendered, so only the
page structure differs. The conditional GET drops from p95 11.11 ms to 0.39 ms
because it now serves the cached document and its ETag instead of rebuilding.

## Scenario B — one very large feed

2,000 records in a single feed, ~10 KB bodies; journal 19.61 MB. This is the
unbounded case the finding targets: before, `/archive` serialized all 2,000
retained items into one 1.5 MB response, and `?page=2` ignored the query and
returned the same full document.

Latency in ms; bytes are the response body size.

| Endpoint | Cold | p50 | p95 | Mean | Max | Bytes |
| --- | --- | --- | --- | --- | --- | --- |
| GET /rss/sender0 — before | 20.56 | 17.46 | 31.73 | 18.84 | 31.95 | 2,272,149 |
| GET /rss/sender0 — after | 10.50 | 8.19 | 16.55 | 9.10 | 17.84 | 2,272,149 |
| GET /rss/sender0/archive — before | 603.98 | 658.76 | 731.73 | 672.99 | 759.99 | 1,544,749 |
| GET /rss/sender0/archive — after | 2.27 | 0.70 | 0.87 | 0.73 | 0.93 | 46,615 |
| GET /rss/sender0/archive?page=2 — before | 691.59 | 657.77 | 725.15 | 668.30 | 729.04 | 1,544,749 |
| GET /rss/sender0/archive?page=2 — after | 1.17 | 0.69 | 1.03 | 0.79 | 2.34 | 46,702 |
| GET /rss/sender0 (If-None-Match) — before | 76.29 | 10.05 | 12.72 | 9.84 | 12.77 | 0 (304) |
| GET /rss/sender0 (If-None-Match) — after | 0.57 | 0.22 | 0.30 | 0.23 | 0.33 | 0 (304) |

The archive page drops from p95 731.73 ms / 1.54 MB to 0.87 ms / 46.6 KB
(`FEED_ARCHIVE_PAGE_SIZE` default 50, so 2,000 items → 40 pages); page 2 now
serves only its own 50 items instead of the whole 2,000-item document.
`/rss/sender0` p95 halves (31.73 → 16.55 ms): the bounded accessor copies only
the served 200-item window instead of the full 2,000-item array, and repeated
requests hit the serialized-document cache.

## Memory

| Scenario | Revision | RSS after init | Peak RSS | Peak heap |
| --- | --- | --- | --- | --- |
| A (default) | before `ef5c10e` | 371.88 MB | 568.51 MB | 224.93 MB |
| A (default) | after `e1e8b48` | 350.71 MB | 562.15 MB | 223.80 MB |
| B (large feed) | before `ef5c10e` | 177.82 MB | 753.79 MB | 353.21 MB |
| B (large feed) | after `e1e8b48` | 177.64 MB | 419.37 MB | 115.23 MB |

In scenario B the before revision's peak (754 MB) came from serializing the
entire 2,000-item archive per request; the after revision peaks at 419 MB
because only one 46 KB page is built and the document cache holds the ~2.3 MB
`/rss/sender0` document. The cache is bounded (32 MiB / 128 entries), so it
cannot grow without limit; retention still bounds the underlying journal.
