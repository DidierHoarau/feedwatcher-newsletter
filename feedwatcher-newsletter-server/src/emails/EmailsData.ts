import * as fse from "fs-extra";
import path from "path";
import { StringDecoder } from "string_decoder";
import { OTelLogger } from "../OTelContext";
import {
  FeedIdentityGetFeedId,
  FeedIdentityGetGeneration,
  FeedIdentityGetTitle,
  FeedIdentityIsSenderIgnored,
} from "../feeds/FeedIdentity";
import {
  FeedSettingsGetForFeed,
  FeedSettingsGetGeneration,
  FeedSettingsGetReferencedFeedIds,
  FeedSettingsIsHidden,
  FeedSettingsResolveMergeTarget,
} from "../feeds/FeedSettings";
import { EmailItem } from "./EmailFetcher";
import {
  SanitizedBodyCacheEvict,
  SanitizedBodyCacheReset,
} from "./SanitizedBodyCache";
import { RssFeedDocumentCacheReset } from "./RssFeedDocumentCache";

const logger = OTelLogger().createModuleLogger("EmailsData");

export interface FeedSummary {
  feedId: string;
  title: string;
  senderName: string;
  senderEmail: string;
  itemCount: number;
  latestDate: string;
}

// Management view of a base feed: it also lists feeds hidden from readers and
// sources merged into another feed, so the management form is lossless.
export interface FeedManagementSummary extends FeedSummary {
  hidden: boolean;
  mergedInto?: string;
}

let retentionDays = 3;
let journalFilePath = "";
let legacyFilePath = "";

// Resume marker kept in memory: read once at init and updated write-through on
// every durable save, so the readiness probe resolves it without any FS I/O.
let uidState: EmailUidState = { uid: 0, uidvalidity: 0 };

// Storage shape observed at init, before legacy migration creates files: an
// empty data directory after startup is the symptom of a missing/unmounted
// persistent volume and is surfaced as a health signal.
let storageJournalExisted = false;
let storageLegacyJournalExisted = false;
let storageUidMarkerExisted = false;

// In-memory view of the journal, the single source of truth on disk. Built
// once from one pass at init, then updated write-through on every durable
// append and purge, so reads never touch the filesystem. The journal may hold
// several records per message; the LAST one is the current state.
let recordsByMessageId = new Map<string, EmailItem>();
let itemById = new Map<string, EmailItem>();
let recordCounts = new Map<string, number>();

// Derived, lazily rebuilt per feed: grouping is pure in-memory work and is
// invalidated by writes and by feed-identity or feed-settings changes.
interface FeedIndex {
  identityGeneration: number;
  settingsGeneration: number;
  itemsByFeedId: Map<string, EmailItem[]>;
  // Item id -> its feed and position in that feed's newest-first window, so
  // /view navigation is O(1) instead of a scan of every retained item.
  itemPositionById: Map<string, { feedId: string; index: number }>;
  summaries: FeedSummary[];
  managementSummaries: FeedManagementSummary[];
  lastModifiedByFeed: Map<string, number>;
  lastModifiedMs: number;
  tokenFeedIds: string[];
}

let feedIndex: FeedIndex | undefined;
let storeMutationAtMs = 0;
// A feed that lost items on purge gets a fresh Last-Modified even when its
// remaining content is older than the mutation.
let feedMutationAtMs = new Map<string, number>();
// Collision signatures already warned about: frequent index rebuilds must not
// repeat the same warning.
let loggedCollisions = new Set<string>();

// One JSON record per line, appended on each save: writes cost O(new items),
// never O(store). This keeps ingestion memory flat even when a whole mailbox
// backlog is re-ingested after a restart (a full read-modify-write of the
// store per batch OOMs a small container). The hourly purge compacts the
// journal back to one record per message.
const READ_CHUNK_BYTES = 1024 * 1024;

type LineHandler = (item: EmailItem) => void;

// Read one chunk and hand its complete lines to the handler. Returns the text
// carried over to the next chunk, or undefined at end of file.
function readJournalChunk(
  fd: number,
  chunk: Buffer,
  decoder: StringDecoder,
  carry: string,
  handleLine: LineHandler,
): string | undefined {
  const bytesRead = fse.readSync(fd, chunk, 0, READ_CHUNK_BYTES, null);
  if (bytesRead <= 0) {
    return undefined;
  }
  const text = carry + decoder.write(chunk.subarray(0, bytesRead));
  const lines = text.split("\n");
  const remaining = lines.pop() || "";
  for (const line of lines) {
    processJournalLine(line, handleLine);
  }
  return remaining;
}

function processJournalLine(line: string, handleLine: LineHandler): void {
  if (!line.trim()) return;
  try {
    const item = JSON.parse(line) as EmailItem;
    if (item && item.messageId) {
      handleLine(item);
    }
  } catch {
    // Skip a malformed/partial line rather than losing the store.
  }
}

// Walk the journal line by line without ever loading the file as one giant
// string, invoking the handler for every valid record. Used at startup and by
// the purge compaction; request paths never call it. I/O errors propagate: a
// partially read journal must never be mistaken for the real store.
function walkJournalLines(handleLine: LineHandler): void {
  if (!fse.existsSync(journalFilePath)) {
    return;
  }
  const fd = fse.openSync(journalFilePath, "r");
  try {
    const chunk = Buffer.alloc(READ_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let next: string | undefined;
    while (
      (next = readJournalChunk(fd, chunk, decoder, carry, handleLine)) !==
      undefined
    ) {
      carry = next;
    }
    carry += decoder.end();
    processJournalLine(carry, handleLine);
  } finally {
    fse.closeSync(fd);
  }
}

// Same walk, but yields to the event loop between chunks: the purge can then
// run without blocking request handling for the whole journal rewrite. Each
// blocking slice is bounded by one READ_CHUNK_BYTES read instead of the file.
async function walkJournalLinesAsync(handleLine: LineHandler): Promise<void> {
  if (!fse.existsSync(journalFilePath)) {
    return;
  }
  const fd = fse.openSync(journalFilePath, "r");
  try {
    const chunk = Buffer.alloc(READ_CHUNK_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    let next: string | undefined;
    while (
      (next = readJournalChunk(fd, chunk, decoder, carry, handleLine)) !==
      undefined
    ) {
      carry = next;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    carry += decoder.end();
    processJournalLine(carry, handleLine);
  } finally {
    fse.closeSync(fd);
  }
}

// One-time migration of the legacy single-JSON-array store (emails.json).
// The journal is appended and the legacy file is kept aside, renamed.
function migrateLegacyStore(): void {
  try {
    if (!fse.existsSync(legacyFilePath)) {
      return;
    }
    const records: EmailItem[] = fse.readJsonSync(legacyFilePath);
    if (records.length > 0) {
      fse.ensureDirSync(path.dirname(journalFilePath));
      const lines = records.map((item) => JSON.stringify(item)).join("\n");
      fse.appendFileSync(journalFilePath, lines + "\n");
    }
    fse.renameSync(legacyFilePath, `${legacyFilePath}.migrated`);
    logger.info(
      `Migrated legacy store ${legacyFilePath} (${records.length} email(s)) to ${journalFilePath}`,
    );
  } catch (err) {
    logger.error(
      `Failed to migrate legacy store ${legacyFilePath}`,
      err as Error,
    );
  }
}

function indexRecord(item: EmailItem): void {
  const previous = recordsByMessageId.get(item.messageId);
  if (previous && previous.id !== item.id) {
    itemById.delete(previous.id);
  }
  recordsByMessageId.set(item.messageId, item);
  itemById.set(item.id, item);
  recordCounts.set(item.messageId, (recordCounts.get(item.messageId) || 0) + 1);
}

export function EmailsDataInit(
  configuredRetentionDays: number,
  dataDir: string,
): void {
  EmailsDataSetRetentionDays(configuredRetentionDays);
  journalFilePath = path.join(dataDir, "emails.jsonl");
  legacyFilePath = path.join(dataDir, "emails.json");
  // Capture the on-disk state before the migration or the index write can
  // create files, so "fresh" really means "nothing was persisted before".
  storageJournalExisted = fse.existsSync(journalFilePath);
  storageLegacyJournalExisted = fse.existsSync(legacyFilePath);
  storageUidMarkerExisted =
    fse.existsSync(path.join(dataDir, "last-uid.json")) ||
    fse.existsSync(path.join(dataDir, "last-uid.txt"));
  migrateLegacyStore();
  recordsByMessageId = new Map();
  itemById = new Map();
  recordCounts = new Map();
  feedIndex = undefined;
  storeMutationAtMs = 0;
  feedMutationAtMs = new Map();
  loggedCollisions = new Set();
  SanitizedBodyCacheReset();
  RssFeedDocumentCacheReset();
  uidState = readUidStateFromDisk();
  let recordCount = 0;
  walkJournalLines((item) => {
    indexRecord(item);
    recordCount++;
  });
  // The index is the serving source of truth; an unreadable journal must fail
  // the boot instead of silently serving empty feeds.
  logger.info(
    `Email data file: ${journalFilePath} (${recordCount} record(s), ${recordsByMessageId.size} message(s) indexed)`,
  );
}

// Append the new items as journal lines. Only a durable append (fsync before
// close) counts as success: callers must not advance the UID marker otherwise,
// or a failed write would lose the emails permanently. The in-memory index is
// updated only after the append succeeded.
export function EmailItemsBatchSave(items: EmailItem[]): void {
  if (items.length === 0) return;
  try {
    fse.ensureDirSync(path.dirname(journalFilePath));
    const lines = items.map((item) => JSON.stringify(item)).join("\n");
    const fd = fse.openSync(journalFilePath, "a+");
    try {
      // Isolate a partial line left by a previous failed write: without a
      // leading newline the new records would be glued to the fragment.
      const size = fse.fstatSync(fd).size;
      if (size > 0) {
        const lastByte = Buffer.alloc(1);
        fse.readSync(fd, lastByte, 0, 1, size - 1);
        if (lastByte.toString("utf8") !== "\n") {
          fse.writeSync(fd, "\n");
        }
      }
      fse.writeSync(fd, lines + "\n");
      fse.fsyncSync(fd);
    } finally {
      fse.closeSync(fd);
    }
  } catch (err) {
    logger.error(`Failed to append to email journal`, err as Error);
    throw err;
  }
  for (const item of items) {
    indexRecord(item);
  }
  storeMutationAtMs = Date.now();
  for (const item of items) {
    if (!isUnknownSender(item)) {
      const feedId = FeedSettingsResolveMergeTarget(
        FeedIdentityGetFeedId(item.senderName, item.senderEmail),
      );
      feedMutationAtMs.set(feedId, Date.now());
    }
  }
  feedIndex = undefined;
}

// Sender-name-only grouping breaks down for senders without a From header;
// such emails are never listed as feeds.
function isUnknownSender(item: EmailItem): boolean {
  return (
    item.senderName === "Unknown" ||
    item.senderEmail === "unknown@unknown.com" ||
    !item.senderEmail
  );
}

// Sender-controlled dates never move an item forward in time: the effective
// received date is the earlier of the Date header and the local ingestion
// time. Journals written before this clamp are handled here without a rewrite.
function effectiveReceivedMs(item: EmailItem): number {
  const received = new Date(item.dateReceived).getTime();
  const created = new Date(item.dateCreated).getTime();
  const validReceived = Number.isFinite(received) ? received : undefined;
  const validCreated = Number.isFinite(created) ? created : undefined;
  if (validReceived !== undefined && validCreated !== undefined) {
    return Math.min(validReceived, validCreated);
  }
  return validReceived ?? validCreated ?? 0;
}

export function EmailItemGetEffectiveDateReceived(item: EmailItem): string {
  return new Date(effectiveReceivedMs(item)).toISOString();
}

function itemTimestampMs(item: EmailItem): number {
  return effectiveReceivedMs(item);
}

// Display label and grouping key of a sender identity. Distinct senders that
// derive the same feed id are reported once per index content.
function senderIdentity(item: EmailItem): string {
  return `${(item.senderName || "").trim().toLowerCase()}\u0000${(
    item.senderEmail || ""
  )
    .trim()
    .toLowerCase()}`;
}

function senderLabel(item: EmailItem): string {
  return `${item.senderName} <${item.senderEmail}>`;
}

function warnFeedIdCollisions(
  sendersByFeedId: Map<string, Map<string, string>>,
): void {
  for (const [feedId, senders] of sendersByFeedId) {
    if (senders.size < 2) continue;
    const signature = `${feedId}\u0001${[...senders.keys()].sort().join("\u0001")}`;
    if (loggedCollisions.has(signature)) continue;
    loggedCollisions.add(signature);
    const labels = [...senders.values()].sort();
    logger.warn(
      `Feed id "${feedId}" is shared by ${labels.length} distinct senders: ${labels.join(
        ", ",
      )}; if unintended, separate them with FEED_OVERRIDES or a feed-settings.json sender rule`,
    );
  }
}

function summaryTitle(feedId: string, latest: EmailItem): string {
  return (
    FeedSettingsGetForFeed(feedId)?.title ??
    FeedIdentityGetTitle(latest.senderName, latest.senderEmail)
  );
}

function sortSummaries<T extends FeedSummary>(summaries: T[]): T[] {
  return summaries.sort(
    (a, b) => a.title.localeCompare(b.title) || a.feedId.localeCompare(b.feedId),
  );
}

function buildFeedIndex(
  identityGeneration: number,
  settingsGeneration: number,
): FeedIndex {
  // First pass: group by base feed id (the identity-derived id). These groups
  // back the management view and the collision report even when the feed is
  // hidden or merged away.
  const baseItemsByFeedId = new Map<string, EmailItem[]>();
  const sendersByFeedId = new Map<string, Map<string, string>>();
  let lastModifiedMs = 0;
  for (const item of recordsByMessageId.values()) {
    const timestamp = itemTimestampMs(item);
    if (timestamp > lastModifiedMs) {
      lastModifiedMs = timestamp;
    }
    if (isUnknownSender(item)) continue;
    if (FeedIdentityIsSenderIgnored(item.senderName, item.senderEmail)) continue;
    const feedId = FeedIdentityGetFeedId(item.senderName, item.senderEmail);
    const items = baseItemsByFeedId.get(feedId);
    if (items) {
      items.push(item);
    } else {
      baseItemsByFeedId.set(feedId, [item]);
    }
    const senders = sendersByFeedId.get(feedId);
    if (senders) {
      senders.set(senderIdentity(item), senderLabel(item));
    } else {
      sendersByFeedId.set(
        feedId,
        new Map([[senderIdentity(item), senderLabel(item)]]),
      );
    }
  }
  warnFeedIdCollisions(sendersByFeedId);

  const managementSummaries: FeedManagementSummary[] = [];
  for (const [feedId, items] of baseItemsByFeedId) {
    items.sort((a, b) => effectiveReceivedMs(b) - effectiveReceivedMs(a));
    const latest = items[0];
    managementSummaries.push({
      feedId,
      title: summaryTitle(feedId, latest),
      senderName: latest.senderName,
      senderEmail: latest.senderEmail,
      itemCount: items.length,
      latestDate: EmailItemGetEffectiveDateReceived(latest),
      hidden: FeedSettingsIsHidden(feedId),
      mergedInto: FeedSettingsGetForFeed(feedId)?.mergeInto,
    });
  }
  sortSummaries(managementSummaries);

  // Second pass: resolve merges and hidden feeds into the visible final groups.
  const itemsByFeedId = new Map<string, EmailItem[]>();
  const lastModifiedByFeed = new Map<string, number>();
  for (const [baseFeedId, items] of baseItemsByFeedId) {
    if (FeedSettingsIsHidden(baseFeedId)) continue;
    const finalFeedId = FeedSettingsResolveMergeTarget(baseFeedId);
    // A hidden final target makes the whole group invisible, including a
    // source that merges into it.
    if (FeedSettingsIsHidden(finalFeedId)) continue;
    const targetItems = itemsByFeedId.get(finalFeedId);
    if (targetItems) {
      targetItems.push(...items);
    } else {
      itemsByFeedId.set(finalFeedId, items.slice());
    }
    const baseLastModified = items.reduce(
      (max, item) => Math.max(max, itemTimestampMs(item)),
      0,
    );
    const previous = lastModifiedByFeed.get(finalFeedId) || 0;
    if (baseLastModified > previous) {
      lastModifiedByFeed.set(finalFeedId, baseLastModified);
    }
  }

  const summaries: FeedSummary[] = [];
  const itemPositionById = new Map<
    string,
    { feedId: string; index: number }
  >();
  for (const [feedId, items] of itemsByFeedId) {
    items.sort((a, b) => effectiveReceivedMs(b) - effectiveReceivedMs(a));
    items.forEach((item, index) => itemPositionById.set(item.id, { feedId, index }));
    const latest = items[0];
    summaries.push({
      feedId,
      title: summaryTitle(feedId, latest),
      senderName: latest.senderName,
      senderEmail: latest.senderEmail,
      itemCount: items.length,
      latestDate: EmailItemGetEffectiveDateReceived(latest),
    });
  }
  sortSummaries(summaries);

  // Preserve tokens of feeds that still exist in any form: base (hidden or
  // merged sources), final visible targets, and ids only referenced by the
  // settings file (orphans and merge targets without items).
  const tokenIds = new Set<string>([
    ...baseItemsByFeedId.keys(),
    ...itemsByFeedId.keys(),
    ...FeedSettingsGetReferencedFeedIds(),
  ]);

  return {
    identityGeneration,
    settingsGeneration,
    itemsByFeedId,
    itemPositionById,
    summaries,
    managementSummaries,
    lastModifiedByFeed,
    lastModifiedMs,
    tokenFeedIds: [...tokenIds].sort(),
  };
}

function ensureFeedIndex(): FeedIndex {
  const identityGeneration = FeedIdentityGetGeneration();
  const settingsGeneration = FeedSettingsGetGeneration();
  if (
    feedIndex &&
    feedIndex.identityGeneration === identityGeneration &&
    feedIndex.settingsGeneration === settingsGeneration
  ) {
    return feedIndex;
  }
  // A settings change can fix or introduce a collision: let the warning fire
  // again. Identity re-inits keep their memo so frequent rebuilds stay quiet.
  if (feedIndex && feedIndex.settingsGeneration !== settingsGeneration) {
    loggedCollisions = new Set();
  }
  const previous = feedIndex;
  feedIndex = buildFeedIndex(identityGeneration, settingsGeneration);
  if (previous) {
    // A configuration reload can change grouping without a write: move both
    // validator timestamps so cached responses are revalidated.
    const now = Date.now();
    storeMutationAtMs = Math.max(storeMutationAtMs, now);
    for (const feedId of feedIndex.itemsByFeedId.keys()) {
      feedMutationAtMs.set(feedId, now);
    }
  }
  return feedIndex;
}

// One summary per visible final feed: hidden feeds and merged sources are
// omitted, merged sources' items are counted in the target.
export function EmailFeedsListAll(): FeedSummary[] {
  return ensureFeedIndex().summaries.map((summary) => ({ ...summary }));
}

// Every base feed, including hidden feeds and merged sources, for /manage.
export function EmailFeedsListAllForManagement(): FeedManagementSummary[] {
  return ensureFeedIndex().managementSummaries.map((summary) => ({
    ...summary,
  }));
}

// Feed ids whose tokens must be preserved: all base and final feeds plus ids
// only referenced by feed-settings.json.
export function EmailFeedIdsListAllForTokens(): string[] {
  return ensureFeedIndex().tokenFeedIds.slice();
}

export function EmailItemsListById(id: string): EmailItem[] {
  const items = ensureFeedIndex().itemsByFeedId.get(id);
  return items ? items.slice() : [];
}

// Number of retained items in a visible feed, without copying the array.
export function EmailItemsCountById(id: string): number {
  return ensureFeedIndex().itemsByFeedId.get(id)?.length ?? 0;
}

// Newest `limit` items of a feed (limit <= 0 means "all"). Served cost tracks
// the requested window instead of the retained feed size.
export function EmailItemsListByIdWindow(id: string, limit: number): EmailItem[] {
  const items = ensureFeedIndex().itemsByFeedId.get(id);
  if (!items) {
    return [];
  }
  if (limit <= 0) {
    return items.slice();
  }
  return items.slice(0, limit);
}

// A page of a feed's newest-first items, for the paginated archive.
export function EmailItemsListByIdRange(
  id: string,
  offset: number,
  limit: number,
): EmailItem[] {
  const items = ensureFeedIndex().itemsByFeedId.get(id);
  if (!items) {
    return [];
  }
  const start = Math.min(Math.max(0, offset), items.length);
  return items.slice(start, start + Math.max(0, limit));
}

// Newer/older neighbours of one item inside a visible feed, O(1) through the
// position map. Undefined when the item is not part of that feed.
export function EmailItemsNeighboursById(
  feedId: string,
  itemId: string,
): { previous?: EmailItem; next?: EmailItem } | undefined {
  const index = ensureFeedIndex();
  const position = index.itemPositionById.get(itemId);
  if (!position || position.feedId !== feedId) {
    return undefined;
  }
  const items = index.itemsByFeedId.get(feedId);
  if (!items) {
    return undefined;
  }
  return {
    previous: position.index > 0 ? items[position.index - 1] : undefined,
    next:
      position.index + 1 < items.length
        ? items[position.index + 1]
        : undefined,
  };
}

// Look up one email by its item id (uuid) for the /view/:emailId pages.
// Item ids only resolve for the current record of a message: a re-saved
// message supersedes the permalink of its earlier record.
export function EmailItemGetById(id: string): EmailItem | undefined {
  const item = itemById.get(id);
  if (!item || FeedIdentityIsSenderIgnored(item.senderName, item.senderEmail)) {
    return undefined;
  }
  return item;
}

function lastModifiedOf(contentTimestampMs: number, mutationAtMs: number): number {
  return Math.min(Date.now(), Math.max(contentTimestampMs, mutationAtMs));
}

// Strong validator time for the whole store: latest content timestamp combined
// with the last successful mutation, never in the future.
export function EmailsDataGetLastModified(): number {
  if (recordsByMessageId.size === 0) {
    return 0;
  }
  return lastModifiedOf(ensureFeedIndex().lastModifiedMs, storeMutationAtMs);
}

export function EmailsDataGetFeedLastModified(feedId: string): number {
  const index = ensureFeedIndex();
  const items = index.itemsByFeedId.get(feedId);
  if (!items || items.length === 0) {
    return 0;
  }
  return lastModifiedOf(
    index.lastModifiedByFeed.get(feedId) || 0,
    feedMutationAtMs.get(feedId) || 0,
  );
}

// Compaction: keep only the last record of each non-expired message, in one
// streaming pass — expired message ids are computed from the in-memory index,
// so the journal is read only to write the compacted copy. The rewrite yields
// to the event loop between 1 MiB chunks, so request handling is not stalled
// for the whole journal. Any read or write error aborts the purge without
// touching the journal: rewriting it from a partial read would truncate data.
export async function EmailsDataPurgeExpired(): Promise<void> {
  const startedAt = Date.now();
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const expired = new Set<string>();
  for (const [messageId, item] of recordsByMessageId) {
    // Retention runs from local ingestion time: a sender-controlled Date
    // header can neither purge an email early nor keep it forever. A record
    // without a parsable ingestion time cannot be aged out safely, so it is
    // treated as expired instead of being retained indefinitely.
    const createdAt = new Date(item.dateCreated).getTime();
    if (!Number.isFinite(createdAt) || createdAt < cutoff) {
      expired.add(messageId);
    }
  }
  if (expired.size === 0) {
    return;
  }
  const expiredItemIds: string[] = [];
  const affectedFeedIds = new Set<string>();
  for (const messageId of expired) {
    const item = recordsByMessageId.get(messageId);
    if (!item) continue;
    expiredItemIds.push(item.id);
    if (!isUnknownSender(item)) {
      affectedFeedIds.add(
        FeedSettingsResolveMergeTarget(
          FeedIdentityGetFeedId(item.senderName, item.senderEmail),
        ),
      );
    }
  }
  let tmpPath = "";
  try {
    tmpPath = `${journalFilePath}.tmp`;
    fse.ensureDirSync(path.dirname(journalFilePath));
    // Records actually written to the compacted file, per message: a
    // surviving message that had several journal records now has a single
    // rewritten line, so these counts must replace the pre-compaction ones.
    const compactedCounts = new Map<string, number>();
    const out = fse.openSync(tmpPath, "w");
    try {
      const seenOrdinals = new Map<string, number>();
      await walkJournalLinesAsync((item) => {
        const ordinal = (seenOrdinals.get(item.messageId) || 0) + 1;
        seenOrdinals.set(item.messageId, ordinal);
        const knownCount = recordCounts.get(item.messageId);
        // Only the last record of a message is written; records of unknown
        // messages (journal edited outside the process) are kept defensively.
        if (knownCount === undefined || ordinal === knownCount) {
          if (!expired.has(item.messageId)) {
            fse.writeSync(out, JSON.stringify(item) + "\n");
            compactedCounts.set(
              item.messageId,
              (compactedCounts.get(item.messageId) || 0) + 1,
            );
          }
        }
      });
      fse.fsyncSync(out);
    } finally {
      fse.closeSync(out);
    }
    fse.renameSync(tmpPath, journalFilePath);
    tmpPath = "";
    // The rewritten file holds exactly the counts captured above; expired
    // messages were never written, so they are absent. Without this rebuild a
    // message that had several records keeps its old count while the file
    // holds one line, and the next purge would drop it entirely.
    recordCounts = compactedCounts;
    for (const messageId of expired) {
      recordsByMessageId.delete(messageId);
    }
    for (const id of expiredItemIds) {
      itemById.delete(id);
    }
    const now = Date.now();
    storeMutationAtMs = now;
    for (const feedId of affectedFeedIds) {
      feedMutationAtMs.set(feedId, now);
    }
    feedIndex = undefined;
    SanitizedBodyCacheEvict(expiredItemIds);
    logger.info(
      `Purged ${expired.size} expired email(s) older than ${retentionDays} day(s) in ${Date.now() - startedAt}ms`,
    );
  } catch (err) {
    if (tmpPath) {
      try {
        fse.unlinkSync(tmpPath);
      } catch {
        // The temp file may not exist; nothing to clean up.
      }
    }
    logger.error(
      `Purge aborted, email journal left untouched`,
      err as Error,
    );
  }
}

// ---------------------------------------------------------------------------
// Incremental IMAP UID tracking — persist the last processed UID together with
// the mailbox UIDVALIDITY it belongs to. IMAP UIDs are only meaningful for a
// given UIDVALIDITY: when a mailbox is recreated or migrated, UIDs restart at
// a lower value and a stale marker would silently stop ingestion.
// ---------------------------------------------------------------------------

export interface EmailUidState {
  uid: number;
  uidvalidity: number;
}

function getUidStateFilePath(): string {
  return path.join(path.dirname(journalFilePath), "last-uid.json");
}

function readUidStateFromDisk(): EmailUidState {
  const jsonPath = getUidStateFilePath();
  try {
    if (fse.existsSync(jsonPath)) {
      const state = fse.readJsonSync(jsonPath) as Partial<EmailUidState>;
      const uid = Number(state?.uid);
      const uidvalidity = Number(state?.uidvalidity);
      if (Number.isFinite(uid) && Number.isFinite(uidvalidity)) {
        return { uid, uidvalidity };
      }
      logger.error(`Invalid last UID state in ${jsonPath}: ${JSON.stringify(state)}`);
      return { uid: 0, uidvalidity: 0 };
    }
    // Legacy marker: keep the UID, UIDVALIDITY is unknown (0) and adopted
    // from the mailbox on the next fetch. The legacy file is left untouched
    // so a rollback to the previous version still resumes correctly.
    const legacyPath = path.join(path.dirname(journalFilePath), "last-uid.txt");
    if (fse.existsSync(legacyPath)) {
      const uid = parseInt(fse.readFileSync(legacyPath, "utf8").trim(), 10);
      if (Number.isFinite(uid)) {
        return { uid, uidvalidity: 0 };
      }
    }
  } catch (err) {
    logger.error(`Failed to read last UID state from ${jsonPath}`, err as Error);
  }
  // A full re-scan is safe: message-id deduplication keeps re-saved items
  // from duplicating.
  return { uid: 0, uidvalidity: 0 };
}

// Pure in-memory read: the marker is loaded once at init and updated on every
// durable save, so callers such as the /api/status probe never touch the disk.
export function EmailDataGetUidState(): EmailUidState {
  return { ...uidState };
}

export function EmailDataSetUidState(uid: number, uidvalidity: number): void {
  const jsonPath = getUidStateFilePath();
  const tmpPath = `${jsonPath}.tmp`;
  try {
    fse.ensureDirSync(path.dirname(jsonPath));
    const fd = fse.openSync(tmpPath, "w");
    try {
      fse.writeSync(fd, JSON.stringify({ uid, uidvalidity }));
      fse.fsyncSync(fd);
    } finally {
      fse.closeSync(fd);
    }
    fse.renameSync(tmpPath, jsonPath);
    // Only a durable rename updates the cache: a failed write must not make
    // the probe report a marker that will not survive a restart.
    uidState = { uid, uidvalidity };
  } catch (err) {
    try {
      fse.unlinkSync(tmpPath);
    } catch {
      // The temp file may not exist; nothing to clean up.
    }
    logger.error(`Failed to save last UID state to ${jsonPath}`, err as Error);
    throw err;
  }
}

export function EmailsDataSetRetentionDays(days: number): void {
  if (!Number.isFinite(days) || days <= 0) {
    logger.warn(`Ignoring invalid EMAIL_RETENTION_DAYS value: ${days}`);
    return;
  }
  retentionDays = days;
  logger.info(`Email retention configured to ${retentionDays} day(s)`);
}

// Existing message-IDs, from the index: the fetch deduplication check must not
// re-read the journal on every run.
export function EmailItemsGetExistingIds(): Set<string> {
  return new Set(recordsByMessageId.keys());
}

// Number of indexed emails (one per unique message id), for the status probe.
export function EmailsDataGetRecordCount(): number {
  return recordsByMessageId.size;
}

export interface EmailsDataStorageState {
  journalExisted: boolean;
  legacyJournalExisted: boolean;
  uidMarkerExisted: boolean;
  freshDataDirectory: boolean;
}

// A data directory without journal, legacy store or UID marker was empty at
// startup: either a first deployment or a lost volume mount, which the status
// page surfaces instead of leaving the owner to infer it from the logs.
export function EmailsDataGetStorageState(): EmailsDataStorageState {
  return {
    journalExisted: storageJournalExisted,
    legacyJournalExisted: storageLegacyJournalExisted,
    uidMarkerExisted: storageUidMarkerExisted,
    freshDataDirectory: !(
      storageJournalExisted ||
      storageLegacyJournalExisted ||
      storageUidMarkerExisted
    ),
  };
}
