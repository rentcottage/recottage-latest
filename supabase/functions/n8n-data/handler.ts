// n8n-data — the only endpoint the n8n Cloud automations may call.
//
// WHAT IT IS FOR
// Phase 1 of the marketing automation: a weekly report and social-media posts.
// Both are built from LISTING data and aggregates, which the public website
// already shows. Guest and host contact data is out of scope for this
// function — not "filtered out", but never selected in the first place.
//
// Phase 2 adds automated Instagram Reels. The video is rendered by a GitHub
// Actions job in a separate private repo, which holds NO Supabase credential:
// it receives one single-use signed upload URL per run and PUTs the MP4 to it.
// `reel-upload-url` mints that URL for a path this function chooses, and
// `reel-cleanup` deletes reels older than three days. Both touch exactly one
// bucket (social-videos) under exactly one prefix (reels/).
//
// Phase 3 adds `available-weekend`: the cottages that are still free for the
// coming Saturday-to-Monday stay, so the weekly posts can advertise dates a
// guest can actually book. Availability is not decided here — every candidate
// is checked against get_unavailable_ranges, the database function the public
// property page already uses.
//
// SECURITY
// - n8n holds NO database credential and NOT the service-role key: it sends an
//   HTTP secret and gets shaped JSON back. The service-role client stays inside
//   Supabase (index.ts wires it in).
// - The secret is read from the `x-n8n-secret` header ONLY. A secret in the
//   body is ignored, because bodies land in logs and proxies far more often
//   than headers do.
// - Comparison is SHA-256 + constant time (_shared/adminAuth.ts), with no
//   length check and no early return; an unset N8N_DATA_SECRET denies
//   everything; every failure gets the same generic 401.
// - Failed attempts are throttled at 10 per client per 15 minutes → 429, using
//   the same admin_auth_failures table but under a SEPARATE KEY NAMESPACE.
//   See clientBucket() for why that matters.
// - Five actions exist, all on an explicit whitelist. The three that read data
//   read purpose-built PII-free sources only: marketing_weekly_stats
//   (aggregates), public_properties (the same view the public site reads) and
//   the get_unavailable_ranges RPC (the same one the property page calls, which
//   returns dates and nothing else). No base table is ever queried here. The
//   two reel actions read nothing but a listing id and touch nothing but the
//   social-videos bucket.
// - The listing description is never returned as written: short_description
//   strips e-mails, phones, URLs, domains and @handles from it first.
// - Database errors are never echoed; the caller gets a generic 500.
//
// No Deno globals and no network imports, so it unit-tests with `node --test`
// (handler.test.ts).
import { isThrottled, passwordMatches, recordFailure, sha256Hex } from '../_shared/adminAuth.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any;
  /**
   * Read-only RPC. `available-weekend` is the only caller and
   * AVAILABILITY_RPC the only function name it ever passes — see
   * listingIsFree(). Optional so that the three actions that never call an RPC
   * keep working with a client that does not expose one.
   */
  rpc?: (
    fn: string,
    args: Row,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) => Promise<{ data: unknown; error: any }>;
};

/**
 * The slice of the service-role Storage client the reel actions use. Narrowed
 * to four methods so the fake in handler.test.ts is the whole surface: nothing
 * here can reach a bucket or a method this type does not name.
 */
export interface StorageBucket {
  createSignedUploadUrl: (path: string) => Promise<{
    data: { signedUrl: string; token?: string; path?: string } | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    error: any;
  }>;
  getPublicUrl: (path: string) => { data: { publicUrl: string } };
  list: (prefix: string, options: { limit: number; offset: number }) => Promise<{
    data: Row[] | null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    error: any;
  }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  remove: (paths: string[]) => Promise<{ data: Row[] | null; error: any }>;
}
export type Storage = { from: (bucket: string) => StorageBucket };

export interface N8nDataDeps {
  /** Service-role Supabase client. Never leaves this function. */
  db: Db;
  /** Service-role Storage client, for the two reel actions only. */
  storage?: Storage;
  /** Server-side N8N_DATA_SECRET. Empty/undefined denies every request. */
  secret: string | undefined;
  /** Diagnostics: action names and counts only, never payloads. */
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
  /** Injectable clock, so the rotation and generated_at are testable. */
  now?: () => Date;
  /**
   * Injectable randomness for the reel object name. The caller never gets to
   * influence it — see reelPath(). Only handler.test.ts ever passes one.
   */
  randomId?: () => string;
}

export const FUNCTION_NAME = 'n8n-data';
export const STATS_VIEW = 'marketing_weekly_stats';
export const LISTINGS_VIEW = 'public_properties';
export const SITE_ORIGIN = 'https://rentcottage.ge';

/** Ceiling on how many listings one social call may take. */
export const MAX_LISTINGS = 10;

// ── The coming weekend ───────────────────────────────────────────────────────
//
// `available-weekend` answers one question: which approved cottages are still
// free for the next Saturday–Monday stay? Two nights, Saturday and Sunday.
//
// THE RULE, stated once. check_in is the FIRST Saturday STRICTLY AFTER today in
// Asia/Tbilisi; check_out is that Saturday + 2 days. So Monday..Friday point at
// the Saturday of the week that is coming, and Saturday and Sunday both point
// at the NEXT weekend, never the one they are standing in: on Saturday the
// Saturday night has already begun, and on Sunday it is gone, so neither is a
// weekend anyone can still be sold. That is the whole of it — there is no
// cutoff hour and no partial weekend.
//
// Asia/Tbilisi is the site's calendar (get_unavailable_ranges uses it for
// "today"), so the day boundary is read through Intl rather than assumed to be
// UTC+4: a caller in any region gets the same weekend the site would show.

export const TBILISI_TZ = 'Asia/Tbilisi';
/** Saturday and Sunday nights. Saturday is epoch day 2 (1970-01-01 = Thursday). */
export const WEEKEND_NIGHTS = 2;
const SATURDAY_EPOCH_MOD = 2;
/** available-weekend returns five listings unless asked for another number. */
export const DEFAULT_WEEKEND_COUNT = 5;

/** Today's calendar date in Asia/Tbilisi, as 'YYYY-MM-DD'. */
export function tbilisiDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TBILISI_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

/** 'YYYY-MM-DD' → days since 1970-01-01. Pure calendar arithmetic, no zone. */
export function epochDay(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

/** Days since 1970-01-01 → 'YYYY-MM-DD'. */
export function isoFromEpochDay(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The stay this action offers: the next Saturday strictly after today in
 * Asia/Tbilisi, for WEEKEND_NIGHTS nights. See the rule above.
 */
export function comingWeekend(now: Date): { check_in: string; check_out: string; nights: number } {
  const today = epochDay(tbilisiDate(now));
  const ahead = ((SATURDAY_EPOCH_MOD - (today % 7)) + 7) % 7 || 7;
  const saturday = today + ahead;
  return {
    check_in: isoFromEpochDay(saturday),
    check_out: isoFromEpochDay(saturday + WEEKEND_NIGHTS),
    nights: WEEKEND_NIGHTS,
  };
}

// ── Availability ─────────────────────────────────────────────────────────────
//
// The source of truth is the database: `get_unavailable_ranges(p_property_id)`
// is the same SECURITY DEFINER function the public property page calls. It
// already decides WHAT occupies a property — confirmed, pending and
// pending_host_approval bookings, pending_payment holds younger than twenty
// minutes (an expired hold never blocks), host blocks and imported OTA blocks —
// and it returns nothing at all for a property that is not approved. None of
// that is decided here, and none of it is re-derived from base tables: this
// function never reads bookings, blocked_dates or ical_blocked_dates, and could
// not, since the SOURCES test pins the tables it may touch.
//
// What is left is the comparison, and its two conventions are the migration's,
// mirrored from src/lib/availability.ts which the property page uses:
//
//   'blocked'  end_date INCLUSIVE  → conflict when start_date <= check_out
//                                    and end_date >= check_in
//   'booked'   end_date EXCLUSIVE  → conflict when check_in < end_date
//                                    and check_out > start_date
//
// It is four lines rather than an import because src/ is outside the bundle
// the Supabase deploy builds from this directory. So the copy is not trusted:
// handler.test.ts imports the page's module and asserts the two agree on an
// exhaustive matrix of ranges against this weekend, which fails the moment the
// site's rule and this one part company.

export type UnavailableKind = 'booked' | 'blocked';

export interface UnavailableRange {
  start_date: string;
  end_date: string;
  source_kind: UnavailableKind;
}

/** The RPC the site uses. The only function name this handler ever calls. */
export const AVAILABILITY_RPC = 'get_unavailable_ranges';

/** Keeps only well-formed rows from the RPC response. */
export function parseUnavailableRanges(data: unknown): UnavailableRange[] {
  if (!Array.isArray(data)) return [];
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  return data.filter((r): r is UnavailableRange =>
    Boolean(r) && typeof r === 'object'
    && iso.test(String((r as UnavailableRange).start_date))
    && iso.test(String((r as UnavailableRange).end_date))
    && ((r as UnavailableRange).source_kind === 'booked' || (r as UnavailableRange).source_kind === 'blocked'));
}

export function rangeConflictsWithStay(range: UnavailableRange, checkIn: string, checkOut: string): boolean {
  if (range.source_kind === 'booked') {
    return checkIn < range.end_date && checkOut > range.start_date;
  }
  return !(checkOut < range.start_date || checkIn > range.end_date);
}

export function isStayUnavailable(ranges: UnavailableRange[], checkIn: string, checkOut: string): boolean {
  if (!checkIn || !checkOut) return false;
  return ranges.some((r) => rangeConflictsWithStay(r, checkIn, checkOut));
}

/**
 * How many availability probes run at once. The catalogue is around a hundred
 * listings and each probe is one indexed RPC, so this is about not opening a
 * hundred simultaneous connections, not about speed.
 */
export const AVAILABILITY_CONCURRENCY = 8;
/**
 * A ceiling on probes per request, so this action's cost stays bounded however
 * large the catalogue grows. Reached only by a catalogue far bigger than
 * today's; when it is, the response says so (`checked` < `candidates`).
 */
export const MAX_AVAILABILITY_CHECKS = 300;

// ── Reels ────────────────────────────────────────────────────────────────────
//
// Phase 2: two Instagram Reels a week, rendered by a GitHub Actions job in a
// separate private repo. GitHub never holds a Supabase key — it is handed one
// single-use signed upload URL per run and PUTs the finished MP4 to it.
//
// The whole security argument rests on the PATH being chosen here:
// `reel-upload-url` takes a listing id and nothing else, and the signed URL it
// mints is scoped by Storage to that one object name. A caller (n8n, or
// anything that got hold of the n8n secret) cannot ask for a path, cannot
// overwrite an existing object, and cannot reach another bucket.

export const REELS_BUCKET = 'social-videos';
/** Every reel lives directly under this prefix. Nothing else is ever deleted. */
export const REELS_PREFIX = 'reels';
/** Supabase mints signed upload URLs with a two-hour life. Documented, not set. */
export const UPLOAD_URL_TTL_SECONDS = 7200;
/** A reel is published within minutes; after three days it is litter. */
export const REEL_RETENTION_DAYS = 3;
/** Objects examined per cleanup run: 20 pages of 100. */
export const CLEANUP_PAGE_SIZE = 100;
export const CLEANUP_MAX_PAGES = 20;
/** Storage takes a bounded list of names per delete call. */
export const CLEANUP_DELETE_BATCH = 100;

/**
 * The object name a reel may have: one flat segment of safe characters ending
 * in .mp4. This is both what reelPath() produces and what reel-cleanup will
 * agree to delete, so a name that somehow arrived by another route — a slash,
 * a "..", a leading dot — is never passed to remove().
 */
export const REEL_NAME_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9]{8,32}\.mp4$/;

/**
 * Instagram copies of listing photos, centre-cropped to a ratio Instagram's
 * feed accepts (4:5 to 1.91:1). Same bucket, same discipline as the reels:
 * `ig-image-upload-url` mints one single-use signed upload URL for a path
 * chosen HERE (`ig-crops/<UTC date>-<random>.jpg`, nothing from the request),
 * and `reel-cleanup` deletes them after IG_IMAGE_RETENTION_DAYS. Instagram
 * copies the image when the post is made, so a day later it is litter.
 */
export const IG_IMAGES_PREFIX = 'ig-crops';
export const IG_IMAGE_RETENTION_DAYS = 2;
export const IG_IMAGE_NAME_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9]{8,32}\.jpg$/;

/**
 * What reel-cleanup sweeps: exactly these prefixes, each with the one name
 * shape and retention that belongs to it. A .jpg under reels/ or an .mp4
 * under ig-crops/ matches neither rule and is never deleted.
 */
export const CLEANUP_RULES = [
  { prefix: REELS_PREFIX, nameRe: REEL_NAME_RE, retentionDays: REEL_RETENTION_DAYS },
  { prefix: IG_IMAGES_PREFIX, nameRe: IG_IMAGE_NAME_RE, retentionDays: IG_IMAGE_RETENTION_DAYS },
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Exactly the listing columns a social post needs. This list is the second
 * security boundary (public_properties is the first): host_last_name does not
 * exist in the view at all, and host_last_initial is as much of a name as any
 * response here may carry — the same "First L." the public site shows.
 */
export const LISTING_COLUMNS =
  'id, title, location, property_type, price_per_night, max_guests, bedrooms, bathrooms, description, ' +
  'categories, cover_photo_url, photo_urls, host_first_name, host_last_initial, created_at, amenities';

/** Hard ceiling on short_description, "…" included (UTF-16 code units). */
export const SHORT_DESCRIPTION_MAX = 200;

/** Aggregate columns, mirroring marketing_weekly_stats. */
export const STATS_COLUMNS =
  'approved_listings, new_listings_7d, new_listings_30d, distinct_regions, listings_by_region, ' +
  'listings_by_category, price_min, price_avg, price_max, bookings_7d, bookings_30d, bookings_90d, ' +
  'confirmed_bookings_all_time, avg_booking_value';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/**
 * The throttle bucket for one n8n client.
 *
 * WHY THIS IS NAMESPACED. _shared/adminAuth.ts counts failures by `ip_hash`
 * alone — the budget is per client address and is shared by every function
 * that uses it. Two ways that could bite here:
 *   1. a caller with no x-forwarded-for falls into the shared constant bucket
 *      (sha256('unknown')), so a misconfigured n8n workflow retrying without
 *      that header could burn the budget that the admin panel's own
 *      no-header requests land in, and 429 the owner out of their admin;
 *   2. n8n Cloud runs on shared egress addresses, so in principle another
 *      tenant's address could collide with something else we throttle.
 * Hashing a namespaced preimage gives n8n a provably disjoint set of buckets
 * (different input → different digest) while leaving _shared/adminAuth.ts and
 * the three admin functions completely untouched. n8n can only ever throttle
 * n8n, and the admin can only ever throttle the admin.
 */
export async function clientBucket(req: Request): Promise<string> {
  const xff = req.headers.get('x-forwarded-for') ?? '';
  const first = xff.split(',')[0]?.trim() ?? '';
  return await sha256Hex(`${FUNCTION_NAME}:${first || 'unknown'}`);
}

/** The secret as this function accepts it: header only. */
export function providedSecret(req: Request): string {
  return req.headers.get('x-n8n-secret') ?? '';
}

/**
 * Deterministic per-day rotation.
 *
 * The catalogue is small (~100 listings) and a social workflow runs on a
 * schedule, so the selection must (a) differ from day to day, or the same
 * cottages get posted forever, and (b) be stable WITHIN a day, so a retry or a
 * second run of the same workflow posts the same thing instead of spamming a
 * fresh set. So: score every candidate with a cheap hash of its id plus the
 * current UTC day number, sort by that score, take the first `count`. Each day
 * is a different shuffle of the whole catalogue, every listing comes up over
 * time, and nothing needs to be stored between runs. `exclude_ids` lets the
 * caller drop what it posted recently, which is what makes consecutive runs
 * walk through the catalogue rather than revisit it.
 */
export function rotationSeed(now: Date): number {
  return Math.floor(now.getTime() / 86_400_000);
}

/**
 * FNV-1a plus a final avalanche mix — not cryptography, just a stable, well
 * spread score. The seed leads the preimage so that a one-day change alters
 * every subsequent step of the hash: with the seed trailing, consecutive days
 * produced visibly similar orderings and the rotation kept re-picking the same
 * few listings.
 */
export function rotationScore(id: string, seed: number): number {
  let h = 0x811c9dc5;
  const input = `${seed}:${id}`;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export function pickRotating<T extends { id: string }>(rows: T[], count: number, seed: number): T[] {
  return [...rows]
    .map((row) => ({ row, score: rotationScore(row.id, seed) }))
    .sort((a, b) => (a.score - b.score) || (a.row.id < b.row.id ? -1 : 1))
    .slice(0, count)
    .map((s) => s.row);
}

// ── Posts log (migration 20261204170000_social_posts_log.sql) ────────────────
//
// What was actually published, one row per platform, written by the
// rentcottage-reels platform jobs (record-post) and read here for
// least-recently-posted ordering. The table is in `ops`; this function only
// reaches it through two service_role-only SQL functions.

export const POST_SLOTS = ['morning', 'evening', 'weekend', 'reel'] as const;
export const POST_PLATFORMS = ['facebook', 'instagram'] as const;
export const RECORD_POST_RPC = 'social_record_post';
export const LAST_POSTED_RPC = 'social_last_posted';
const MEDIA_ID_RE = /^[0-9_]{1,64}$/;
const RUN_URL_RE = /^https:\/\/github\.com\/rentcottage\/rentcottage-reels\/actions\/runs\/\d+(\/attempts\/\d+)?$/;
/** How far `as_of` may be from now: a slot only ever looks back to its own time today. */
const AS_OF_WINDOW_MS = 8 * 86_400_000;
/** Ceiling on avoid_recent_days. */
export const MAX_AVOID_RECENT_DAYS = 30;
export const CAPTION_HISTORY_RPC = 'social_caption_history';
export const DETAIL_OVERRIDES_RPC = 'social_detail_overrides';
/** config/caption-pool.yml ids, as the migration's check constraint. */
const CAPTION_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_CAPTION_HISTORY_DAYS = 60;
export const PHOTO_SIZES_GET_RPC = 'social_photo_sizes_get';
export const PHOTO_SIZES_PUT_RPC = 'social_photo_sizes_put';
/** Only our own, never-rewritten photo objects are cached (migration 20261204190000). */
export const CACHEABLE_PHOTO_RE = /^https:\/\/fkjkyzpunatzkovqxyzp\.supabase\.co\/storage\/v1\/object\/public\/property-photos\/[^?#]+$/;
const MAX_PHOTO_SIZES = 200;

/**
 * Least recently posted first. A listing's recency is the UTC DAY it was last
 * posted (never posted = before everything); listings with the same day — in
 * particular all never-posted ones — keep the daily rotation (rotationScore)
 * among themselves, then id. With no history this is exactly pickRotating's
 * order.
 */
export function orderLeastRecentlyPosted<T extends { id: string }>(rows: T[], lastPosted: Map<string, string>, seed: number): T[] {
  const day = (id: string): number => {
    const t = lastPosted.get(id);
    const ms = t ? Date.parse(t) : NaN;
    return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : -Infinity;
  };
  return [...rows]
    .map((row) => ({ row, d: day(row.id), s: rotationScore(row.id, seed) }))
    .sort((a, b) => (a.d === b.d ? 0 : a.d < b.d ? -1 : 1) || (a.s - b.s) || (a.row.id < b.row.id ? -1 : 1))
    .map((x) => x.row);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// ── short_description ────────────────────────────────────────────────────────
//
// Hosts write descriptions freely, and some put their phone, e-mail, website or
// Instagram in them. The public site shows that text, but n8n turns it into
// social posts, so the contact data is removed here, server-side, before
// anything leaves the function — together with the sentence or line it sat in.
// The full description is never returned.
//
// Stripping errs towards removing too much: a missing-space typo like
// "sea.and" reads as a domain and is dropped, and any run of 7+ digits (a date
// like 12.05.2024 or a year range 2019-2023) reads as a phone. Losing a few
// words of a marketing blurb is harmless; posting a host's number is not.

/** Stands in for a removed contact; never survives into a response. */
export const CONTACT_MARK = '\u0000';
const MARK = CONTACT_MARK;
const EMAIL_RE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const URL_RE = /(?:\b(?:https?|ftp):\/\/|\bwww\.)[^\s<>"'«»]+/giu;
// ASCII labels + an all-lowercase or all-uppercase TLD: "something.ge",
// "Booking.com", "t.me/handle", "SITE.GE". A mixed-case TLD ("sea.It") is
// prose with a missing space and is left alone.
const DOMAIN_RE = /(?<![\p{L}\p{N}_-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+(?:[a-z]{2,24}|[A-Z]{2,24})(?![\p{L}\p{N}_-])(?:[/?#][^\s]*)?/gu;
const HANDLE_RE = /@[\p{L}\p{N}_.]+/gu;
// Digits joined by spaces, dashes, slashes, brackets or a dot that is directly
// followed by a digit (so "2019. 150 m²" is two numbers, not one phone).
// Counted afterwards: 7+ digits is a phone.
const PHONE_RUN_RE = /\+?\(?\+?\d(?:(?:[ ()\-‐‑–—/]|\.(?=\d))*\d)+\)?/gu;
const PHONE_MIN_DIGITS = 7;
// A contact label left dangling once its value is gone ("Tel:", "ტელ:", "Почта:").
const LABEL_RE = new RegExp(
  '(?<![\\p{L}\\p{N}])(?:tel|phone|mob|mobile|whatsapp|viber|telegram|e-?mail|mail|web|website|site|instagram|insta|facebook|fb|' +
  'contacts?|call|ტელ|ტელეფონი|მობ|მობილური|ელ-?ფოსტა|ფოსტა|საიტი|კონტაქტი|тел|телефон|моб|почта|эл\\. ?почта|' +
  'сайт|контакты|звоните)\\.?(?: (?:us|me|on|at|нам|по))*\\s*[:：\\-–]?\\s*' + MARK,
  'giu',
);

function stripPhones(text: string): string {
  return text.replace(PHONE_RUN_RE, (run) =>
    run.replace(/\D/g, '').length >= PHONE_MIN_DIGITS ? MARK : run);
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = max - 1; // leave space for "…"
  let window = text.slice(0, room);
  if (/[\uD800-\uDBFF]$/.test(window)) window = window.slice(0, -1); // never split an emoji
  // Prefer a whole sentence, if that keeps at least half the room.
  const sentenceEnd = Math.max(...[...window.matchAll(/[.!?](?= )/g)].map((m) => m.index ?? -1), -1);
  if (sentenceEnd >= room / 2) {
    return window.slice(0, sentenceEnd + 1).replace(/\.$/, '') + '…';
  }
  const space = window.lastIndexOf(' ');
  const cut = space >= room / 2 ? window.slice(0, space) : window;
  return cut.replace(/[\s,;:\-–—(]+$/u, '') + '…';
}

/**
 * Every e-mail, URL, domain, @handle and phone number (and a contact label
 * left in front of one) replaced by CONTACT_MARK. Line breaks survive.
 * Each rule is applied separately — and tested separately — even though the
 * later ones would often catch what an earlier one missed.
 */
export function redactContacts(description: string): string {
  let text = description.replace(/[^\S\n]+/gu, ' ').replace(/ *\n */g, '\n');
  text = text.replace(EMAIL_RE, MARK);
  text = text.replace(URL_RE, MARK);
  text = text.replace(DOMAIN_RE, MARK);
  text = text.replace(HANDLE_RE, MARK);
  text = stripPhones(text);
  text = text.replace(/@/g, ''); // whatever is left of an address or a handle
  return text.replace(LABEL_RE, MARK);
}

/**
 * The description as a social post may use it: contact data removed, one line,
 * at most SHORT_DESCRIPTION_MAX characters, or null if nothing is left.
 */
export function shortDescription(description: unknown): string | null {
  if (typeof description !== 'string') return null;
  // A sentence or line that carried contact data is a "call us / write to us"
  // sentence: removing only the number leaves "Call or write to!". Drop it.
  const text = redactContacts(description)
    .split(/\n+|(?<=[.!?…]) +/u)
    .filter((segment) => !segment.includes(MARK))
    .join(' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[\s,.;:|/\-–—·•]+|[\s,;:|/\-–—·•]+$/gu, '');
  // "Meaningful" = at least three letters in any script.
  if ((text.match(/\p{L}/gu) ?? []).length < 3) return null;
  return truncate(text, SHORT_DESCRIPTION_MAX);
}

/** Ceilings on description_sentences: how many, and how long one may be. */
export const MAX_SENTENCES = 60;
export const MAX_SENTENCE_LENGTH = 300;

/**
 * The description cut into sentences and lines for the Georgian caption's
 * detail line (rentcottage-reels lib/detail.js), with the same contact rule as
 * short_description: a piece that carried contact data is dropped whole.
 * Words are left exactly as the host wrote them.
 */
export function descriptionSentences(description: unknown): string[] {
  if (typeof description !== 'string') return [];
  return redactContacts(description)
    .split(/\n+|(?<=[.!?…]) +/u)
    .map((s) => s.trim())
    .filter((s) => s && !s.includes(MARK) && s.length <= MAX_SENTENCE_LENGTH && (s.match(/\p{L}/gu) ?? []).length >= 3)
    .slice(0, MAX_SENTENCES);
}

/** The listing's amenity names (fixed labels from the site's form), at most 50 short strings. */
function amenityList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((a): a is string => typeof a === 'string' && a.trim() !== '' && a.length <= 60).map((a) => a.trim()).slice(0, 50);
}

/** "Nino" + "P" → "Nino P." — the display name the public site uses. */
export function displayName(first: unknown, initial: unknown): string {
  const f = asString(first);
  const i = asString(initial);
  if (!f) return 'Host';
  return i ? `${f} ${i[0].toUpperCase()}.` : f;
}

// ── Reel helpers ─────────────────────────────────────────────────────────────

/** UTC calendar date, so the path sorts and reads the same wherever it is run. */
function isoDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * The object path for a new reel: `reels/<UTC date>-<random>.mp4`.
 *
 * Note what is NOT an argument: anything from the request body. The date comes
 * from the injected clock and the suffix from the injected RNG, so the only way
 * to change the path is to change this function. The result is asserted against
 * REEL_NAME_RE before it is used, which makes a future edit that let a caller's
 * string in fail loudly instead of quietly minting a URL for `../avatars/x`.
 */
export function reelPath(now: Date, randomId: () => string): string {
  const suffix = String(randomId()).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 32);
  const name = `${isoDate(now)}-${suffix}.mp4`;
  if (!REEL_NAME_RE.test(name)) throw new HttpError(500, 'Request failed');
  return `${REELS_PREFIX}/${name}`;
}

/**
 * The object path for a new Instagram image: `ig-crops/<UTC date>-<random>.jpg`.
 * Built exactly like reelPath() — clock and RNG only — and checked against
 * IG_IMAGE_NAME_RE before use.
 */
export function igImagePath(now: Date, randomId: () => string): string {
  const suffix = String(randomId()).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 32);
  const name = `${isoDate(now)}-${suffix}.jpg`;
  if (!IG_IMAGE_NAME_RE.test(name)) throw new HttpError(500, 'Request failed');
  return `${IG_IMAGES_PREFIX}/${name}`;
}

/** 16 hex characters from the platform CSPRNG (Deno and Node both have it). */
export function defaultRandomId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Whether one entry returned by `list('reels', …)` may be deleted.
 *
 * Three independent conditions, each of which alone would prevent a mistake:
 *   1. it is an object, not a folder or Storage's `.emptyFolderPlaceholder`
 *      (folders come back with a null id);
 *   2. its name is a single reel-shaped segment — no slash, no `..`, so the
 *      path handed to remove() cannot climb out of `reels/`;
 *   3. it is strictly older than REEL_RETENTION_DAYS, by its own created_at.
 *      An unparseable or missing created_at is treated as "too young", because
 *      the safe failure here is to keep a file, not to delete one.
 */
export function isExpiredReel(entry: Row, now: Date): boolean {
  return isExpiredObject(entry, now, REEL_NAME_RE, REEL_RETENTION_DAYS);
}

/** The same three conditions, for any cleanup rule's name shape and retention. */
export function isExpiredObject(entry: Row, now: Date, nameRe: RegExp, retentionDays: number): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.id !== 'string' || entry.id === '') return false;
  const name = typeof entry.name === 'string' ? entry.name : '';
  if (!nameRe.test(name)) return false;
  const created = Date.parse(String(entry.created_at ?? ''));
  if (!Number.isFinite(created)) return false;
  return now.getTime() - created > retentionDays * 86_400_000;
}

/**
 * How many distinct photos a listing has: the cover plus photo_urls, trimmed
 * and de-duplicated, because the cover is usually also the first of the
 * photo_urls and would otherwise be counted twice. This is the number
 * `min_photos` filters on, and it is the number the renderer actually has to
 * work with.
 */
export function photoCount(row: Row): number {
  const urls = [
    row.cover_photo_url,
    ...(Array.isArray(row.photo_urls) ? row.photo_urls : []),
  ];
  const seen = new Set<string>();
  for (const u of urls) {
    const s = asString(u);
    if (s) seen.add(s);
  }
  return seen.size;
}

type Action = (
  body: Row,
  deps: Required<Pick<N8nDataDeps, 'db' | 'now' | 'randomId'>> & { storage?: Storage },
) => Promise<Row>;

/**
 * The keys weekly-report publishes, in order. The view is the first boundary;
 * this list is the second, so a column added to the view later (by accident or
 * by a future migration) does not silently start flowing to n8n.
 */
export const STATS_KEYS = [
  'approved_listings', 'new_listings_7d', 'new_listings_30d', 'distinct_regions',
  'listings_by_region', 'listings_by_category', 'price_min', 'price_avg', 'price_max',
  'bookings_7d', 'bookings_30d', 'bookings_90d', 'confirmed_bookings_all_time', 'avg_booking_value',
] as const;

/** a) The weekly report: one row of aggregates, plus when it was generated. */
const weeklyReport: Action = async (_body, { db, now }) => {
  const { data, error } = await db.from(STATS_VIEW).select(STATS_COLUMNS).limit(1);
  if (error) throw new HttpError(500, 'Request failed');
  const row = (Array.isArray(data) ? data[0] : null) as Row | null;
  if (!row) throw new HttpError(500, 'Request failed');
  const stats: Row = {};
  for (const key of STATS_KEYS) stats[key] = row[key] ?? null;
  return { generated_at: now().toISOString(), stats };
};

// ── Shared request parsing and response shaping ──────────────────────────────
//
// `listings-for-social` and `available-weekend` take the same four parameters
// and publish the same listing object. They share the code so that the two can
// never drift — in particular so that a column added to one response is added
// to the other, and stays inside LISTING_COLUMNS.

/** 1..MAX_LISTINGS, or `fallback` when the caller said nothing. */
function parseCount(body: Row, fallback: number): number {
  if (body.count === undefined) return fallback;
  if (typeof body.count !== 'number' || !Number.isInteger(body.count)
      || body.count < 1 || body.count > MAX_LISTINGS) {
    throw new HttpError(400, 'Invalid count');
  }
  return body.count;
}

/**
 * The minimum de-duplicated photo count — see photoCount(). Computed here
 * rather than in SQL because "how many photos" means the union of
 * cover_photo_url and photo_urls, and the cover is usually also the first of
 * the photo_urls.
 */
function parseMinPhotos(body: Row): number {
  if (body.min_photos === undefined) return 0;
  if (typeof body.min_photos !== 'number' || !Number.isInteger(body.min_photos)
      || body.min_photos < 0 || body.min_photos > 50) {
    throw new HttpError(400, 'Invalid min_photos');
  }
  return body.min_photos;
}

/** A non-empty `category` or `region`, or null when it was not given. */
function parseFilter(body: Row, key: 'category' | 'region'): string | null {
  if (body[key] === undefined) return null;
  const value = asString(body[key]);
  if (!value) throw new HttpError(400, `Invalid ${key}`);
  return value;
}

/** The candidate rows, after the view's own filters and the photo minimum. */
async function candidateListings(
  db: Db,
  opts: { category: string | null; region: string | null; minPhotos: number; excluded?: Set<string> },
): Promise<Row[]> {
  let query = db.from(LISTINGS_VIEW).select(LISTING_COLUMNS);
  if (opts.category) query = query.contains('categories', [opts.category]);
  if (opts.region) query = query.ilike('location', `%${opts.region}%`);
  const { data, error } = await query;
  if (error) throw new HttpError(500, 'Request failed');
  return ((data ?? []) as Row[])
    .filter((r) => typeof r.id === 'string' && !(opts.excluded?.has(r.id) ?? false))
    .filter((r) => photoCount(r) >= opts.minPhotos);
}

/**
 * One listing as it may leave this function. This shape is the third security
 * boundary after public_properties and LISTING_COLUMNS: a field appears in a
 * response only by being named here.
 */
function publicListing(r: Row): Row {
  return {
    id: r.id,
    title: r.title ?? null,
    location: r.location ?? null,
    property_type: r.property_type ?? null,
    price_per_night: r.price_per_night ?? null,
    max_guests: asNumber(r.max_guests),
    bedrooms: asNumber(r.bedrooms),
    bathrooms: asNumber(r.bathrooms),
    short_description: shortDescription(r.description),
    description_sentences: descriptionSentences(r.description),
    amenities: amenityList(r.amenities),
    categories: Array.isArray(r.categories) ? r.categories : [],
    cover_photo_url: r.cover_photo_url ?? (Array.isArray(r.photo_urls) ? r.photo_urls[0] ?? null : null),
    photo_urls: Array.isArray(r.photo_urls) ? r.photo_urls : [],
    host_display_name: displayName(r.host_first_name, r.host_last_initial),
    url: `${SITE_ORIGIN}/property/${r.id}`,
  };
}

/**
 * Each listing's hand-written detail line (ops.social_detail_overrides,
 * migration 20261206120000), or null. One RPC for the whole response. If it
 * cannot be read every override is null: the caption falls back to the
 * host's own sentence, and the post still goes out.
 */
async function withDetailOverrides(db: Db, listings: Row[]): Promise<Row[]> {
  const out = listings.map((l) => ({ ...l, detail_override: null as string | null }));
  if (out.length === 0) return out;
  try {
    if (typeof db.rpc !== 'function') return out;
    const { data, error } = await db.rpc(DETAIL_OVERRIDES_RPC, { p_ids: out.map((l) => l.id) });
    if (error || !Array.isArray(data)) return out;
    const by = new Map<string, string>();
    for (const r of data as Row[]) {
      if (typeof r.listing_id === 'string' && typeof r.detail === 'string' && r.detail.trim()) by.set(r.listing_id, r.detail.trim());
    }
    for (const l of out) l.detail_override = by.get(String(l.id)) ?? null;
  } catch { /* overrides are optional */ }
  return out;
}

/** b) Listings for a social post — see pickRotating for the rotation rule. */
const listingsForSocial: Action = async (body, { db, now }) => {
  const count = parseCount(body, 3);
  const category = parseFilter(body, 'category');
  const region = parseFilter(body, 'region');
  const minPhotos = parseMinPhotos(body);

  let excludeIds: string[] = [];
  if (body.exclude_ids !== undefined) {
    if (!Array.isArray(body.exclude_ids) || body.exclude_ids.length > 200
        || !body.exclude_ids.every((id: unknown) => typeof id === 'string')) {
      throw new HttpError(400, 'Invalid exclude_ids');
    }
    excludeIds = body.exclude_ids as string[];
  }

  // Optional: least recently posted first (by the given slots' history), the
  // daily rotation as the tie-break. Without `order` nothing changes.
  const order = body.order === undefined ? 'rotation' : body.order;
  if (order !== 'rotation' && order !== 'least_recently_posted') throw new HttpError(400, 'Invalid order');
  let postedSlots: string[] = [];
  let asOf = now();
  let avoidRecentDays = 0;
  if (order === 'least_recently_posted') {
    if (!Array.isArray(body.posted_slots) || body.posted_slots.length < 1 || body.posted_slots.length > POST_SLOTS.length
        || !body.posted_slots.every((s: unknown) => typeof s === 'string' && (POST_SLOTS as readonly string[]).includes(s))) {
      throw new HttpError(400, 'Invalid posted_slots');
    }
    postedSlots = [...new Set(body.posted_slots as string[])];
    if (body.as_of !== undefined) {
      const t = typeof body.as_of === 'string' ? Date.parse(body.as_of) : NaN;
      if (!Number.isFinite(t) || Math.abs(t - now().getTime()) > AS_OF_WINDOW_MS) throw new HttpError(400, 'Invalid as_of');
      asOf = new Date(t);
    }
    if (body.avoid_recent_days !== undefined) {
      const d = body.avoid_recent_days;
      if (typeof d !== 'number' || !Number.isInteger(d) || d < 1 || d > MAX_AVOID_RECENT_DAYS) throw new HttpError(400, 'Invalid avoid_recent_days');
      avoidRecentDays = d;
    }
  } else if (body.posted_slots !== undefined || body.as_of !== undefined || body.avoid_recent_days !== undefined) {
    throw new HttpError(400, 'posted_slots, as_of and avoid_recent_days need order least_recently_posted');
  }

  const candidates = await candidateListings(db, {
    category, region, minPhotos, excluded: new Set(excludeIds),
  });

  const seed = rotationSeed(now());
  if (order === 'rotation') {
    const listings = await withDetailOverrides(db, pickRotating(candidates as { id: string }[], count, seed)
      .map((row) => publicListing(row as Row)));
    return {
      generated_at: now().toISOString(),
      rotation_seed: seed,
      available: candidates.length,
      returned: listings.length,
      listings,
    };
  }

  // The log must never stop a post: unreachable or empty → today's rotation,
  // with a warning the caller surfaces.
  // Per-type history, and (with avoid_recent_days) any slot's posts in the
  // last N days before as_of, which are left out altogether.
  let lastPosted = new Map<string, string>();
  let recent = new Set<string>();
  let warning: string | null = null;
  try {
    if (typeof db.rpc !== 'function') throw new Error('no rpc');
    const rpc = db.rpc.bind(db);
    const read = async (slots: string[]) => {
      const { data, error } = await rpc(LAST_POSTED_RPC, { p_slots: slots, p_before: asOf.toISOString() });
      if (error || !Array.isArray(data)) throw new Error('rpc failed');
      const m = new Map<string, string>();
      for (const r of data as Row[]) {
        if (typeof r.listing_id === 'string' && typeof r.last_posted_at === 'string') m.set(r.listing_id, r.last_posted_at);
      }
      return m;
    };
    const [own, any] = await Promise.all([read(postedSlots), avoidRecentDays ? read([...POST_SLOTS]) : Promise.resolve(new Map<string, string>())]);
    const since = asOf.getTime() - avoidRecentDays * 86_400_000;
    lastPosted = own;
    recent = new Set([...any].filter(([, t]) => Date.parse(t) >= since).map(([id]) => id));
    if (lastPosted.size === 0) warning = `the posts log has no ${postedSlots.join('/')} posts before ${asOf.toISOString()}; daily rotation used`;
  } catch {
    lastPosted = new Map();
    recent = new Set();
    warning = 'the posts log could not be read; daily rotation used';
  }
  const pool = (candidates as { id: string }[]).filter((r) => !recent.has(r.id));
  const ordered = lastPosted.size > 0
    ? orderLeastRecentlyPosted(pool, lastPosted, seed)
    : pickRotating(pool, pool.length, seed);
  const picked = ordered.slice(0, count) as Row[];
  const listings = await withDetailOverrides(db, picked.map((row) => ({
    ...publicListing(row),
    last_posted_at: lastPosted.get(String(row.id)) ?? null,
  })));

  return {
    generated_at: now().toISOString(),
    rotation_seed: seed,
    ordering: lastPosted.size > 0 ? 'least_recently_posted' : 'rotation',
    posted_slots: postedSlots,
    as_of: asOf.toISOString(),
    history: lastPosted.size,
    ...(avoidRecentDays ? { avoid_recent_days: avoidRecentDays, recently_posted: recent.size } : {}),
    ...(warning ? { warning } : {}),
    available: pool.length,
    returned: listings.length,
    listings,
  };
};

/** b4) Cached photo sizes for up to 200 property-photos URLs (others are ignored). */
const photoSizes: Action = async (body, { db }) => {
  if (!Array.isArray(body.urls) || body.urls.length > MAX_PHOTO_SIZES || !body.urls.every((u: unknown) => typeof u === 'string' && u.length <= 1000)) {
    throw new HttpError(400, 'Invalid urls');
  }
  const urls = [...new Set(body.urls as string[])].filter((u) => CACHEABLE_PHOTO_RE.test(u));
  if (urls.length === 0) return { sizes: [], returned: 0 };
  if (typeof db.rpc !== 'function') throw new HttpError(500, 'Request failed');
  const { data, error } = await db.rpc(PHOTO_SIZES_GET_RPC, { p_urls: urls });
  if (error || !Array.isArray(data)) throw new HttpError(500, 'Request failed');
  const sizes = (data as Row[]).map((r) => (r.unreadable
    ? { url: r.url, unreadable: r.unreadable }
    : { url: r.url, width: r.width, height: r.height, format: r.format }));
  return { sizes, returned: sizes.length };
};

/** b5) Store measured photo sizes. First measurement of a URL wins. */
const recordPhotoSizes: Action = async (body, { db }) => {
  if (!Array.isArray(body.sizes) || body.sizes.length < 1 || body.sizes.length > MAX_PHOTO_SIZES) throw new HttpError(400, 'Invalid sizes');
  const rows: Row[] = [];
  for (const e of body.sizes as unknown[]) {
    const r = (e && typeof e === 'object' && !Array.isArray(e)) ? e as Row : null;
    if (!r || typeof r.url !== 'string' || r.url.length > 1000 || !CACHEABLE_PHOTO_RE.test(r.url)) throw new HttpError(400, 'Invalid sizes');
    const dim = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100_000;
    if (r.unreadable !== undefined) {
      if (r.unreadable !== 'empty file' && r.unreadable !== 'not a readable image') throw new HttpError(400, 'Invalid sizes');
      if (r.width !== undefined || r.height !== undefined || r.format !== undefined) throw new HttpError(400, 'Invalid sizes');
      rows.push({ url: r.url, unreadable: r.unreadable });
    } else {
      if (!dim(r.width) || !dim(r.height) || !['jpeg', 'png', 'webp'].includes(r.format as string)) throw new HttpError(400, 'Invalid sizes');
      rows.push({ url: r.url, width: r.width, height: r.height, format: r.format });
    }
  }
  if (typeof db.rpc !== 'function') throw new HttpError(500, 'Request failed');
  const { data, error } = await db.rpc(PHOTO_SIZES_PUT_RPC, { p_rows: rows });
  if (error) throw new HttpError(500, 'Request failed');
  return { recorded: typeof data === 'number' ? data : 0, returned: rows.length };
};

/**
 * b3) Record one published post (rentcottage-reels platform jobs, after a
 * successful publish). Idempotent per platform + media id.
 */
const recordPost: Action = async (body, { db }) => {
  const slot = asString(body.slot);
  if (!slot || !(POST_SLOTS as readonly string[]).includes(slot)) throw new HttpError(400, 'Invalid slot');
  const listingId = asString(body.listing_id);
  if (!listingId || !UUID_RE.test(listingId)) throw new HttpError(400, 'Invalid listing_id');
  const platform = asString(body.platform);
  if (!platform || !(POST_PLATFORMS as readonly string[]).includes(platform)) throw new HttpError(400, 'Invalid platform');
  const mediaId = asString(body.media_id);
  if (!mediaId || !MEDIA_ID_RE.test(mediaId)) throw new HttpError(400, 'Invalid media_id');
  const postedAt = typeof body.posted_at === 'string' ? Date.parse(body.posted_at) : NaN;
  if (!Number.isFinite(postedAt)) throw new HttpError(400, 'Invalid posted_at');
  let runUrl: string | null = null;
  if (body.run_url !== undefined && body.run_url !== null) {
    runUrl = asString(body.run_url);
    if (!runUrl || !RUN_URL_RE.test(runUrl)) throw new HttpError(400, 'Invalid run_url');
  }
  // Which caption lines the post used (optional; older callers send neither).
  const captionId = (key: 'hook_id' | 'question_id'): string | null => {
    const v = body[key];
    if (v === undefined || v === null) return null;
    if (typeof v !== 'string' || v.length > 40 || !CAPTION_ID_RE.test(v)) throw new HttpError(400, `Invalid ${key}`);
    return v;
  };
  const hookId = captionId('hook_id');
  const questionId = captionId('question_id');
  if (typeof db.rpc !== 'function') throw new HttpError(500, 'Request failed');
  const { data, error } = await db.rpc(RECORD_POST_RPC, {
    p_slot: slot, p_listing_id: listingId, p_platform: platform, p_media_id: mediaId,
    p_posted_at: new Date(postedAt).toISOString(), p_run_url: runUrl,
    p_hook_id: hookId, p_question_id: questionId,
  });
  if (error) {
    if (/SOCIAL_POST_TIME/.test(String(error.message ?? ''))) throw new HttpError(400, 'Invalid posted_at');
    throw new HttpError(500, 'Request failed');
  }
  return { recorded: true, id: typeof data === 'number' ? data : Number(data) || null, returned: 1 };
};

/**
 * b6) The hook and question ids of the posts of the last `days` days, for the
 * caption's no-repeat rule → { posts: [{ hook_id, question_id, posted_at }] }.
 */
const captionHistory: Action = async (body, { db, now }) => {
  const days = body.days;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > MAX_CAPTION_HISTORY_DAYS) throw new HttpError(400, 'Invalid days');
  if (typeof db.rpc !== 'function') throw new HttpError(500, 'Request failed');
  const since = new Date(now().getTime() - days * 86_400_000).toISOString();
  const { data, error } = await db.rpc(CAPTION_HISTORY_RPC, { p_since: since });
  if (error || !Array.isArray(data)) throw new HttpError(500, 'Request failed');
  const id = (v: unknown) => (typeof v === 'string' && CAPTION_ID_RE.test(v) ? v : null);
  const posts = (data as Row[])
    .filter((r) => typeof r.posted_at === 'string')
    .map((r) => ({ hook_id: id(r.hook_id), question_id: id(r.question_id), posted_at: new Date(r.posted_at).toISOString() }));
  return { since, posts, returned: posts.length };
};

/**
 * b2) The cottages that are still free for the coming weekend.
 *
 * Same parameters and same listing shape as listings-for-social, same per-day
 * rotation, plus the one thing that makes it a different action: every
 * candidate is checked against the database's own availability before it can
 * be returned. See comingWeekend() for which Saturday, and the Availability
 * section for who decides what "free" means (the database does).
 *
 * The probe is one RPC per candidate, run AVAILABILITY_CONCURRENCY at a time.
 * A candidate whose probe errors is dropped rather than returned: this feed
 * advertises free dates, so the safe failure is to show one cottage fewer, not
 * to offer a weekend that is already taken.
 */
const availableWeekend: Action = async (body, { db, now }) => {
  const count = parseCount(body, DEFAULT_WEEKEND_COUNT);
  const category = parseFilter(body, 'category');
  const region = parseFilter(body, 'region');
  const minPhotos = parseMinPhotos(body);

  if (typeof db.rpc !== 'function') throw new HttpError(500, 'Request failed');
  const rpc = db.rpc.bind(db);

  const at = now();
  const weekend = comingWeekend(at);

  const candidates = await candidateListings(db, { category, region, minPhotos });
  const probed = candidates.slice(0, MAX_AVAILABILITY_CHECKS);

  const free: Row[] = [];
  for (let i = 0; i < probed.length; i += AVAILABILITY_CONCURRENCY) {
    const batch = probed.slice(i, i + AVAILABILITY_CONCURRENCY);
    const answers = await Promise.all(batch.map(async (row) => {
      try {
        const { data, error } = await rpc(AVAILABILITY_RPC, { p_property_id: row.id });
        if (error) return false;
        return !isStayUnavailable(parseUnavailableRanges(data), weekend.check_in, weekend.check_out);
      } catch {
        // A probe that throws is a probe that did not say "free".
        return false;
      }
    }));
    answers.forEach((isFree, k) => { if (isFree) free.push(batch[k]); });
  }

  const seed = rotationSeed(at);
  const listings = await withDetailOverrides(db, pickRotating(free as { id: string }[], count, seed)
    .map((row) => publicListing(row as Row)));

  return {
    generated_at: at.toISOString(),
    check_in: weekend.check_in,
    check_out: weekend.check_out,
    nights: weekend.nights,
    rotation_seed: seed,
    candidates: candidates.length,
    checked: probed.length,
    available: free.length,
    returned: listings.length,
    listings,
  };
};

/**
 * c) One single-use signed upload URL for one reel.
 *
 * The caller says WHICH LISTING the reel is for and nothing else. The listing
 * id is validated as a uuid and checked against public_properties — not
 * because the path depends on it (it does not), but so that this action cannot
 * be used as an open URL-minting oracle: no listing, no URL.
 *
 * `upsert` is deliberately not enabled. A signed upload URL for a path that
 * already holds an object is refused by Storage, so a leaked URL cannot be
 * replayed to replace a published video.
 */
/**
 * One single-use signed upload URL, for a path `makePath` builds from the clock
 * and RNG alone, for a listing that exists in the public view. Shared by
 * reel-upload-url and ig-image-upload-url so the two cannot drift apart.
 */
function signedUploadAction(makePath: (now: Date, randomId: () => string) => string): Action {
  return async (body, { db, now, randomId, storage }) => {
    if (!storage) throw new HttpError(500, 'Request failed');

    const listingId = asString(body.listing_id);
    if (!listingId || !UUID_RE.test(listingId)) throw new HttpError(400, 'Invalid listing_id');

    const { data, error } = await db.from(LISTINGS_VIEW).select('id').eq('id', listingId).limit(1);
    if (error) throw new HttpError(500, 'Request failed');
    if (!Array.isArray(data) || data.length === 0) throw new HttpError(400, 'Unknown listing');

    const path = makePath(now(), randomId);
    const bucket = storage.from(REELS_BUCKET);
    const signed = await bucket.createSignedUploadUrl(path);
    if (signed.error || !signed.data?.signedUrl) throw new HttpError(500, 'Request failed');

    const publicUrl = bucket.getPublicUrl(path).data?.publicUrl;
    if (typeof publicUrl !== 'string' || publicUrl === '') throw new HttpError(500, 'Request failed');

    return {
      generated_at: now().toISOString(),
      path,
      upload_url: signed.data.signedUrl,
      public_url: publicUrl,
      expires_in: UPLOAD_URL_TTL_SECONDS,
    };
  };
}

const reelUploadUrl: Action = signedUploadAction(reelPath);
const igImageUploadUrl: Action = signedUploadAction(igImagePath);

/**
 * d) Delete expired reels (REEL_RETENTION_DAYS) and Instagram images
 * (IG_IMAGE_RETENTION_DAYS) — the two CLEANUP_RULES and nothing else.
 *
 * Scoped three times over: `list` is asked for each rule's fixed prefix only,
 * every entry must satisfy isExpiredObject() with THAT rule's name shape, and
 * the path handed to remove() is rebuilt here as `<prefix>/<name>` from a name
 * that matched it. There is no code path in which a string from the request
 * body reaches list() or remove().
 */
const reelCleanup: Action = async (_body, { now, storage }) => {
  if (!storage) throw new HttpError(500, 'Request failed');
  const bucket = storage.from(REELS_BUCKET);
  const at = now();

  const doomed: string[] = [];
  let scanned = 0;
  for (const rule of CLEANUP_RULES) {
    for (let page = 0; page < CLEANUP_MAX_PAGES; page++) {
      const { data, error } = await bucket.list(rule.prefix, {
        limit: CLEANUP_PAGE_SIZE,
        offset: page * CLEANUP_PAGE_SIZE,
      });
      if (error) throw new HttpError(500, 'Request failed');
      const entries = (data ?? []) as Row[];
      scanned += entries.length;
      for (const entry of entries) {
        if (isExpiredObject(entry, at, rule.nameRe, rule.retentionDays)) doomed.push(`${rule.prefix}/${entry.name}`);
      }
      if (entries.length < CLEANUP_PAGE_SIZE) break;
    }
  }

  let deleted = 0;
  for (let i = 0; i < doomed.length; i += CLEANUP_DELETE_BATCH) {
    const batch = doomed.slice(i, i + CLEANUP_DELETE_BATCH);
    const { error } = await bucket.remove(batch);
    if (error) throw new HttpError(500, 'Request failed');
    deleted += batch.length;
  }

  return { generated_at: at.toISOString(), scanned, deleted };
};

export const ACTIONS: Record<string, Action> = {
  'weekly-report': weeklyReport,
  'listings-for-social': listingsForSocial,
  'record-post': recordPost,
  'caption-history': captionHistory,
  'photo-sizes': photoSizes,
  'record-photo-sizes': recordPhotoSizes,
  'available-weekend': availableWeekend,
  'reel-upload-url': reelUploadUrl,
  'ig-image-upload-url': igImageUploadUrl,
  'reel-cleanup': reelCleanup,
};

const ALLOWED_ORIGIN_RE = /^https:\/\/(www\.)?rentcottage\.ge$/;

function corsFor(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'content-type, x-n8n-secret',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
  // n8n is server-to-server and sends no Origin; browsers get nothing back.
  if (ALLOWED_ORIGIN_RE.test(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

export function createHandler(deps: N8nDataDeps): (req: Request) => Promise<Response> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => new Date());
  const randomId = deps.randomId ?? defaultRandomId;

  return async (req: Request): Promise<Response> => {
    const cors = corsFor(req);
    const json = (body: Row, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (req.method === 'OPTIONS') return new Response('ok', { status: 200, headers: cors });
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    // Gate first: nothing below this point runs for an unauthenticated caller,
    // and no data source is touched.
    const bucket = await clientBucket(req);
    if (await isThrottled(deps.db, bucket)) {
      log('throttled');
      return json({ error: 'Too many attempts' }, 429);
    }
    if (!(await passwordMatches(providedSecret(req), deps.secret))) {
      await recordFailure(deps.db, bucket, FUNCTION_NAME);
      log('unauthorized');
      return json({ error: 'Unauthorized' }, 401);
    }

    let body: Row;
    try {
      const parsed = await req.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      body = parsed as Row;
    } catch {
      return json({ error: 'Invalid JSON body' }, 400);
    }

    const action = typeof body.action === 'string' ? body.action : '';
    const run = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : undefined;
    if (!run) return json({ error: 'Unsupported action' }, 400);

    try {
      const result = await run(body, { db: deps.db, now, randomId, storage: deps.storage });
      const fields: Record<string, string | number | boolean> = {
        action,
        returned: typeof result.returned === 'number' ? result.returned : 0,
      };
      // Counts only. The path and the signed URL are never logged: the URL
      // carries its own upload token, so a log line holding it would be a
      // credential at rest.
      if (typeof result.deleted === 'number') fields.deleted = result.deleted;
      log('ok', fields);
      return json(result);
    } catch (e) {
      if (e instanceof HttpError) {
        log('rejected', { action, status: e.status });
        return json({ error: e.message }, e.status);
      }
      log('failed', { action });
      return json({ error: 'Request failed' }, 500);
    }
  };
}
