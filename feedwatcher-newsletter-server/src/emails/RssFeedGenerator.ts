import RSS from "rss";
import { Span } from "@opentelemetry/api";
import { OTelTracer } from "../OTelContext";
import { FeedIdentityGetFeedUrlId, FeedIdentityGetTitle } from "../feeds/FeedIdentity";
import { FeedSettingsGetForFeed } from "../feeds/FeedSettings";
import { EmailItemsListByIdWindow, EmailsDataGetFeedLastModified, EmailItemGetEffectiveDateReceived } from "./EmailsData";
import { SanitizedBodyCacheGet } from "./SanitizedBodyCache";

const FEED_TTL_MINUTES = 60;

// content:encoded is wrapped in CDATA by the rss/xml serializer, where a literal
// `]]>` would close the section early and break the feed. `&#62;` is an HTML text
// entity, so a reader's HTML renderer still shows `>` while the XML stays valid.
function escapeCdataTerminator(value: string): string {
  return value.replace(/]]>/g, "]]&#62;");
}

export function RssFeedGeneratorBuildFeedById(
  context: Span,
  id: string,
  baseUrl: string,
  stripTrackingPixels = true,
  blockRemoteImages = false,
  maxItems = 0,
  lastModifiedMs?: number,
): string | undefined {
  const span = OTelTracer().startSpan("RssFeedGeneratorBuildFeedById", context);
  try {
    // Bounded accessor: only the newest `maxItems` items (all when 0) are
    // copied/serialized, so the build cost tracks the served window.
    const emails = EmailItemsListByIdWindow(id, maxItems);
    // An unknown (or ignored) feed has no emails: do not advertise it or create
    // a token for it.
    if (emails.length === 0) {
      return undefined;
    }
    const senderName = emails[0].senderName;
    const senderEmail = emails[0].senderEmail;
    // A per-feed title (feed-settings.json) names the final feed, including a
    // merged target; otherwise the identity title applies.
    const title =
      FeedSettingsGetForFeed(id)?.title ??
      FeedIdentityGetTitle(senderName, senderEmail);
    const feedUrlId = FeedIdentityGetFeedUrlId(id);

    const feed = new RSS({
      title,
      description: `Newsletter emails from ${title}`,
      feed_url: `${baseUrl}/rss/${feedUrlId}`,
      site_url: baseUrl,
      language: "en",
      ttl: FEED_TTL_MINUTES,
      custom_namespaces: {
        newsletter: "https://github.com/DidierHoarau/feedwatcher-newsletter/ns/1.0",
      },
    });

    // Items are already newest-first, so the bounded window is exactly the
    // served head. The archive and retention remain the complete record.
    for (const email of emails) {
      const sanitizedBody = SanitizedBodyCacheGet(
        email,
        stripTrackingPixels,
        blockRemoteImages,
      );
      feed.item({
        title: email.subject,
        description: sanitizedBody.summary,
        url: `${baseUrl}/view/${email.id}`,
        guid: email.id,
        // The item date uses the clamped effective date: a future Date header
        // must not surface as a future <pubDate>. newsletter:dateReceived keeps
        // the stored value for provenance.
        date: EmailItemGetEffectiveDateReceived(email),
        custom_elements: [
          { "content:encoded": { _cdata: escapeCdataTerminator(sanitizedBody.html) } },
          { "newsletter:messageId": email.messageId },
          { "newsletter:senderName": email.senderName },
          { "newsletter:senderEmail": email.senderEmail },
          { "newsletter:dateReceived": email.dateReceived },
          { "newsletter:dateCreated": email.dateCreated },
        ],
      });
    }

    // rss stamps <lastBuildDate> with the wall clock on every build, which would
    // change the document (and its ETag) on every request. Use the feed's
    // content/mutation timestamp so unchanged data yields an identical document.
    const xml = feed.xml({ indent: true });
    // When the caller already resolved the validators (cache path), reuse that
    // timestamp so the document matches its cache key.
    const lastBuildDate = new Date(
      lastModifiedMs ?? EmailsDataGetFeedLastModified(id),
    ).toUTCString();
    return xml.replace(
      /<lastBuildDate>[^<]*<\/lastBuildDate>/,
      `<lastBuildDate>${lastBuildDate}</lastBuildDate>`,
    );
  } finally {
    span.end();
  }
}
