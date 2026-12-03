# Feed catalogue (`GET /api/feeds`)

`GET /api/feeds` is the stable, machine-readable contract for the newsletter
feeds this service offers. A reader (FeedWatcher or any other) can discover
every feed and subscribe to it without parsing the HTML index or importing
OPML.

## Authentication

`/api/feeds` is registered in the same access-control scope as `/rss/*`,
`/`, `/view/*`, `/status`, `/manage` and `/api/feeds/settings`. When
`AUTH_PASSWORD` is non-empty, every request needs HTTP Basic credentials
(`AUTH_USERNAME`, default `feedwatcher`) and returns `401` otherwise.
`/api/status` stays unauthenticated for readiness probes.

## Example payload

```json
{
  "version": 1,
  "health": {
    "status": "ok",
    "staleAfterSeconds": 7200,
    "quietAfterDays": 7,
    "lastSuccessfulFetchAt": "2026-10-23T05:00:12.345Z",
    "idle": { "enabled": true, "connected": true },
    "lastError": null,
    "storageFresh": false
  },
  "feeds": [
    {
      "feedId": "morningbrew",
      "title": "Morning Brew",
      "senderName": "Morning Brew",
      "senderEmail": "brew@morningbrew.com",
      "itemCount": 12,
      "servedItemCount": 12,
      "latestDate": "2026-10-16T08:00:00.000Z",
      "lastEmailAt": "2026-10-16T08:00:00.000Z",
      "quiet": true,
      "feedUrl": "https://feedwatcher-newsletter.example.com/rss/morningbrew.9f86d081884c7d65",
      "archiveUrl": "https://feedwatcher-newsletter.example.com/rss/morningbrew.9f86d081884c7d65/archive"
    },
    {
      "feedId": "thedaily",
      "title": "The Daily",
      "senderName": "The Daily",
      "senderEmail": "news@example.com",
      "itemCount": 3,
      "servedItemCount": 3,
      "latestDate": "2026-10-16T08:00:00.000Z",
      "lastEmailAt": "2026-10-16T08:00:00.000Z",
      "quiet": false,
      "feedUrl": "https://feedwatcher-newsletter.example.com/rss/thedaily.2b7d1e35f0c94a18",
      "archiveUrl": "https://feedwatcher-newsletter.example.com/rss/thedaily.2b7d1e35f0c94a18/archive"
    }
  ]
}
```

## Fields

| Field         | Type   | Description |
| ------------- | ------ | ----------- |
| `version`     | number | Catalogue contract version, currently `1`. |
| `health`      | object | Ingestion health shared with `/status`; see below. |
| `feeds`       | array  | Every offered feed, deterministically ordered. |
| `feedId`      | string | Stable key derived from the sender (or `FEED_OVERRIDES`). Unchanged when a private token rotates. |
| `title`       | string | Feed title: the `feed-settings.json` per-feed title when configured, otherwise the `FEED_OVERRIDES` title, otherwise the sender name. |
| `senderName`  | string | Sender display name of the feed's latest email (for a merged feed, across its sources). |
| `senderEmail` | string | Sender address of the feed's latest email. |
| `itemCount`   | number | Number of retained emails in the feed; a merged source's items are counted in its target. |
| `servedItemCount` | number | Number of emails the RSS feed actually serves: `min(itemCount, maxItems)`, where the per-feed `maxItems` overrides `FEED_MAX_ITEMS`; `itemCount` when the cap is `0`. |
| `latestDate`  | string | Effective received date of the latest retained email, ISO‑8601: the sender `Date` header clamped to the local ingestion time, so it is never in the future. |
| `lastEmailAt` | string \| null | The feed's last email date (`latestDate`, or `null` when the feed has no retained email). Equal to `latestDate`; exposed as the activity field the index displays. |
| `quiet`       | boolean | `true` when `lastEmailAt` is `quietAfterDays` (7) days old or older. A quiet feed is still served and listed; the index only badges it. |
| `feedUrl`     | string | Currently advertised feed URL (`/rss/<feedId>` or `/rss/<feedId>.<token>`). |
| `archiveUrl`  | string | HTML archive of **all retained** emails of the feed: `feedUrl` + `/archive`. Exactly as protected as `feedUrl` (same capability token / Basic auth). |

### `health`

| Field | Type | Description |
| ----- | ---- | ----------- |
| `status` | string | `starting` (no fetch completed and no error yet), `ok`, `degraded` (the most recent fetch failed, whether or not IMAP IDLE is connected, or IMAP IDLE is enabled but disconnected) or `stale` (last successful fetch older than `staleAfterSeconds`). |
| `staleAfterSeconds` | number | Staleness threshold: twice the cron interval estimated from `EMAIL_FETCH_CRON`, with a 2-hour fallback for expressions that cannot be estimated. |
| `quietAfterDays` | number | Quiet threshold in days (`7`), the value used for each feed's `quiet`. |
| `lastSuccessfulFetchAt` | string \| null | ISO-8601 timestamp of the last successful fetch, or `null` before the first one (in-memory, reset on restart). |
| `idle` | object | `{ enabled, connected }` for the IMAP IDLE connection, same values as `/api/status`. |
| `lastError` | string \| null | Last fetch error reduced to one line and at most 500 characters, or `null`. |
| `storageFresh` | boolean | `true` when `DATA_DIR` held no email journal, legacy store or resume marker at startup — usually a missing persistent volume (see [Persistence](../../../README.md#persistence)). |

`health` carries no elapsed time or live age, so an unchanged ingestion produces
a byte-identical `health` block and a stable `ETag`; the derived status is
recomputed on each request from these values.

Ignored senders (`SENDER_IGNORE_LIST`) and emails without a usable sender are
never listed. Feeds hidden or merged away by `DATA_DIR/feed-settings.json`
(see [feed-settings.md](feed-settings.md)) are not listed either: a hidden feed
is absent from every representation and returns `404`, while a merged source's
items appear under its final target. The contract version stays `1` because
the filtering is a curation state, not a schema change.

## Versioning rule

`version` is the contract version. Additive changes (a new field) keep the
version; removing or renaming a field, or changing its type, bumps it. A
consumer should check `version` and ignore fields it does not know.

`servedItemCount` and `archiveUrl` are additive fields: they were introduced
without changing the version from `1`. The top-level `health` object and the
per-feed `lastEmailAt` and `quiet` fields are additive in the same way: a
version-1 consumer that ignores unknown fields keeps working unchanged.

## Ordering

Feeds are ordered by `(title, feedId)` using a locale-aware comparison of the
title and a `feedId` tie-break. The order is deterministic: identical content
produces a byte-identical body.

## Conditional requests and caching

The response carries a strong `ETag` (a hash of the body), `Last-Modified` and
`Cache-Control: private, no-cache`, and answers `If-None-Match` /
`If-Modified-Since` with `304 Not Modified`. Validators change on append,
purge, feed-identity (configuration) changes and fetch success or failure, so
pollers revalidate instead of re-downloading unchanged catalogues. The health
block contains no elapsed time or current age, so an unchanged ingestion keeps
a stable `ETag`. Responses are compressed with gzip/brotli when the client
advertises support and the body exceeds 1 KiB.

## Relation to the other representations

- `GET /rss/` with `Accept: text/html` is the human index page; it advertises
  one `<link rel="alternate" type="application/rss+xml">` per feed for reader
  autodiscovery and is served with `Referrer-Policy: no-referrer`, so tokens
  cannot leak through referrers. It sorts feeds by recent activity, shows each
  feed's last email date and quiet badge, previews the newest two issues,
  accepts a server-side `?q=` filter and works without JavaScript.
- `GET /status` is the human ingestion health page. It shows the same derived
  status and the same values embedded in `health` (last successful fetch, last
  error, IDLE, storage, cron threshold) plus a warning when `DATA_DIR` was
  empty at startup; it is protected by Basic auth like the catalogue.
- `GET /rss/` without `Accept: text/html` is the legacy JSON array. It keeps
  its `id`, `senderName`, `senderEmail` and `feedUrl` keys and additionally
  exposes `feedId`, `title`, `itemCount` and `latestDate`. New consumers
  should prefer `/api/feeds`, which is the versioned contract.
- `GET /rss/opml` exports the same feeds as OPML 2.0, grouped under a
  `Newsletters` folder outline, ordered by `(title, feedId)`.
- `GET /rss/:id` is the bounded feed window: it serves at most the newest
  `FEED_MAX_ITEMS` emails of the feed.
- `GET /rss/:id/archive` is the per-feed HTML archive: a paginated listing
  (newest first, `FEED_ARCHIVE_PAGE_SIZE` per page, `?page=`) of the feed's
  retained emails (subject, date, sender, summary), linked from the HTML index
  and from `/view/:emailId`. Each request returns one bounded page.
- `GET /view/:emailId` permalinks every retained email.
- `GET /manage` is the server-rendered curation page behind the same auth
  scope; its saves and `PUT /api/feeds/settings` immediately change the
  catalogue (hidden/merge filtering, titles, per-feed limits).

`feedId`, `title` and `itemCount` are the same values in every representation.

## Feed window and archive

`FEED_MAX_ITEMS` (default `200`, `0` = unlimited) caps how many emails an RSS
feed serves: the newest ones, in their existing order. The cap only truncates
what `/rss/:id` returns — nothing is deleted or reordered. `itemCount` and
`archiveUrl` still cover every retained email (the archive is served
`FEED_ARCHIVE_PAGE_SIZE` per page), and retention
(`EMAIL_RETENTION_DAYS`) remains the only mechanism that removes emails.

## Identity, overrides and private URLs

- `FEED_OVERRIDES` maps a sender email or name to a stable `feedId` and/or
  `title`. Use it when a newsletter renames itself or when several senders
  should merge into one feed. A `feedId` must match
  `^[a-z0-9][a-z0-9-]{0,63}$` (lowercase ASCII letters, digits and hyphens); an
  invalid value (dot, slash, uppercase, empty, ...) is ignored with a warning
  and the derived id is used.
- `feed-settings.json` (managed by `/manage` or `PUT /api/feeds/settings`) has
  higher precedence than `FEED_OVERRIDES`: an exact sender rule can override a
  feed id and title, and a per-feed title/`maxItems` overrides the environment
  for that feed. See [feed-settings.md](feed-settings.md).
- Without an override, `feedId` is derived from the sender name by lowercasing
  it and removing non-alphanumeric characters (`"The Daily Newsletter"` →
  `thedailynewsletter`). A name with no ASCII alphanumeric character (Cyrillic,
  CJK, Arabic, emoji-only, ...) falls back to `sender-<8 hex chars>` (the first
  8 characters of the SHA-1 of the trimmed, lowercased name), so no sender gets
  an empty id. Distinct names that normalize to the same id share one feed; use
  `FEED_OVERRIDES` to separate them. Existing non-empty ids are never rewritten,
  so subscriptions stay stable.
- `FEED_PRIVATE_URLS` (default `true`) makes `feedUrl` a capability URL of the
  form `/rss/<feedId>.<token>`. Treat those URLs as secrets: anyone holding
  one can read the feed.
- `FEED_PRIVATE_URLS_STRICT` (default `false`) rejects bare `<feedId>` URLs
  with `404`; only tokenized URLs are served.
- Tokens may rotate (they are persisted in `DATA_DIR/feed-tokens.json`), but
  `feedId` does not. Consumers should key stored subscriptions on `feedId` and
  refresh `feedUrl` from this catalogue instead of persisting the URL as the
  identity.
- When `PUBLIC_URL` is set, it is authoritative for `feedUrl`. Otherwise the
  URL is derived from the request (`Host`, protocol), so configure a
  `PUBLIC_URL` in production and use `TRUST_PROXY` only behind a trusted
  reverse proxy.

## Example

```bash
curl -u feedwatcher:secret -H 'Accept: application/json' \
  https://feedwatcher-newsletter.example.com/api/feeds
```
