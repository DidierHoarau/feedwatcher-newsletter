# FeedWatcher Newsletter

FeedWatcher Newsletter is a server-only service that connects to an IMAP mailbox, retrieves newsletter emails, and exposes each sender's emails as an individual RSS feed. It is designed to bridge email newsletters into any RSS reader, including [FeedWatcher](https://github.com/didierhoarau/feedwatcher).

# Philosophy

This project is a server-only companion to FeedWatcher. It has no client-side framework or build step: the human-facing pages (feed index, archives, email view, `/manage`, `/status`) are small server-rendered HTML documents that work without JavaScript. Emails are stored on disk as an append-only JSON-lines journal (`emails.jsonl`, migrated automatically from the legacy `emails.json` array) and automatically purged after a configurable retention period. The goal is a lightweight, self-contained service that converts an email inbox into subscribable RSS feeds.

One RSS feed is generated per unique sender name. Each feed's items are the email bodies (HTML preferred, plain text fallback) from that sender, ordered by date received.

Email bodies are sanitized when served (scripts, event handlers, dangerous URLs and tracking pixels are stripped while the sender's presentation — table layout, safe inline styles, typography and colors — is kept), each item links to a readable web view of the email, and feeds advertise near-real-time ingestion via IMAP IDLE with the cron schedule as fallback. Each feed serves a bounded recent window (newest `FEED_MAX_ITEMS` emails, default 200) and every feed has a per-feed archive covering the full retention window. Feed URLs can carry a per-feed token, senders can be ignored or renamed via configuration, and all feeds are discoverable through the versioned JSON catalogue (`/api/feeds`), advertised for reader autodiscovery on the index page, and importable anywhere through OPML export. Ingestion health is visible in the human UI: `/status` shows fetch, IDLE and storage state, the index shows each feed's last email and quiet badges, and a stale or degraded ingestion adds a banner with a link to `/status`. Tokenized URLs only obfuscate feed addresses; the service has no authentication by default — see [Security and privacy](#security-and-privacy).

# Deployment

FeedWatcher Newsletter is designed to be deployed as a container.

- This image exposes port `8080`
- `/data` (or `DATA_DIR`) is the service's only durable state and **must be a persistent volume**, not an `emptyDir` and not the container's writable layer
- The container runs as the unprivileged `node` user (uid 1000); `/data` must be writable by that user (the image creates and owns it by default, and a mounted volume needs `fsGroup: 1000` or equivalent ownership)
- The runtime image contains production dependencies only (`npm prune --omit=dev`) and ships the CA certificates required for IMAP TLS verification
- The runtime caps V8's old space at 768 MB (`node --max-old-space-size=768`), leaving headroom under the documented 1 GiB container limit

## Persistence

`/data` holds all state the service needs across restarts:

- `emails.jsonl`: the append-only email journal. It backs retention, message-id deduplication and the in-memory feed index.
- `last-uid.json`: the IMAP resume marker (`{ "uid": ..., "uidvalidity": ... }`). A legacy `last-uid.txt` marker is imported once and left in place.
- `feed-tokens.json`: the persisted `<feedId>.<token>` private feed URL tokens.
- `feed-settings.json`: optional self-service curation (per-feed title, visibility, item limit, privacy flags, merge target, and exact sender rules). Written by the management API/UI, also editable by hand; see [Feed settings file](#feed-settings-file-data_dirfeed-settingsjson).

Without a persistent volume, every container or pod restart starts from an empty directory and:

- re-ingests recent mail (the first sync scans only mail since `EMAIL_RETENTION_DAYS + 1` days, bounded to `EMAIL_FETCH_RUN_BUDGET`, 500 emails per run), which is slow and rebuilds the index from scratch;
- regenerates every feed token, so all advertised `<feedId>.<token>` URLs change and, with `FEED_PRIVATE_URLS_STRICT=true`, every existing reader subscription breaks until it is refreshed from `/api/feeds`.

Use a host bind mount (Docker) or a `PersistentVolumeClaim` (Kubernetes), and never an `emptyDir` or an anonymous volume.

## Docker

```bash
mkdir -p data
docker run --name feedwatcher-newsletter \
  -p 8080:8080 \
  -v "$(pwd)/data:/data" \
  -e IMAP_HOST=imap.example.com \
  -e IMAP_USER=newsletter@example.com \
  -e IMAP_PASSWORD=yourpassword \
  -e IMAP_MAILBOX=INBOX \
  -d feedwatcher-newsletter
```

The `-v "$(pwd)/data:/data"` mount is required, not optional: it keeps the journal, resume marker and feed tokens outside the container. Recreating the container without it re-ingests the mailbox and rotates every private feed token.

## Kubernetes

The example uses a dedicated `ReadWriteOnce` PVC mounted at `/data` and a single replica. The volume is required for retention, deduplication and stable private feed URLs; see [Persistence](#persistence). If you already run FeedWatcher on a shared PVC, mount that claim with `subPath: newsletter` instead of creating a second claim, and create/chown that subdirectory for uid/gid 1000 (or use a dedicated claim with `fsGroup: 1000` as below). The claim uses the cluster's default StorageClass; set `storageClassName` if your cluster has none.

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: feedwatcher-newsletter-data
  labels:
    app: feedwatcher-newsletter
spec:
  # ReadWriteOnce: the service has a single writer (append-only journal).
  # Size the claim for EMAIL_RETENTION_DAYS and your mailbox volume; the
  # benchmark journal is ~96 MB for 1,000 emails, so 1Gi covers a small setup.
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 1Gi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: feedwatcher-newsletter
  labels:
    app: feedwatcher-newsletter
spec:
  # The volume is ReadWriteOnce and the journal has a single writer: never
  # scale beyond one replica.
  replicas: 1
  selector:
    matchLabels:
      app: feedwatcher-newsletter
  template:
    metadata:
      labels:
        app: feedwatcher-newsletter
    spec:
      # The service drains for up to 10 s on SIGTERM; keep the grace period
      # comfortably above that so Kubernetes does not SIGKILL the process.
      terminationGracePeriodSeconds: 30
      # The image runs as the unprivileged node user (uid/gid 1000). The mount
      # hides the image's own /data, so fsGroup makes the volume writable.
      securityContext:
        fsGroup: 1000
      containers:
        - image: feedwatcher-newsletter
          name: feedwatcher-newsletter
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: IMAP_HOST
              valueFrom:
                secretKeyRef:
                  name: feedwatcher-newsletter-secret
                  key: IMAP_HOST
            - name: IMAP_USER
              valueFrom:
                secretKeyRef:
                  name: feedwatcher-newsletter-secret
                  key: IMAP_USER
            - name: IMAP_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: feedwatcher-newsletter-secret
                  key: IMAP_PASSWORD
          volumeMounts:
            - name: data
              mountPath: /data
          resources:
            # The in-memory index needs ~340 MB RSS for a ~96 MB journal
            # (~540 MB peak); 256Mi is below steady state.
            limits:
              memory: 1Gi
              cpu: 500m
            requests:
              memory: 256Mi
              cpu: 50m
          readinessProbe:
            httpGet:
              path: /api/status
              port: 8080
            initialDelaySeconds: 5
            periodSeconds: 10
            failureThreshold: 3
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: feedwatcher-newsletter-data
---
apiVersion: v1
kind: Service
metadata:
  name: feedwatcher-newsletter
spec:
  ports:
    - name: tcp
      port: 8080
      targetPort: 8080
  selector:
    app: feedwatcher-newsletter
```

The 1Gi memory limit reflects the in-memory index: a ~96 MB journal indexes to roughly 340 MB RSS with a ~540 MB peak, so the previous 256Mi limit was below steady state; the 256Mi request is the steady-state baseline. The image runs Node with `--max-old-space-size=768`, so the V8 old-space cap is explicit and consistent under the 1Gi limit instead of the implicit ~50 % of the cgroup. Keep `replicas: 1`: the claim is ReadWriteOnce and the journal has a single writer, so multiple replicas would either fail to mount or duplicate ingestion. On termination the service stops the scheduler and IDLE connection, drains the API and waits up to 10 s for in-flight journal work; `terminationGracePeriodSeconds: 30` gives it room to finish before Kubernetes escalates to `SIGKILL`.

# Security and privacy

By default the service has **no authentication**: anyone who can reach the host can list the feeds (`/api/feeds` catalogue, `/rss/` HTML index and JSON list), fetch any feed, read any feed's archive (`/rss/<id>/archive`), open any email at `/view/:emailId`, read the ingestion health at `/status`, and read or rewrite the curation settings at `/manage` and `/api/feeds/settings`. The archive is exactly as protected as its feed: it lives under `/rss/` with the same capability-token and strict-mode rules, is covered by the same HTTP Basic scope, and the per-feed `archiveUrl` is derived from the tokenized `feedUrl`. `FEED_PRIVATE_URLS` only obfuscates feed URLs (`<feedId>.<token>`): the index, the catalogue and the OPML export publish those URLs to every caller, and bare feed ids keep working unless strict private mode is enabled. Treat tokenized URLs as a convenience, not as access control. `SENDER_IGNORE_LIST` is enforced on every read path, so ignored senders are never listed and their feeds and permalinks are never served.

IMAP connections verify the server certificate by default (see [IMAP](#imap)). HTML pages are served with a Content-Security-Policy (hash-based for the inline copy script, so ETag/304 caching still works) and every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a restrictive `Permissions-Policy`. RSS, JSON, catalogue and OPML payloads get the same baseline headers without the CSP; the global `no-referrer` policy prevents feed tokens from leaking through referrers when readers follow the autodiscovery links. When the service is reached over HTTPS (directly or through a TLS-terminating proxy), set `HSTS_ENABLED=true` to add `Strict-Transport-Security: max-age=31536000` to every response; it stays off by default, so a plain-HTTP deployment is unchanged.

By default, newsletter bodies keep their remote images, so opening a feed item or its `/view/:emailId` page makes the reader's browser contact each sender-hosted image and leaks the reader's IP address and timing to the sender. `EMAIL_STRIP_TRACKING_PIXELS` only removes images that declare a size ≤ 1 pixel; undeclared tracking pixels and ordinary images still load. Set `EMAIL_BLOCK_REMOTE_IMAGES=true` to remove every remote `http`/`https` image source from both the RSS `content:encoded` body and the `/view` page, keeping `alt`/`title` and the layout attributes so the structure survives; nothing is proxied and no external image is fetched by the server. The trade-off is that images are not displayed while the option is enabled. The placeholder needs no CSP change, so the existing security headers and origins stay the same.

## Newsletter HTML rendering policy

Newsletter bodies are sanitized with an allowlist so an item opened from any feed (FeedWatcher or any RSS reader) keeps the sender's layout while active content stays impossible.

**Preserved** (presentation only):

- Layout table attributes: `width`, `height`, `align`, `valign`, `bgcolor`, `border`, `cellpadding`, `cellspacing` on `table`; `width`, `height`, `align`, `valign`, `bgcolor`, `colspan`, `rowspan` on `td`; the same plus `scope` on `th`; row/caption/column attributes on `tr`, `caption`, `col` and `colgroup`.
- Presentational `<center>` and `<font face color size>`.
- Inline `style` on any allowed element, restricted to an allowlisted set of properties: typography (`font-family`, `font-size`, `font-weight`, `font-style`, `line-height`, `letter-spacing`, `text-transform`, `text-decoration`, `white-space`), color and background (`color`, `background-color`, `background` as a solid color only), borders (`border` and longhands, `border-collapse`, `border-spacing`, `border-radius`), spacing (`padding`, `margin` and their longhands), sizing (`width`, `max-width`, `height`) and alignment (`text-align`, `vertical-align`).
- Links, with `target="_blank"` and `rel="noopener noreferrer nofollow"` forced.

**Stripped**:

- `<style>` blocks and every remote CSS mechanism (`<link rel="stylesheet">`), so styling must be inline; `class` and `id` attributes.
- Scripts and event handlers (`on*`), frames, objects, forms and inputs.
- Any inline declaration outside the allowlist — including `position`, `overflow`, offsets, `z-index`, `display`, `float`, `transform`, `filter`, `opacity`, `content`, custom properties and `calc()` — and any value that can load a URL or execute code: `url()`, `expression()`, `@import`, `behavior`, `-moz-binding`, `var()`, `env()`, `attr()`.
- Tracking pixels and remote images according to `EMAIL_STRIP_TRACKING_PIXELS` and `EMAIL_BLOCK_REMOTE_IMAGES`; URL schemes other than `http`, `https` and `mailto`, plus `data:image/*` on `<img src>`; protocol-relative URLs.

Inline (`cid:`) images are inlined by the mail parser as `data:image/*` URIs and kept when the URI is at most 512 KiB; an oversized, non-image or unresolvable source is replaced by an inert `alt` placeholder. Remote-image blocking still applies only to `http`/`https` sources, never to inlined ones.

There is no "trusted" pass-through and sanitization cannot be disabled. Only the `style` attribute is allowed: the Content-Security-Policy is unchanged (`style-src 'self' 'unsafe-inline'` already covers inline styles, and the page still has no inline script except the hashed copy button on the index). This is an inline-only policy: a newsletter that relies on `<style>` blocks or classes stays partially unstyled; its table structure, inline styles, `<font>` and `<center>` markup still render.

**Payload impact**: preserved attributes and styles make the sanitized body larger than the previous policy served. On the reduced four-newsletter test corpus (TLDR, Morning Brew, SCMP, Kessel-family), `docs/bench/sanitizer-size-impact.ts` measures **+97% versus the previous sanitized payload** (+81% to +111% per fixture), while the sanitized output remains 16% smaller than the raw sender HTML. Style-heavy commercial newsletters are expected around 10–30%; the dense fixtures sit above that range. Feed bodies change once after deployment, so readers refetch; the sanitized-body cache keeps the extra bytes bounded.

## Dependency audit

`npm audit --omit=dev` is a blocking CI gate on pull requests and on main: an unallowlisted high or critical production advisory fails the build. Exceptions, if ever needed, go to `.github/audit-allowlist.json` with an advisory id, package, scope, expiry date, reason and owner. The IMAP client is the maintained `imapflow`; the transitive `cross-spawn`, `follow-redirects` and `source-map-js` versions are pinned through `overrides` in `feedwatcher-newsletter-server/package.json`. `npm audit` without `--omit=dev` may still list moderate dev-scope-only advisories in the test tooling; those are informational and cannot reach the blocking production gate.

## HTTP Basic authentication (optional)

Set `AUTH_PASSWORD` (and optionally `AUTH_USERNAME`, default `feedwatcher`) to require HTTP Basic credentials on `/`, `/rss/*`, `/view/*`, `/status`, `/manage` and `/api/feeds` (including `PUT /api/feeds/settings`). `/api/status` stays open for readiness probes. Authentication is disabled while `AUTH_PASSWORD` is empty, so an unchanged deployment keeps serving existing subscribers. Configure every feed reader (and browser) with the same credentials, and only send them over HTTPS. The password is registered as sensitive and masked in configuration logs; `AUTH_USERNAME` and `AUTH_PASSWORD` are applied on hot configuration reload.

## Strict private mode (optional)

With `FEED_PRIVATE_URLS=true` and `FEED_PRIVATE_URLS_STRICT=true`, requests using a bare feed id are rejected with `404`; only `<feedId>.<token>` URLs are served. This is opt-in because bare-id subscriptions stop working: update every reader to the tokenized URLs advertised by `/rss/` before enabling it. Strict mode does not replace authentication — it only makes URLs harder to guess.

## Feed URLs and proxies

`PUBLIC_URL` is authoritative for the URLs advertised by the index, the `/api/feeds` catalogue, the OPML export and the feed metadata. When it is empty, URLs are derived from the request: the `Host` header including its port, and the request protocol. Without `PUBLIC_URL` the `Host` header is client-controlled, so a caller can poison the URLs it receives. Behind a trusted reverse proxy, set `TRUST_PROXY=true` (restart-only) so `X-Forwarded-Proto`/`X-Forwarded-Host` are used; leave it `false` otherwise.

# Configuration

Configuration values can be set via environment variables or through the `config.json` file. Environment variables take precedence over config file values, which take precedence over defaults. The repository ships an example file, `feedwatcher-newsletter-server/config.example.json`: copy it to `config.json` next to the service (or point `CONFIG_FILE` at it) and replace the `REPLACE_WITH_*` placeholders, or use environment variables and keep the runtime file absent.

## IMAP

| Variable        | Description                        | Default |
| --------------- | ---------------------------------- | ------- |
| `IMAP_HOST`     | IMAP server hostname               |         |
| `IMAP_PORT`     | IMAP server port                   | `993`   |
| `IMAP_TLS`      | Enable TLS for the IMAP connection | `true`  |
| `IMAP_USER`     | IMAP account username              |         |
| `IMAP_PASSWORD` | IMAP account password              |         |
| `IMAP_MAILBOX`  | Mailbox folder to read emails from | `INBOX` |
| `IMAP_TLS_INSECURE` | **Unsafe.** Disable TLS certificate verification for the IMAP server (the server identity is then not authenticated). Applied on the next fetch (and on the next IDLE reconnect). | `false` |
| `IMAP_TLS_CA_FILE` | Path to an extra PEM CA bundle trusted in addition to the system/public roots, e.g. for a self-hosted server with a private CA. Applied on the next fetch (and on the next IDLE reconnect). | `` (empty) |
| `IMAP_SOCKET_TIMEOUT_MS` | Socket inactivity timeout for fetch connections in milliseconds (`0` disables) | `120000` |
| `IMAP_IDLE_SOCKET_TIMEOUT_MS` | Socket inactivity timeout for the IDLE connection in milliseconds; must exceed the 300 s IDLE keepalive (`0` disables) | `600000` |

The IMAP server certificate is verified against the system CA store by default (`node:26-alpine` plus the `ca-certificates` package in the image). Keep verification enabled: `IMAP_TLS_INSECURE=true` is the only, deliberately loud, way to bypass it and should only be used temporarily for a server whose certificate cannot be fixed. TLS failures are logged with an actionable hint and never trigger a silent fallback to an unverified connection.

## General

| Variable                   | Description                                                                   | Default                 |
| -------------------------- | ----------------------------------------------------------------------------- | ----------------------- |
| `PUBLIC_URL`               | Public base URL of the service (used in feed URLs; empty = from the request)  | `` (empty)              |
| `TRUST_PROXY`              | Trust `X-Forwarded-Proto`/`X-Forwarded-Host` from a reverse proxy (restart-only, see [Feed URLs and proxies](#feed-urls-and-proxies)) | `false` |
| `HSTS_ENABLED`             | Send `Strict-Transport-Security: max-age=31536000` on every response; enable only when the service is reached over HTTPS (directly or via a TLS-terminating proxy) | `false` |
| `EMAIL_FETCH_CRON`         | Cron expression for the email fetch schedule (fallback for IMAP IDLE)         | `0 * * * *` (hourly)    |
| `EMAIL_RETENTION_DAYS`     | Number of days to retain emails after retrieval/ingestion before purging (see [Reliability](#reliability)) | `3`                     |
| `DATA_DIR`                 | Directory for persisting email data                                           | `/data`                 |

## Fetching and freshness

| Variable                     | Description                                                                        | Default |
| ---------------------------- | ---------------------------------------------------------------------------------- | ------- |
| `EMAIL_FETCH_BATCH_SIZE`     | Max emails per IMAP fetch batch                                                    | `200`   |
| `EMAIL_FETCH_RUN_BUDGET`     | Max emails processed within a single run, across successive batches (catch-up)     | `500`   |
| `EMAIL_FETCH_IDLE`           | Keep a long-lived IMAP connection for near-real-time ingestion (IMAP IDLE)         | `true`  |
| `EMAIL_FETCH_RETRIES`        | Retry attempts for transient IMAP failures within one cycle                        | `2`     |
| `EMAIL_FETCH_RETRY_DELAY_MS` | Delay between retry attempts in milliseconds                                       | `10000` |
| `EMAIL_FETCH_DEADLINE_MS`    | Overall deadline for one fetch run in milliseconds; a stalled connection is aborted (`0` disables) | `120000` |

## Content and feeds

| Variable                      | Description                                                                        | Default |
| ----------------------------- | ---------------------------------------------------------------------------------- | ------- |
| `EMAIL_STRIP_TRACKING_PIXELS` | Strip tracking-pixel images (1x1, or a single known dimension ≤ 1) from email bodies; `false` keeps them | `true`  |
| `EMAIL_BLOCK_REMOTE_IMAGES`   | Replace remote (`http`/`https`) image sources in newsletter bodies with an inert placeholder so readers do not contact sender-hosted trackers; images no longer render | `false` |
| `FEED_PRIVATE_URLS`           | Advertise tokenized feed URLs (`<feedId>.<token>`); bare feed ids keep working unless `FEED_PRIVATE_URLS_STRICT=true` | `true`  |
| `FEED_PRIVATE_URLS_STRICT`    | With `FEED_PRIVATE_URLS=true`, reject bare feed ids with `404` (opt-in; bare-id subscriptions stop working) | `false` |
| `FEED_MAX_ITEMS`              | Max emails served per RSS feed, newest first (`0` = unlimited); older retained emails stay in the per-feed archive | `200` |
| `FEED_ARCHIVE_PAGE_SIZE`      | Emails per page of the per-feed HTML archive at `/rss/:id/archive` (paginated with `?page=`); clamped to `[1, 200]` at use | `50` |
| `SENDER_IGNORE_LIST`          | Comma-separated sender name/email fragments whose emails never become feeds        | `` (empty)              |
| `FEED_OVERRIDES`              | JSON object mapping a sender email or name to a stable feed id (lowercase `[a-z0-9-]`, max 64 chars, no leading/trailing `-`) and/or title | `{}`    |

## Access control

| Variable        | Description                                                                  | Default          |
| --------------- | ---------------------------------------------------------------------------- | ---------------- |
| `AUTH_USERNAME` | HTTP Basic username required when authentication is enabled                  | `feedwatcher`    |
| `AUTH_PASSWORD` | HTTP Basic password; empty disables authentication (sensitive, masked in logs) | `` (empty)     |

When authentication is enabled (non-empty `AUTH_PASSWORD`), every endpoint except `/api/status` returns `401` without valid Basic credentials — see [Security and privacy](#security-and-privacy).

`FEED_OVERRIDES` example (stabilizes identity when a newsletter renames itself, merges senders into one feed, or renames a feed):

```json
{
  "FEED_OVERRIDES": {
    "alerts@scmp.com": { "feedId": "scmp", "title": "South China Morning Post" }
  }
}
```

A `feedId` must match `^[a-z0-9][a-z0-9-]{0,63}$` (lowercase ASCII letters, digits and hyphens, starting with a letter or digit). An invalid value (a dot, a slash, uppercase, empty, ...) is ignored with a warning and the derived id is used; the override `title`, when present, is still applied. Dots are rejected because feed URLs use `<feedId>.<token>`, so a dotted id would make the feed unreachable.

### Feed settings file (`DATA_DIR/feed-settings.json`)

Curation is stored separately from the email journal, so hiding, renaming or merging a feed never touches retained emails or feed tokens. The file is optional and versioned (`"version": 1`); the service creates it on the first successful save from `/manage` or `PUT /api/feeds/settings`:

```json
{
  "version": 1,
  "feeds": {
    "thedaily": {
      "title": "The Daily Brief",
      "hidden": false,
      "maxItems": 50,
      "blockRemoteImages": true,
      "stripTrackingPixels": true,
      "mergeInto": "news-roundup"
    },
    "news-roundup": { "title": "All News" }
  },
  "senders": {
    "alerts@scmp.com": { "feedId": "scmp", "title": "South China Morning Post" }
  }
}
```

- `feeds` is keyed by **base feed id** (the derived or `FEED_OVERRIDES` id, before any merge). Every field is optional; an omitted field inherits the environment.
- `title` wins over `FEED_OVERRIDES` for the final feed. `maxItems` (non-negative integer, `0` = unlimited), `blockRemoteImages` and `stripTrackingPixels` override `FEED_MAX_ITEMS`, `EMAIL_BLOCK_REMOTE_IMAGES` and `EMAIL_STRIP_TRACKING_PIXELS` for that feed only.
- `hidden: true` removes the feed from the index, OPML, catalogue, feed routes and archive (they return `404`). The journal and the feed token are kept, so unhiding restores the same URL.
- `mergeInto` groups the source's items into the target feed. A source URL redirects (`302`) to the target's tokenized URL, transitively; cycles, self-merges and chains longer than 16 links are rejected on write. Hidden wins over merge: a hidden source stays hidden even when merged, and a hidden final target hides its sources (`404`).
- `senders` maps an **exact email address or sender name** (case-insensitive) to a `feedId` and/or `title`. Sender rules take precedence over `FEED_OVERRIDES` and let two senders that normalize to the same id (for example `A/B` and `AB`) become separate feeds. `FEED_OVERRIDES` remains the global environment-level default; `SENDER_IGNORE_LIST` still drops emails at ingestion time.
- Edits are hot-reloaded (1 s poll) and applied immediately. Writes from the API/UI are validated strictly and replaced atomically (temp file, fsync, rename); a hand-edited file is read leniently: invalid entries or fields are dropped with a warning and the rest is applied. An unsupported `version` or invalid JSON keeps the last applied settings.
- The `/manage` page is a server-rendered form (no JavaScript); saving it requires the per-process CSRF token embedded in the page. The JSON API is CSRF-safe by construction: `PUT` requires `Content-Type: application/json` and the `X-Feedwatcher-Csrf: 1` header, so a cross-site form cannot write. See [`feedwatcher-newsletter-server/docs/api/feed-settings.md`](feedwatcher-newsletter-server/docs/api/feed-settings.md).

`/manage` is a single-instance form: its CSRF token is per process. In a multi-replica deployment use the stateless JSON API.

### Retention vs feed window

`EMAIL_RETENTION_DAYS` bounds storage: it decides which emails are kept and purged. `FEED_MAX_ITEMS` only truncates what the RSS feed serves: the feed carries the newest `FEED_MAX_ITEMS` emails of its sender, newest first. Nothing is deleted or reordered, and every retained email stays reachable at `/view/:emailId` and in the paginated per-feed archive at `/rss/<id>/archive` (`FEED_ARCHIVE_PAGE_SIZE` per page). Set `FEED_MAX_ITEMS=0` to serve the full retained history again.

## Reliability

- **Durable ingestion.** Journal appends are fsync'd before they are considered successful. A failed journal write fails the fetch run and leaves the UID marker untouched, so the emails are fetched again on the next run instead of being lost. A per-email parse failure holds the resume marker below the failing UID so the message is retried on the next run; the rest of its slice is still saved and deduplicated.
- **Resume marker and UIDVALIDITY.** The resume state lives in `DATA_DIR/last-uid.json` as `{ "uid": ..., "uidvalidity": ... }`. The mailbox UIDVALIDITY is compared on every connection: when it changes (mailbox recreated or migrated), the marker is reset with a warning and the mailbox is re-scanned over mail since `EMAIL_RETENTION_DAYS + 1` days (one day of margin over retention for INTERNALDATE boundaries; servers that reject `SINCE` fall back to a full mailbox search). Existing journal items are kept; message-id deduplication prevents duplicates and retention applies to old items. Emails without a `Message-ID` get a stable content-hash fallback id, so a re-scan does not duplicate them. A legacy `last-uid.txt` marker is imported once (with an unknown UIDVALIDITY that is adopted from the server without resetting the UID) and left in place.
- **Bounded initial sync.** On a fresh data directory, and after a UIDVALIDITY reset, the first search only covers mail since `EMAIL_RETENTION_DAYS + 1` days instead of the whole mailbox, with a full-mailbox fallback when the server rejects `SINCE`. Catch-up runs stay bounded by `EMAIL_FETCH_RUN_BUDGET` (500 emails) and `EMAIL_FETCH_DEADLINE_MS` (120 s), and the per-slice marker advance resumes a partially caught-up window on the next run.
- **Single-flight fetch.** Startup, cron and IMAP IDLE triggers share one guard: a trigger arriving while a fetch is in progress is skipped (and logged), so runs never overlap and cannot move the marker backwards.
- **Timeouts.** Fetch connections use `IMAP_SOCKET_TIMEOUT_MS`, the IDLE connection uses `IMAP_IDLE_SOCKET_TIMEOUT_MS`, and every fetch run has an overall `EMAIL_FETCH_DEADLINE_MS` deadline. A connection that ends or closes mid-fetch settles the run instead of hanging it.
- **Safe purge.** The hourly purge aborts without touching the journal when it cannot read it completely, and rewrites through an fsync'd temporary file followed by a rename, so the journal is never truncated. Compaction streams the journal in 1 MiB chunks and yields to the event loop between chunks, so a large journal rewrite no longer stalls request handling, and the purge logs how long it took. Compaction rebuilds the per-message record counts from the rewritten journal, so a message that accumulated several records survives repeated purges.
- **Graceful shutdown.** On `SIGTERM`/`SIGINT` the process stops the fetch scheduler and the IMAP IDLE connection, stops accepting new requests and drains the Fastify server, then waits up to 10 s for an in-flight fetch, compaction or token write before exiting `0`. A second signal forces an immediate exit (`1`). Keep the pod's `terminationGracePeriodSeconds` above that 10 s wait so Kubernetes does not send `SIGKILL` first.
- **Retention runs from ingestion.** An email is kept for `EMAIL_RETENTION_DAYS` after this service retrieved and stored it (`dateCreated`), not after the sender's `Date` header. A first sync that imports old mail therefore keeps that mail for the full window from import, and a sender can neither purge emails early with an old date nor keep them forever with a future date. The sender `Date` header is clamped to the ingestion time for ordering, `latestDate`, RSS item dates and `Last-Modified`, so it can never move an item into the future; the journal keeps the original header value for provenance. Retention is independent of the feed window: `FEED_MAX_ITEMS` only caps the served feed, while the archive and `/view/:emailId` still expose every retained email (see [Retention vs feed window](#retention-vs-feed-window)).
- **Atomic feed tokens.** `feed-tokens.json` is replaced atomically (temporary file, fsync, rename) and only written by batch passes after a startup, fetch or configuration-reload index build — never on a listing request.

## Performance and HTTP caching

- **In-memory index.** `emails.jsonl` remains the single source of truth, but it is parsed once at startup into an in-memory index (current record per message id, item id → record, journal record counts). Appends and purges update the index write-through and feed grouping is derived lazily in memory, so `/rss/`, `/rss/opml` and `/rss/:id` never read the journal during a request. An unreadable journal fails the startup instead of silently serving empty feeds. Memory follows the journal size: a ~96 MB journal indexes to roughly 340 MB RSS after startup (the documented 1 GiB container limit leaves headroom).
- **Bounded feed window.** `/rss/:id` reads only the newest `maxItems` emails through a bounded accessor (no full-array copy), so both the response payload and the build cost scale with the served window, not with the retained history — a sender holding 1,021 retained emails no longer produces a multi-MB feed. The serialized document and its `ETag` are cached in a bounded LRU (64 MiB / 128 entries) keyed by `(feedId, baseUrl, sanitizer flags, maxItems, lastModified)`, so repeated requests — including `If-None-Match` 304s — reuse the cached bytes instead of rebuilding and re-hashing the XML. The `ETag` still hashes the served (capped) document, so conditional requests stay correct at the cap boundary.
- **Bounded index previews.** The HTML index renders at most two recent issues per feed (subject, date, summary) from the shared sanitized-body cache instead of embedding every retained email. Filtering (`?q=`) and recent-activity sorting run server-side, so the index stays a plain HTML document with no JavaScript framework and no client-side data fetching.
- **Bounded archive.** `/rss/:id/archive` serves one page of `FEED_ARCHIVE_PAGE_SIZE` emails (default 50, clamped to `[1, 200]`) with `?page=` newer/older links, so a high-volume sender can never turn the archive into one unbounded response; a single request only reads and renders that page's slice. Feeds with fewer emails than one page are unchanged. The page reports the total retained count and the served window.
- **Sanitized-body cache.** Sanitized HTML and its plain-text summary are cached per item id and sanitizer configuration (both `EMAIL_STRIP_TRACKING_PIXELS` and `EMAIL_BLOCK_REMOTE_IMAGES`) in a bounded LRU of 64 MiB (accounted as raw UTF-16 size, evicted on purge and reset at startup). Feed builds and `/view/:emailId` share the cache, so a body is sanitized once per configuration instead of on every poll.
- **Conditional requests.** `/rss/` (JSON and HTML), `/rss/opml`, `/rss/:id` and `/api/feeds` return a strong `ETag` (content hash) and `Last-Modified`, both invalidated by append, purge and feed-identity changes, and answer `If-None-Match`/`If-Modified-Since` with `304 Not Modified`. `/rss/` also sends `Vary: Accept`.
- **Compression.** gzip, brotli and deflate are negotiated for `/rss/*` and the HTML pages; responses below 1 KiB stay identity-encoded, and a request without `Accept-Encoding` gets the identity representation (`Vary: Accept-Encoding`).
- **Benchmark.** `feedwatcher-newsletter-server/docs/bench/feed-serving-benchmark.ts` regenerates a synthetic journal (default: 1,000 records / ~96 MB / 50 feeds) and reports per-endpoint cold and warm latency plus RSS. Run it from `feedwatcher-newsletter-server/` with `npx tsx docs/bench/feed-serving-benchmark.ts --out after.json`; the measured before/after is in `docs/bench/README.md`.

## Configuration reload

`config.json` is watched and reloaded without a restart. These values are applied immediately: `EMAIL_FETCH_CRON` (the job is rescheduled), `EMAIL_RETENTION_DAYS`, `EMAIL_FETCH_IDLE` (the IDLE connection is started or stopped), `SENDER_IGNORE_LIST`, `FEED_OVERRIDES`, `FEED_PRIVATE_URLS`, `FEED_PRIVATE_URLS_STRICT`, `FEED_MAX_ITEMS`, `FEED_ARCHIVE_PAGE_SIZE`, `AUTH_USERNAME`, `AUTH_PASSWORD`, `PUBLIC_URL`, `HSTS_ENABLED`, `EMAIL_STRIP_TRACKING_PIXELS`, `EMAIL_BLOCK_REMOTE_IMAGES` and the `EMAIL_FETCH_*` knobs. The IMAP settings (`IMAP_HOST`, `IMAP_PORT`, `IMAP_TLS`, `IMAP_USER`, `IMAP_PASSWORD`, `IMAP_MAILBOX`, `IMAP_TLS_INSECURE`, `IMAP_TLS_CA_FILE`) are re-read on every fetch and apply on the next fetch; the long-lived IDLE connection applies them on its next reconnect (`IMAP_IDLE_SOCKET_TIMEOUT_MS` likewise). These are **restart-only** (a warning is logged when they change): `DATA_DIR`, `API_PORT`, `TRUST_PROXY` and the OpenTelemetry exporter settings (`OPENTELEMETRY_COLLECTOR_HTTP_TRACES`, `OPENTELEMETRY_COLLECTOR_HTTP_METRICS`, `OPENTELEMETRY_COLLECTOR_HTTP_LOGS`, `OPENTELEMETRY_COLLECTOR_AWS`, `OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS`, `OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS`, `OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER`). An unreadable or unparsable `config.json` is ignored and the last valid configuration stays active. A semantically invalid value (for example a non-numeric `EMAIL_RETENTION_DAYS`, a non-boolean `EMAIL_FETCH_IDLE` or a malformed `FEED_OVERRIDES`) rejects the whole reload: no value from that file is applied, the previous configuration stays active, the error is logged with the failing field, and the server keeps running. Retention, cron, IDLE and feed identity are updated only after a fully successful reload.

`DATA_DIR/feed-settings.json` is watched independently (1 s poll). A valid file is applied immediately to listings, feeds, archives, permalinks and the catalogue; an invalid file keeps the last applied settings. Saves from `/manage` and `PUT /api/feeds/settings` also apply immediately, without waiting for the watcher.

## OpenTelemetry

| Variable                                                  | Description                                 | Default |
| --------------------------------------------------------- | ------------------------------------------- | ------- |
| `OPENTELEMETRY_COLLECTOR_HTTP_TRACES`                     | OTel collector URL for traces               |         |
| `OPENTELEMETRY_COLLECTOR_HTTP_METRICS`                    | OTel collector URL for metrics              |         |
| `OPENTELEMETRY_COLLECTOR_HTTP_LOGS`                       | OTel collector URL for logs                 |         |
| `OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS`    | Log export interval in seconds              | `60`    |
| `OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS` | Metrics export interval in seconds          | `60`    |
| `OPENTELEMETRY_COLLECTOR_AWS`                             | Enable AWS OTel collector                   | `false` |
| `OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER`              | Authorization header for the OTel collector |         |

Tracing covers the product routes: `/`, `/rss/*`, `/view/*`, `/manage`, `/status` and `/api/feeds*` produce an HTTP server span (`GET-<route>`), and each feed build runs inside it as a `RssFeedGeneratorBuildFeedById` child span. Requests that match no route are named by their method (`GET`) to keep span-name cardinality bounded. `/api/status` is excluded from tracing because the readiness probe pollutes the trace list with it. The service emits **no metrics**: the Fastify hooks are registered without a meter. The span's `url.path` is the matched route template (for example `/rss/:id`); for unmatched paths, every dotted (token-like) segment is replaced with `:redacted`, so capability tokens never reach the trace backend.

`service.version` is read from `feedwatcher-newsletter-server/package.json` (the runtime image ships that manifest), so traces, logs and metrics identify the application version rather than the installed shared library version. An explicit `VERSION` environment variable or config file value still overrides it.

# API

When authentication is enabled (`AUTH_PASSWORD` non-empty), every endpoint below requires HTTP Basic credentials and returns `401` otherwise; `/api/status` stays open for probes.

| Method | Path              | Description                                              |
| ------ | ----------------- | -------------------------------------------------------- |
| `GET`  | `/api/feeds`      | Versioned JSON feed catalogue — the stable contract for readers (see [Feed catalogue](#feed-catalogue-apifeeds)); protected when authentication is enabled |
| `GET`  | `/rss/`           | List all available RSS feeds — HTML index page (with reader autodiscovery links, `?q=` filter, last-email dates, quiet badges and two-issue previews) for browsers, JSON array for API clients |
| `GET`  | `/status`         | Human-readable ingestion health page (fetch, IDLE, storage, cron); protected by Basic auth when enabled |
| `GET`  | `/rss/opml`       | OPML 2.0 export of all feeds, grouped under a `Newsletters` folder (importable into FeedWatcher and most RSS readers) |
| `GET`  | `/rss/:id`        | Get the RSS feed for a specific sender by sender ID; serves the newest `FEED_MAX_ITEMS` emails; `404` for unknown feeds, invalid tokens and ignored senders |
| `GET`  | `/rss/:id/archive` | Paginated HTML archive of one feed's retained emails (subject, date, sender, summary), newest first, `FEED_ARCHIVE_PAGE_SIZE` per page (`?page=`, one bounded page per request); same auth and token rules as its feed |
| `GET`  | `/view/:emailId`  | Readable web view of one email (the feed items' permalink target) with a link to its feed and to the newer/older item; `404` for unknown or ignored emails |
| `GET`  | `/manage`         | Server-rendered feed curation page (hide, rename, merge, per-feed limits/privacy, sender rules); protected by Basic auth when enabled |
| `POST` | `/manage`         | Save the `/manage` form (URL-encoded) with its CSRF token; redirects to `/manage?saved=1` |
| `GET`  | `/api/feeds/settings` | Current `feed-settings.json` document (versioned JSON, `Cache-Control: no-store`) |
| `PUT`  | `/api/feeds/settings` | Validate and atomically replace the settings document; requires `Content-Type: application/json` and `X-Feedwatcher-Csrf: 1`; `400` lists field errors |
| `GET`  | `/api/status`     | Unauthenticated readiness and ingestion health snapshot (see below); excluded from tracing |

The sender ID is derived from the sender name by lowercasing it and removing all non-alphanumeric characters (e.g., `"The Daily Newsletter"` → `thedailynewsletter`). It is always lowercase ASCII: when a name contains no ASCII alphanumeric character (`中文日报`, `Новости`, an emoji-only name, ...), the id falls back to `sender-<8 hex chars>` — the first 8 characters of the SHA-1 of the trimmed, lowercased name — so every sender gets a distinct, stable, reachable feed. Distinct names that normalize to the same id (for example `"A/B"` and `"AB"`) share one feed; a warning listing them is logged when the index is built, and `FEED_OVERRIDES` can separate them. Existing non-empty ids are never rewritten, so current feed ids and subscriptions stay stable. It can be overridden per sender with `FEED_OVERRIDES` (see [Content and feeds](#content-and-feeds)).

The feed list, the catalogue, the OPML export and every feed answer conditional requests: they carry an `ETag` and `Last-Modified` and return `304 Not Modified` for `If-None-Match`/`If-Modified-Since`, so pollers do not re-download unchanged feeds. Feed payloads and the HTML pages are compressed with gzip/brotli when the client advertises support; `Accept-Encoding`-less requests get the identity body. See [Performance and HTTP caching](#performance-and-http-caching).

When `FEED_PRIVATE_URLS` is enabled (default), the catalogue, the list and the OPML export advertise feed URLs of the form `<feedId>.<randomToken>` (e.g. `thedailynewsletter.9f86d081884c7d65`), persisted in `DATA_DIR/feed-tokens.json`. Tokens are created only for existing feeds, are pruned at startup when their feed disappears, and an invalid token never creates an entry. Hiding or merging a feed keeps its token, so unhiding restores the same URL; tokens referenced only by `feed-settings.json` are preserved too. Bare feed ids keep working so existing reader subscriptions are unaffected, unless `FEED_PRIVATE_URLS_STRICT=true` is set — then bare ids return `404` and only tokenized URLs are served.

The `/rss/` JSON list keeps its legacy shape and additionally exposes the catalogue metadata; existing consumers are unaffected:

```json
[
  {
    "id": "thedailynewsletter",
    "feedId": "thedailynewsletter",
    "title": "The Daily Newsletter",
    "senderName": "The Daily Newsletter",
    "senderEmail": "news@example.com",
    "itemCount": 12,
    "latestDate": "2026-10-16T08:00:00.000Z",
    "feedUrl": "https://feedwatcher-newsletter.example.com/rss/thedailynewsletter.9f86d081884c7d65"
  }
]
```

The HTML index also advertises one `<link rel="alternate" type="application/rss+xml">` per feed, so a generic reader pointed at the root discovers every feed without parsing the page; the global `Referrer-Policy: no-referrer` keeps the tokenized URLs from leaking through referrers. The page sorts feeds by recent activity, shows each feed's last email date, badges feeds quiet for 7+ days, lists the newest two issues per feed as a preview (the archive keeps the full list), and accepts a server-side `?q=` filter over feed title, sender name, sender email and feed id. It is a plain HTML form and works without JavaScript.

## Feed catalogue (`/api/feeds`)

`GET /api/feeds` is the stable, machine-readable contract for the offered feeds. It returns a versioned envelope:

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
      "feedId": "thedailynewsletter",
      "title": "The Daily Newsletter",
      "senderName": "The Daily Newsletter",
      "senderEmail": "news@example.com",
      "itemCount": 12,
      "servedItemCount": 12,
      "latestDate": "2026-10-16T08:00:00.000Z",
      "lastEmailAt": "2026-10-16T08:00:00.000Z",
      "quiet": false,
      "feedUrl": "https://feedwatcher-newsletter.example.com/rss/thedailynewsletter.9f86d081884c7d65",
      "archiveUrl": "https://feedwatcher-newsletter.example.com/rss/thedailynewsletter.9f86d081884c7d65/archive"
    }
  ]
}
```

| Field         | Description |
| ------------- | ----------- |
| `version`     | Contract version, currently `1`. Additive fields keep the version; removals, renames and type changes bump it. |
| `health`      | Ingestion health snapshot shared with `/status`: `status` (`starting`, `ok`, `degraded` or `stale`), the staleness threshold (`staleAfterSeconds`, twice the estimated `EMAIL_FETCH_CRON` interval, with a 2-hour fallback), `quietAfterDays` (7), the last successful fetch (or `null`), the IMAP IDLE state, the last fetch error (or `null`) and `storageFresh` (`true` when `DATA_DIR` held no email journal, legacy store or resume marker at startup — likely a missing persistent volume). |
| `feedId`      | Stable key derived from the sender (or `FEED_OVERRIDES`); it does not change when a private token rotates. |
| `title`       | Feed title: `feed-settings.json` per-feed title, then `FEED_OVERRIDES`, then the sender name. |
| `senderName` / `senderEmail` | Sender of the feed's latest retained email (for a merged feed, the latest item across its sources). |
| `itemCount`   | Number of retained emails in the feed; a merged source's items are counted in its target. |
| `servedItemCount` | Number of emails the RSS feed actually serves: `min(itemCount, effective maxItems)`, where the per-feed `maxItems` overrides `FEED_MAX_ITEMS`; `itemCount` when the cap is `0`. |
| `latestDate`  | Effective received date of the latest retained email, ISO-8601: the `Date` header clamped to the local ingestion time, so it is never in the future. |
| `lastEmailAt` | The feed's last email date (`latestDate`, `null` when the feed has no retained email). It is the value the index compares to decide `quiet`. |
| `quiet`       | `true` when the latest retained email is 7 days old or older (`quietAfterDays`); a quiet feed is still served and listed, the index just badges it. |
| `feedUrl`     | Currently advertised feed URL (`/rss/<feedId>` or `/rss/<feedId>.<token>`). |
| `archiveUrl`  | HTML archive listing every retained email of the feed (`feedUrl` + `/archive`); same capability token and Basic auth as `feedUrl`. |

- **Ordering** is deterministic: `(title, feedId)`.
- **Auth scope** matches `/rss/*`: with `AUTH_PASSWORD` set the endpoint returns `401` without Basic credentials.
- **Conditional requests** are supported (`ETag`, `Last-Modified`, `304`, `Cache-Control: private, no-cache`). Appends, purges, feed-identity changes and fetch success/failure invalidate the validators; `health` carries no elapsed time, so an unchanged ingestion does not produce a new `ETag` on every poll.
- **Consumers should key on `feedId`**, not on `feedUrl`: private URLs are capability URLs that may rotate, and `FEED_PRIVATE_URLS_STRICT=true` rejects bare ids. Refresh `feedUrl` from the catalogue instead of persisting it as the identity. Set `PUBLIC_URL` so catalogue URLs do not depend on the request `Host`.
- **Feed window vs archive**: `/rss/:id` serves the newest `servedItemCount` emails, while `itemCount` and `archiveUrl` cover every retained email. A consumer can show "`servedItemCount` of `itemCount` available" and link to the archive for older items.
- **Hidden and merged feeds** (see [Feed settings file](#feed-settings-file-data_dirfeed-settingsjson)): hidden feeds are absent from every representation and return `404`; a merged source is absent and its items appear in the target. The catalogue contract version stays `1`.

The full contract (fields, versioning rule, overrides, private-URL modes, hidden/merge filtering) is documented in [`feedwatcher-newsletter-server/docs/api/feeds-catalogue.md`](feedwatcher-newsletter-server/docs/api/feeds-catalogue.md).

## Status

Ingestion health is exposed twice: `/status` is the human-readable page (same auth scope as the feed pages), and `/api/status` is the unauthenticated JSON snapshot used by probes and monitoring. Both are derived from the same in-memory state.

### Human status page (`/status`)

`GET /status` renders a server-rendered HTML page (no JavaScript, `Cache-Control: no-store`) with the overall ingestion status and the details behind it:

- **Status badge**: `starting` (no fetch completed yet and no error), `ok`, `degraded` (the most recent fetch failed, whether or not IMAP IDLE is connected, or IMAP IDLE is enabled but disconnected), or `stale` (the last successful fetch is older than twice the estimated cron interval).
- **Last successful fetch** with its UTC timestamp and age, or "never"; **last error** (one line, truncated) or "None reported.".
- **IMAP IDLE**: disabled, enabled and connected, or enabled and reconnecting.
- **Storage**: retained records, UID and UIDVALIDITY, sanitized-body cache entries/bytes, `EMAIL_FETCH_CRON` with the computed staleness threshold, and the 7-day quiet threshold.
- A warning when `DATA_DIR` was empty at startup, which usually means the persistent volume is missing and the next restart will re-ingest the mailbox and rotate private feed tokens (see [Persistence](#persistence)).

The index page shows a banner linking to `/status` whenever the health is stale or degraded, so a broken ingestion is visible before a reader notices missing issues. Health statuses are also embedded in the `/api/feeds` catalogue (see [Feed catalogue](#feed-catalogue-apifeeds)).

### Readiness snapshot (`/api/status`)

`GET /api/status` is unauthenticated (the Kubernetes readiness probe calls it every 10 s) and returns an in-memory snapshot of the ingestion health without any credentials or email content:

```json
{
  "started": true,
  "lastSuccessfulFetchAt": "2026-10-23T05:00:12.345Z",
  "lastUid": 1234,
  "uidvalidity": 7,
  "recordCount": 42,
  "idle": { "enabled": true, "connected": true },
  "sanitizedBodyCache": { "entries": 3, "bytes": 20480 },
  "lastError": null
}
```

- `lastSuccessfulFetchAt` and `lastError` are in-memory and reset on restart; `lastError` is reduced to one line and truncated to 500 characters (no stacks).
- `lastUid`/`uidvalidity` mirror the durable resume marker `DATA_DIR/last-uid.json`. They are served from memory: the marker is read once from disk at startup and updated on each durable save, so the probe performs no filesystem I/O.
- `recordCount` is the number of indexed emails (one per unique message id).
- `idle.enabled` stays `true` while IMAP IDLE is running; `idle.connected` turns `false` while it is waiting to reconnect — a stall detector can compare both.
- `sanitizedBodyCache` reports the number of entries and the accounted size (UTF-16 code units) of the bounded 64 MiB sanitized-body LRU, so its memory use is observable.
- The derived `starting`/`ok`/`degraded`/`stale` status shown on `/status` and in the catalogue comes from these fields: a fetch counts as stale when it is older than twice the interval estimated from `EMAIL_FETCH_CRON` (2 hours when the expression cannot be estimated), and ingestion is degraded when the most recent fetch failed (whether or not IMAP IDLE is connected) or IMAP IDLE is enabled but disconnected.

`/api/status` only becomes reachable after `DATA_DIR` has been read and indexed, because the server loads the journal before it starts listening, so a successful probe never observes a half-built index. `lastSuccessfulFetchAt` stays `null` until the first fetch completes, which distinguishes "index ready, first fetch pending" from a completed first ingestion.
