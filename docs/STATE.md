# RentCottage — deployed state

First snapshot taken 2026-09-21. Updated 2026-09-26 (§2 item 17, §1a render
fix, items 20–21), 2026-12-04 (§1g phone verification), and **2026-12-04
morning**: the header, the §1a bucket types, §1b (social posting now runs on
GitHub Actions dispatched by pg_cron, not n8n) and §2a; 2026-12-04 ~08:45 UTC:
**§1h booking abuse limits live**, §2 items 25–27; ~09:56 UTC: §1h
ban/cleanup deletions and §1i `phone_key` Migration A, item 27 resolved;
~10:16 UTC: §1j Migration B (`verification_method`).

> **Current state, verified 2026-12-04 ~07:40 UTC.** **108 approved
> listings** (`public_properties`). The live sitemap has **145 URLs**, 108 of
> them `/property/`, static `<lastmod>` 2026-12-03 (the overnight build).
> `recottage-latest` `main` = `origin/main` = `98e3408` before this edit.
> `rentcottage-reels` `main` = `e1e6408`. Social posting and the nightly
> rebuild are dispatched by Supabase pg_cron and run on GitHub Actions — §1b.
> Commit hashes in this block go stale with every push: check `git log`
> rather than trusting them.

**This file is now COMMITTED** (2026-09-21, by owner request). It was
previously untracked and deliberately uncommitted; that convention has been
dropped for this file only. The other twelve files in `docs/` are still
untracked and still live only on `wip/owner-frontend`. Note the consequence:
that branch carries its own `docs/STATE.md`, so this file is now one of the
files that will conflict when the branch is resumed — see §2a.

Re-check anything here against production before relying on it.

> **Provenance of this update.** Everything in sections 1, 1a and 1d was read
> back from production on 2026-09-21 (`functions list`, `functions download` +
> hash comparison, `cron.job`, `storage.buckets`, `pg_policy`,
> `storage.objects`, and one read-only SQL query for the §1d counts) or from
> `git`. Section 1e was written the same day from the commits it names, from
> the live site over `curl`, and from a real test merge. The **n8n workflow schedules
> and the two third-party tokens in §1c are owner-reported** — n8n Cloud and the
> Meta and GitHub token settings are not readable from this machine, so they are
> recorded as stated, not verified.

---

## 0. Live business risks

**Vercel Hobby plan: rentcottage.ge is outside its terms. Upgrade to Pro
pending (owner, recorded 2026-12-24).** Section 4 of Vercel's Terms of Service
(updated 19 Oct 2026) limits Hobby to personal or non-commercial use, and lets
Vercel disable or remove a Hobby deployment with or without notice.
rentcottage.ge takes card payments, so it needs Pro. Until the upgrade, the
whole site can go offline without warning. This is a live risk to the
business, not a nice-to-have.

- Low usage does not protect it: 1.3 of 100 GB transfer in the 30 days to
  2026-12-24. The issue is the kind of use, not the amount.
- Terms: https://vercel.com/legal/terms (section and date checked 2026-12-24).
- **Closed when** the Vercel team `rentcottage's projects` is on Pro. Then
  delete this entry.

---

## 1. What is deployed today

### Edge functions (Supabase project `fkjkyzpunatzkovqxyzp`)

The version that is actually **serving** each function:

Counters and `updated_at` as read on 2026-09-21:

| Function | Counter | verify_jwt | Last deployed (UTC) | Notes |
|---|---|---|---|---|
| `n8n-data` | v8 | false | **2026-09-21 05:26** | **the only function deployed on 2026-09-21** — `available-weekend`, see §1d |
| `admin-user-management` | v29 | false | 2026-09-17 20:37 | admin login (`verify-admin`) + user admin |
| `admin-host-actions` | v72 | false | 2026-09-17 18:12 | admin writes, signed experience-photo uploads |
| `admin-read` | v6 | false | 2026-09-17 18:12 | read-only admin data, shared gate + throttle |
| `bog-payment` | v98 | false | 2026-09-17 11:35 | payment create-order / callback |
| `booking-handler` | v104 | false | 2026-09-17 11:34 | host/admin booking actions, no-overlap safety |
| `ical-sync` | v30 | true | 2026-09-17 05:27 | pulls OTA calendars, non-iCal guard |
| `ical-export` | v5 | false | 2026-09-17 05:27 | token-protected outbound feed |
| `booking-reminders` | v32 | false | 2026-09-16 19:37 | |
| `resend-approval-email` | v27 | false | 2026-09-16 15:36 | |
| `phone-otp` | v13 | false | 2026-08-26 11:30 | |
| `corporate-application-handler` | v19 | false | 2026-08-18 20:52 | |
| `host-broadcast` | v27 | **true** | 2026-06-30 08:45 | |
| `property-application-handler` | v63 | false | 2026-06-30 08:25 | |
| `experience-booking-notify` | v17 | false | 2026-05-04 20:01 | |

The counter drift noted below is visible again here: several functions carry a
higher counter than the 2026-09-18 snapshot despite `updated_at` being
unchanged since 2026-09-17. Only `n8n-data` was actually redeployed.

The 2026-09-21 `n8n-data` deploy was verified the honest way: `functions
download` into a scratch directory, then `sha256` of each downloaded file
against the same path in commit `d2f0938`. All three files
(`n8n-data/index.ts`, `n8n-data/handler.ts`, `_shared/adminAuth.ts` — the whole
of what the deploy uploads) matched byte for byte. The counter went v7 → v8,
but that is not what was trusted.

**Version-counter artifact (important when reading `supabase functions list`).**
The `version` field reported by the CLI is a *counter* that drifts upward on its
own, without any deploy: on 2026-09-17 it advanced by +1 on every function
during an unrelated deploy, and by 2026-09-18 it had drifted further (e.g.
`bog-payment` counter v98) while nothing was deployed. The revision actually
serving is the version segment inside `entrypoint_path`, and `updated_at` is the
honest "last deployed" signal. **Verify a deploy by downloading the source and
comparing hashes, never by the counter.**

### Migrations applied to production

In order. Migrations from 2026-12-04 on that are missing from this list are
described in §1h–§1k; the full set is `supabase/migrations/`:

```
20260917130000_ical_export_tokens.sql
20260917160000_booking_no_overlap.sql
20260918100000_public_unavailable_ranges.sql
20260918100100_block_tables_privacy.sql
20260918110000_status_logs_privacy.sql
20260918120000_public_properties_view.sql
20260918120100_property_applications_privacy.sql
20260918130000_storage_experience_photos.sql
20260918130100_public_offers_activities_reviews_views.sql
20260918130150_offers_activities_reviews_privacy.sql
20260918130200_admin_auth_failures.sql
20260918140000_marketing_weekly_stats.sql      ← view, verified present
20260920120000_storage_social_videos.sql       ← NEW 2026-09-20
20261203120000_social_dispatch_cron.sql        ← 2026-12-03, pg_cron dispatch of social.yml
20261203140000_social_videos_allow_jpeg.sql    ← 2026-12-03, Instagram crops
20261203160000_profiles_phone_verified_server_only.sql ← 2026-12-03, §1g
20261224180000_storage_cleanup.sql                    ← 2026-12-24, §1m
20261224180100_storage_cleanup_cron.sql               ← 2026-12-24, §1m
20261224190000_rejected_listing_photo_retention.sql   ← 2026-12-24, §1m
20261224190100_rejected_listing_photo_retention_cron.sql ← 2026-12-24, §1m
```

Verified live on 2026-09-21: view `marketing_weekly_stats` present, view
`public_properties` present, bucket `social-videos` present, **exactly one**
policy matching `social-videos`.

Net effect: `anon` can read **only** the purpose-built views
(`public_properties`, `public_host_offers`, `public_property_activities`,
`public_reviews`) plus `get_unavailable_ranges()`; every base table carrying
contact data is owner-scoped or service-role only. `marketing_weekly_stats` is
service-role only. Admin endpoints share a hashed-IP failure throttle
(`admin_auth_failures`, 10 per 15 min → 429); `n8n-data` uses the same table
under a separate key namespace so the two can never lock each other out.

### Cron — booking jobs (fingerprint stable)

These three booking jobs are still `active`. The six `social-*` jobs added on
2026-12-03 are listed in §1b.

| Job | Schedule | `md5(command)` |
|---|---|---|
| `booking-expire-pending-approvals` | `*/15 * * * *` | `377941120a77b92a349b20d95f292c4d` |
| `booking-send-contact-reveal-emails` | `7 * * * *` | `76174f8db0af0aab37747ce5864c1f59` |
| `booking-send-host-reminders` | `5,20,35,50 * * * *` | `c21f44713cf7e7a53909778153076d84` |

Those md5s are the fingerprint to re-check against: the commands embed a
function URL and the `CRON_SECRET`, so the hash is recorded rather than the
body. A changed hash means someone edited a job.

---

## 1a. Automated Instagram Reels (new, 2026-09-20)

### The arrangement

n8n asks `n8n-data` for a listing and for a **single-use signed upload URL**,
then dispatches a GitHub Actions job that renders the video and PUTs it to that
URL. n8n publishes the resulting public URL and later calls cleanup.

**GitHub holds no Supabase credential.** Its only write capability is one signed
URL, for one object path the edge function chose, valid two hours, refused if an
object already exists (no upsert).

### `n8n-data` v10 — nine actions (`record-post`, `photo-sizes`, `record-photo-sizes` added 2026-12-04)

| Action | Added | What it does |
|---|---|---|
| `weekly-report` | earlier | aggregates from `marketing_weekly_stats` |
| `listings-for-social` | earlier | rotating listing picks from `public_properties` |
| `reel-upload-url` | **2026-09-20** | `{listing_id}` → `{upload_url, public_url, path, expires_in, generated_at}` |
| `ig-image-upload-url` | **2026-12-03** | `{listing_id}` → single-use signed upload URL for `social-videos/ig-crops/<date>-<random>.jpg` (path chosen by the function, same code as `reel-upload-url`): the Instagram copy of a photo outside 4:5–1.91:1, centre-cropped by rentcottage-reels → `{path, upload_url, public_url, expires_in, generated_at}`. Bucket `social-videos` allows `image/jpeg` since then (migration `20261203140000`). |
| `reel-cleanup` | **2026-09-20**, widened 2026-12-03 | deletes reels (`reels/*.mp4`) older than 3 days and Instagram images (`ig-crops/*.jpg`) older than 2 → `{deleted, scanned, generated_at}` |
| `available-weekend` | **2026-09-21** | cottages still free for the coming weekend — see §1d |
| `photo-sizes` / `record-photo-sizes` | **2026-12-04** (17:02:04 UTC, handler.ts `b9ce3a6c…`) | Photo measurement cache `ops.social_photo_sizes` (migration `20261204190000`), keyed by URL, **property-photos objects only**: they are uploaded with `upsert:false` and never rewritten, so a listing is measured again only when its photo URLs change. Only definitive results are stored (a size, or `empty file` / `not a readable image`); HTTP errors and timeouts are not. First measurement wins. Read/write ≤200 per call, through `social_photo_sizes_get/put` (service_role only). |
| `record-post` | **2026-12-04** | `{slot, listing_id, platform, media_id, posted_at, run_url?}` → one row in `ops.social_posts` via `public.social_record_post()` (service_role only; idempotent per platform + media id) → `{recorded, id}`. Called by the rentcottage-reels platform jobs after each **live** publish. |

`listings-for-social` also gained, across this cycle:

- **`order: 'least_recently_posted'`** with `posted_slots` and `as_of`
  (2026-12-04, deployed 16:41:44 UTC, handler.ts `3bfda916…`). It orders by the
  UTC day each listing was last posted by those slots before `as_of` (from
  `public.social_last_posted()`, service_role only). Never-posted listings come
  first, and the daily `rotationScore` breaks ties. The response adds
  `ordering`, `history`, `as_of`, `warning?` and per-listing `last_posted_at`.
  If the log is empty or unreadable it falls back to the plain rotation, with a
  `warning`, and never an error. Without `order` the response is byte-identical
  to before.
- **`avoid_recent_days`** (2026-12-04, with the order only; 1..30, and
  rentcottage-reels sends 7). Before the per-type order, it leaves out every
  listing posted in **any** slot in the N days before `as_of`. The response adds
  `avoid_recent_days` and `recently_posted`. If the log is down, nothing is
  excluded and the rotation is used, as above. Nothing relaxes the exclusion:
  with ~16 cottages posted a week out of 108 the pool cannot run dry, but a
  small seasonal category can, and then the general list is used, as before.

- **`min_photos`** (2026-09-20) — filters on the **de-duplicated** union of
  `cover_photo_url` and `photo_urls`; the cover is usually also the first photo.
- **`max_guests`, `bedrooms`, `bathrooms`, `short_description`** (commit
  `6742c2c`, 2026-09-19). `short_description` is the host's description with
  e-mails, phones, URLs, domains and @handles stripped server-side, along with
  the sentence each sat in.

Path rule: `reels/<UTC date>-<16 hex>.mp4`, built from the injected clock and
CSPRNG and asserted against `REEL_NAME_RE`. **Nothing in the request body can
influence it** — that is the property the tests pin hardest.

### Bucket `social-videos`

```
public = true      file_size_limit = 52428800 (50 MB)     allowed_mime_types = {video/mp4, image/jpeg}
policies: social_videos_public_read  (SELECT only)  ← the only one
```

(Verified live 2026-12-04. `image/jpeg` was added on 2026-12-03 by migration
`20261203140000` for the Instagram crops under `ig-crops/`; before that the
bucket allowed `video/mp4` only.)

No INSERT / UPDATE / DELETE policy exists, by design: a signed upload is
authorised by its own token, not by RLS, so the **absence** of a write policy is
the control. Same pattern as `experience-photos`.

**As of 2026-09-21 the bucket holds 6 objects**, all `video/mp4`, ~7.7 MB each,
uploaded 2026-09-20 19:47–20:23 UTC, all matching the `reels/<date>-<hex>.mp4`
naming. The pipeline has run end-to-end in production. The oldest becomes
eligible for `reel-cleanup` on 2026-09-23.

### Renderer: `rentcottage/rentcottage-reels` (NEW, **private**)

| | |
|---|---|
| Trigger | `workflow_dispatch` **only** — no push, no schedule, no PR |
| Runner | `ubuntu-latest`; 10-minute job timeout, 5-minute render-step timeout; `permissions: contents: read, issues: write` |
| Output | 1080x1920, H.264 high@4.0 + AAC 128k, 30 fps, **15.6 s** |
| Brand | end card is flat **`#FB2C36`** (Tailwind v4 `red-500`) with white — 3.88:1, clears WCAG AA large |
| Colours | one `BRAND` block at the top of `render.py`; `primary_deep` `#E7000B`, `ink` `#222222` |
| Fonts | Noto Sans + Noto Sans Georgian, bundled, **OFL 1.1** with licence text |
| Music | 3 tracks in `music/`, chosen at random; **owner confirms their licences** |
| Tests | `render_test.py`, 18 tests |

Two things worth remembering:

- Photo URLs are allow-listed with `urlsplit` against host
  `fkjkyzpunatzkovqxyzp.supabase.co` and path prefix
  `/storage/v1/object/public/` **before any fetch**, and re-checked after
  redirects. A listing row is host-supplied data, not permission to fetch.
- `drawtext` cannot font-fall-back, and Noto Sans has **no** Georgian glyphs
  while Noto Sans Georgian has **no** Latin or Cyrillic. `textlayout.py` parses
  the fonts' `cmap`/`hmtx` and splits each line into single-script runs, or
  mixed-script titles render half as tofu.
- **macOS gotcha:** Homebrew's plain `ffmpeg` formula is built without
  libfreetype and has no `drawtext`. Use `ffmpeg-full` locally; Ubuntu's
  packaged build is fine. The workflow hard-fails if `drawtext` is missing.

### Render fix — `1a440e4`, merged to `main` 2026-09-26

**What broke.** The Friday 2026-09-25 reel never rendered. Three dispatches
(runs `36144577480`, `36152418082`, `36158576435`) were each **cancelled** at
the 10-minute job timeout with ffmpeg still running, so nothing was uploaded
and the reel's public URL 404s (`NoSuchKey`). Nothing reported it; it surfaced
days later as a Meta error.

**Why.** The listing had two iPhone 16 Pro Max JPEGs (5712x4284, 3024x4032).
Those carry an **HDR gain map as a second embedded JPEG (MPF)**, and ffmpeg 7+
decodes it as an **extra frame**. Under `-loop 1` the input alternated
5712x4284 / 2856x2142, the filter graph was rebuilt on every frame and
`zoompan` restarted each time, so the render never converged. Downloads, fonts
and music were not involved. Tuesday's photos were all ≤1.7 MP with no gain
map.

**Fix.** `prepare_photo()` decodes only the primary image (`-frames:v 1`) and
cover-crops it to 1080x1920 once, before the filter graph sees it. The same
Friday inputs went from >10 minutes (never finishing) to **14.8 s** end to end
locally.

**The workflow now fails loudly instead of silently uploading nothing:**

- ffmpeg is capped at 60 s per photo and 240 s per render, and the render step
  has its own 5-minute timeout. A step timeout **fails** the job, where the old
  job timeout only **cancelled** it with no signal.
- The upload URL's shape is validated before any work, and a stray `"` or
  whitespace is named in the error. The URL itself is never printed.
- Any non-2xx upload fails the job. The public URL is then requested with
  `HEAD` and must serve the uploaded byte count.
- Every log line carries elapsed seconds and is flushed as it happens
  (`python3 -u`).
- A failed or cancelled render **opens a GitHub issue** in the repo, using the
  job's own token.

**Still open, on the n8n side (owner):** the trailing `"` in the video URL sent
to Meta is introduced **inside n8n**. `n8n-data` cannot emit it (`REEL_NAME_RE`),
and the renderer never sees `public_url`. Also, n8n publishes `public_url`
after a fixed wait whether or not the render succeeded. It should check that
the run concluded `success` first.

---

## 1b. Social posting and the nightly rebuild — GitHub Actions, dispatched by pg_cron

**n8n no longer posts anything.** Since the cutover on **2026-11-30** the
posts and the nightly rebuild run as GitHub Actions workflows in the private
repo `rentcottage/rentcottage-reels` (`social.yml`, `nightly-rebuild.yml`;
settings in `config/social.yml`, docs in `social/README.md`). Verified
2026-12-04 from the workflow files, the run history and `cron.job`.

| Slot | Tbilisi | UTC cron | Days | What |
|---|---|---|---|---|
| `morning` | 11:10 | `10 7 * * *` | daily | photo post, seasonal |
| `reel` | 18:10 | `10 14 * * *` | Tue, Fri | 15.6 s reel, rendered in the run |
| `weekend` | 19:10 | `10 15 * * *` | Thu | "free this weekend" (`available-weekend`) |
| `evening` | 20:10 | `10 16 * * *` | every day except Thu | photo post, not seasonal |
| rebuild | 03:10 | `10 23 * * *` | daily | POSTs the Vercel deploy hook |

Every slot fires daily and the run itself checks the slot's days, so a run on
an off day ends with the notice "thu is not one of evening's days" and posts
nothing. That is expected.

**Two triggers per slot, on purpose.** GitHub's own scheduler dropped or
delayed crons by 13–22 h on 2026-11-30 → 12-02, so Supabase **pg_cron** also
dispatches every slot at the same minute (migration `20261203120000`, jobs
`social-morning`, `social-reel`, `social-weekend`, `social-evening`,
`social-rebuild`, plus `social-dispatch-check` every minute). The GitHub
crons stay as a backup. A slot posts **at most once**: there is a per-slot
concurrency group, a cross-run check in `social/lib/dedupe.js`, and a **2 h
staleness limit** ("too late to post"). In practice pg_cron gets there first
and GitHub's cron arrives hours late and is discarded.

- Dispatch log: `select * from ops.social_dispatch_status;` (`accepted` =
  GitHub answered 204). Since 2026-12-04 (migration `20261204170000`) the view
  no longer shows the raw inputs, whose `"mode":"dry-run"` the workflow ignores
  for scheduled runs. `asked_for` says "as scheduled (SOCIAL_LIVE decides live
  or dry-run)". `posted` lists the platforms the posts log recorded for that
  slot within 3 h, or `not yet` / `nothing logged`. The raw table
  `ops.social_dispatch_log.inputs` still holds what GitHub was sent.
- **Posts log `ops.social_posts`** (2026-12-04): one row per published post per
  platform (slot, listing_id, platform, media_id, posted_at, run_url, source).
  It was backfilled with the 14 live posts of 30 Nov–4 Dec from the run logs
  (`source='backfill'`; the 30 Nov–2 Dec Instagram media ids were never logged,
  so those days have a Facebook row only). It is the rotation's memory:
  - reels order by reel history, and morning+evening by their shared history,
    least recently posted first (rentcottage-reels `7cbcc29`);
  - the weekend post is recorded but still chooses by availability;
  - simulated over 210 reel slots (735 days, real catalogue): every one of the
    83 reel-eligible cottages is used 2–3 times, and none repeats within 83
    reels. Before: 78 of 83 used, 0–8 times, 13 repeats within 4 reels.
  - the same cottage in any two posts within 7 days: 179 in that simulation
    before, 0 with the 7-day exclusion (rentcottage-reels `3db740c`), and the
    per-type spread is unchanged.
  - photo sizes come from the cache, and the run summary says
    `Photo sizes: N from the cache, M measured, K newly stored`. The token is a fine-grained PAT stored in Vault as
  `github_actions_dispatch_token`. It is scoped to rentcottage-reels with
  Actions read/write and **expires 2027-12-02**, read from GitHub's expiry
  header on 2026-12-04.
- Posting is live only while the repo variable `SOCIAL_LIVE` is `"true"`
  **and** the slot is `enabled` in `config/social.yml`.
- Failures end as a **failed** run, which GitHub emails about. Telegram is
  optional.
- ⚠️ **The rebuild has no staleness guard.** A late GitHub cron still POSTs
  the hook, so 2026-12-03 got an extra production build at 22:03 UTC next to
  the 23:10 pg_cron one. It is harmless, because the alias flip is atomic
  (§2 item 17), but it is not deduplicated the way the posts are.

---

## 1c. Secrets and where they live

**Supabase edge-function secrets** (names only):
`ADMIN_PANEL_PASSWORD`, **`N8N_DATA_SECRET`**, `RESEND_API_KEY`, `CRON_SECRET`,
`HCAPTCHA_SECRET_KEY`, `INTERNAL_API_KEY`, `OTP_PEPPER`, `CITYNET_SMS_*`,
`TWILIO_ACCOUNT_SID`, the BOG test keys, plus the platform-managed `SUPABASE_*`
entries (those refresh on every function deploy — that is normal).

| Secret | Held by | Used for | Renewal |
|---|---|---|---|
| `N8N_DATA_SECRET` | **Supabase** (function env) + n8n credential | the `x-n8n-secret` header — the only gate on `n8n-data` | no expiry; rotate deliberately |
| Meta system-user Page token | **n8n** credential | publishing to Instagram + Facebook | *owner-reported*; system-user tokens are long-lived but check Meta's expiry |
| GitHub fine-grained token `n8n-reels-dispatch` | **n8n** credential | `POST …/workflows/render.yml/dispatches` | **90 days from 2026-09-20 → renew by mid-December 2026** |

The GitHub token is scoped to `rentcottage/rentcottage-reels` only, with
**Actions: Read and write** and nothing else (`Metadata: Read-only` is added
automatically and is mandatory).

**Note on the signed upload URL:** it is a credential — the upload token is in
its query string. The workflow `::add-mask::`s it so it is redacted from logs,
but **GitHub still shows workflow-run inputs in the run summary UI**, and
masking does not cover that panel. Acceptable because the URL is single-use,
path-scoped, two-hour, and the repo is private — but that is *why* the repo is
private.

---

## 1d. `available-weekend` (new, 2026-09-21)

Commit `d2f0938`, on `main`, deployed and hash-verified. Nothing else changed:
no migration, no Cron job, no secret, no other function, no frontend code.

### What it answers

`{action: "available-weekend", count?: 1-10 (default 5), min_photos?, region?,
category?}` →

```
{ check_in, check_out, nights,           ← the weekend, ISO dates
  candidates, checked, available, returned,
  rotation_seed, generated_at, listings[] }
```

`listings[]` carries **exactly** the fields `listings-for-social` publishes —
the two actions share one `publicListing()` and a test compares their keys —
so nothing new leaves the building.

### The weekend rule, as implemented

**`check_in` is the first Saturday STRICTLY AFTER today in Asia/Tbilisi;
`check_out` is that Saturday + 2 days.**

| Today (Tbilisi) | check_in |
|---|---|
| Mon–Fri | the Saturday of the week that is coming |
| **Saturday** | the **next** Saturday (+7) — not today |
| **Sunday** | the **next** Saturday (+6) |

The brief allowed keeping a weekend already running "only if Saturday has not
started yet"; on a Saturday it has, and on a Sunday it is over, so that branch
can never be taken and the rule collapses to "the next Saturday". There is no
cutoff hour and no partial (one-night) weekend. The day boundary is read via
`Intl` with `timeZone: 'Asia/Tbilisi'`, not an assumed UTC+4, and a test pins
the rollover at 20:00 UTC.

### Where "free" is decided — not in the function

Each candidate is probed with **`get_unavailable_ranges(p_property_id)`**, the
same SECURITY DEFINER function the public property page calls. It is what
knows that confirmed / pending / pending_host_approval bookings occupy dates,
that a `pending_payment` hold occupies them for 20 minutes **and never after**,
that host and imported OTA blocks count, and that a non-approved property has
no ranges at all. `n8n-data` still reads **no base table**, and the SOURCES
test now pins the RPC too: one function name, one argument, and that argument
a listing id.

What stayed in TypeScript is the **comparison**, with the migration's two
conventions (`blocked` end_date inclusive, `booked` end_date exclusive). It is
duplicated rather than imported because `src/` is outside the bundle the
Supabase deploy uploads — the deploy log lists exactly three files, and
`src/lib/availability.ts` is not among them, so an import would have broken at
deploy time. **The duplicate is therefore pinned by test:** `handler.test.ts`
imports `src/lib/availability.ts` and asserts both modules decide every range
shape against the weekend identically, for both kinds. If the site's rule ever
changes, that test fails rather than the feed silently diverging.

### Cost and failure behaviour

- Probes run **8 at a time**, capped at **300 per request**; the response
  reports `checked` vs `candidates`, so hitting the cap is visible.
- A probe that errors **or throws** drops its listing instead of returning it.
  This feed advertises bookable dates, so the safe failure is one cottage
  fewer, never a weekend that is already taken. A total database outage
  therefore shows as `available: 0` with `candidates` non-zero, not as a 500 —
  worth an eye on the n8n side if a post ever comes back empty.

### Tests

81 in the suite (351 across the repo), all passing; app typecheck and `npm run
build` clean. The PII scan covers the new action and its error paths, with the
availability RPC deliberately seeded with rows carrying a booking id, an
e-mail and a phone.

**Eleven mutants were injected and all eleven were caught**: availability check
skipped; the weekend off by a day in each direction; blocks ignored; bookings
and holds ignored; the `blocked` end-date convention flipped to exclusive; a
contact column added to `LISTING_COLUMNS`; a contact field added to the
response; the `count` upper bound removed; the probe cap removed; a failed
probe counted as free.

### Production counts, read 2026-09-21

For the weekend this rule selects — **check_in 2026-09-26, check_out
2026-09-28**:

| | |
|---|---|
| Approved listings | **101** |
| **Free for that weekend** | **100** |
| Of those, with ≥ 3 distinct photos | **100** |
| Of those, with ≥ 3 photos whose URL ends `.jpg`/`.jpeg` | **89** |

Two things to read carefully. First, only **one** listing in the whole
catalogue is taken that weekend — the availability filter is barely narrowing
anything today, so a near-empty `available` in a future run means a problem,
not a busy weekend. Second, `min_photos` counts **photos, not JPEGs**:
`photoCount()` de-duplicates the union of `cover_photo_url` and `photo_urls`
and never looks at the format. The 89 above is a separate, format-aware count
run only for this report; the remaining 11 free listings reach 3 photos with
`.webp` or other URLs. If the brief's "3 JPEG photos" was meant literally as a
filter, it is **not** implemented and would need a new parameter.

### Probes after deploy

`POST` with no `x-n8n-secret` → `401 {"error":"Unauthorized"}`; with a wrong
one → the identical `401`. No authenticated probe was made: this machine does
not hold `N8N_DATA_SECRET` and did not ask for it, so the action has **not**
been exercised end-to-end against production. The counts above come from the
read-only SQL that reproduces its logic, not from the live endpoint.

### Not done

No n8n workflow was created or changed. Nothing calls `available-weekend` yet —
it is deployed and waiting.

---

## 1e. SEO work and data fixes — 2026-09-21

Ten commits, `d2f0938` → `3c71203`, all on `main` and all deployed. No URL
changed, no redirect was added, no Supabase function, Cron job, Vault entry or
migration was touched at any point. The sitemap went 113 → 140 once (phase 2)
and has been 140 ever since.

### The commits

| Commit | What |
|---|---|
| `bf2c459` | **Phase 1.** Prerender the 101 listing pages + `/search` |
| `b8d232d` | **Phase 2.** 27 landing pages at `/cottages/<slug>` |
| `f8fdc08` | Georgian category labels on the six category pages |
| `bd99e0b` | **Phase 2b.** Unearned ratings removed; listing JSON-LD served |
| `70f2bab` | **Phase 2c.** Host map pin picker; "Highest Rated" sort removed |
| `725d35b` | **Phase 2d.** "Most Reviews" sort removed |
| `8d97dde` | ჯვარისა added to the village catalogue |
| `274d4a5` | Empty commit — **did not trigger a build**, see §2 item 17 |
| `38d55b3` | Listing title suffix shortened to `" \| RentCottage.ge"` |
| `3c71203` | Brand spelling normalised to `RentCottage.ge` |

### Phase 2b — `bd99e0b`

Three places rendered a star and a score from a `rating: 5.0` literal sitting
next to `reviews: 0`: the property title row and two spots in `BookingWidget`.
All 101 listings claimed five stars and admitted zero reviews in one breath.
All three are now gated on `reviews > 0` and say "No reviews yet" otherwise,
reusing the existing `property.reviews.noReviewsYet` string so no i18n file was
touched. `PropertyCard` (search + landing) already had the guard.

Listing JSON-LD moved into the **served HTML**. `src/lib/listingSchema.ts`
builds it; the property page calls it at runtime and `vite.config.ts` calls the
same function at build time, leaving `listing-schemas.json` for the prerender
to inject. One builder, so the indexed document and the live DOM cannot
disagree. `VacationRental` with `containsPlace → Accommodation` carrying
`numberOfRooms` and `occupancy` (they are invalid on the business node), and an
`Offer` with `priceCurrency: GEL` and a per-night `UnitPriceSpecification`.
`aggregateRating` only when `reviewCount > 0`, so today never.

Validated structurally across all 101 pages: **0 errors, 194 warnings**, all of
them data coverage — **100 of 101 listings have no latitude/longitude** and 94
have no street address. Those fields are omitted, never invented.

### Phase 2c — `70f2bab`

Hosts can place a **map pin**. The edit form already wrote `latitude` /
`longitude` through two text boxes, which is why exactly one listing had
coordinates — nobody types decimal degrees. There is now a map above them:
click to drop, drag to adjust; the boxes stay editable and remain what is
saved; saving with no pin still writes null.

**Leaflet 1.9.4 (BSD-2-Clause) + OpenStreetMap tiles**, chosen because it is
the only mature option needing **no API key** — nothing secret in the bundle
and no billing account behind the map. Google Maps and Mapbox both require a
paid bundled key. It lands in the host-dashboard chunk (351 KB), never in the
main bundle, so guests do not download it. Initial view: the saved pin, else
the town via one best-effort keyless Nominatim lookup bounded to Georgia, else
Georgia. Coordinates format to seven decimals because the columns are
`numeric(10,7)`; out-of-range values are refused, not clamped.

**RLS was verified, not extended.** `property_applications` has RLS on, **no
table-level grant** to `anon` or `authenticated`, and a **column-level UPDATE
grant** to `authenticated` covering `latitude` and `longitude` but not `status`
or `host_email`. Policy `property_applications_owner_update` gates `USING` and
`WITH CHECK` on `is_property_owner(id)`, which matches the row's `host_email`
to the caller's confirmed `auth.users` email. A host can write coordinates on
their own listing and nothing else. No policy, no migration.

### Phases 2c / 2d — the two no-op sorts

Both "Highest Rated" (`rating`) and "Most Reviews" (`reviews`) compared
constants: every listing carries the same hardcoded `5.0` and `0`. Both options
are gone from the dropdown and both `case` branches from the sort. `SORT_KEYS`
in `src/pages/search/page.tsx` now whitelists `alphabetical`, `price-low`,
`price-high`; a bookmarked `?sort=rating` or `?sort=reviews` falls back to the
default instead of leaving the `<select>` with no matching option. **The i18n
strings `search.sortRating` and `search.sortReviews` were left in all three
languages on purpose**, so restoring either needs no translation work. The
restore note lives above `SORT_KEYS`.

### ჯვარისა (Jvarisa) — `8d97dde`

Two approved listings named the village and reached no town page, because it
was absent from the 399-entry catalogue. Added to `src/data/regions.json` in
the shape of its Racha neighbours: `cityToRegion.jvarisa → racha-lechkhumi`,
`enToKa.jvarisa → ჯვარისა`. Counts moved by exactly one (399 → 400, 426 → 427;
`regionAliases` unchanged at 16).

The phrase shapes were never the problem — verified by substituting a known
long village into both strings, where all five shapes already resolved,
including the Mtavruli capital `Რ` and the missing space after the dot. The
4-character floor in the whole-word scan is why a 3-character name like `ონი`
does not resolve inside a phrase.

**No page and no sitemap change:** Jvarisa has two listings, under the
three-listing threshold. The entry becomes visible if a third appears.

### Data fixes applied directly to production

Every statement was guarded on the exact previous value and each touched
**exactly one row**. For the two location rewrites, full 37-column row
snapshots were diffed before and after: **one column changed on each.**

| Row | Column | From → To |
|---|---|---|
| `f3cdb09c` | title | Maps URL → *(interim)* → `კოტეჯი აუზით სადმელში` |
| `07da0caf` | title | Maps URL → *(interim)* → `მყუდრო კოტეჯი ჰამაკებით` |
| `830f0af2` | location | `რაჭა ამბროლაურის რაიონი სოფ . ჯვარისა` → `ჯვარისა, რაჭა-ლეჩხუმი` |
| `0348ccf5` | location | `Რაჭა.სოფ ჯვარისა` → `ჯვარისა, რაჭა-ლეჩხუმი` |

**The two Ambrolauri rows are NOT duplicates.** Same host, same village,
created nine minutes apart, but they
share **zero photos** — 0 identical URLs and 0 identical filenames across 9 and
10 uploads — and differ on bedrooms (3 vs 1), capacity (8 vs 4), price (350 vs
250) and description. Two separate cottages on one property. Neither has ever
had a booking. Nothing was merged or hidden.

Still outstanding as **data**, deliberately untouched: `c1dd9b57`
(`location = "რაჭა"`) and `0fbf5109` (`location = "ხევსურეთი"`). Both name a
*region* where a village belongs; no catalogue entry can fix that. Both still
reach their region page.

### Title length — `38d55b3`

The tail was `" Cottage Rental | RentCottage.Ge"`, 32 characters, 40% of the
average title tag, on a median of 78 where Google shows roughly 60–70. Now
`" | RentCottage.ge"`, 17 characters.

| Rendered length | Before | After |
|---|---|---|
| under 60 | 6 | **46** |
| 60–70 | 26 | **30** |
| **over 70** | **69** | **25** |

At or under 70: **32 → 76 of 101.** Median 78 → 63. The 25 still over are long
because the host's own title is long; the worst is a 137-character marketing
paragraph pasted into the title field, which no template change fixes.

Measure rendered text, not the escaped HTML — four titles contain quotes that
become `&quot;`, which inflates a byte count by ~2 listings' worth of banding.

Landing pages, `/search` and the static routes were **not** changed: they never
carried "Cottage Rental", so the change saves them nothing, and none is over 70
(landing max 56, static max 68).

### Brand spelling — `3c71203`

One display spelling now: **`RentCottage.ge`**. 99 occurrences across 35 files —
the 8 static titles and their descriptions, the Organization / LocalBusiness /
BreadcrumbList `name` fields, `og:site_name` at build and runtime, landing
titles and Georgian copy, all three i18n sets, every page component,
`index.html` and the placeholder SVG's aria-label.

**The domain is untouched** — every URL still reads `rentcottage.ge`.

`tests/frontend/brandSpelling.test.ts` is the ratchet: it walks `src`,
`scripts`, `public` and `index.html` and fails if the mixed-case form returns.
It also asserts the sweep reaches the files that carry the name and that the
brand is still present, so it cannot pass by scanning nothing. Verified to
bite. Excluded on purpose: `supabase/functions/**` (see §2 item 18), this
file's own historical notes, and the two lines in `prerender.test.ts` that must
name the old spelling to assert its absence.

### Test and page counts at end of day

410 tests across the repo, typecheck and build clean. 9 static + 101 listing +
27 landing prerendered pages; sitemap **140 URLs**.

---

## 1f. Property photos — storage, the only full-resolution copy, fixes (2026-11-30)

### ⚠️ Single point of failure: the full-resolution originals

On 2026-11-27/28 (`2a25400`, `scripts/compress-originals.mjs --apply`) every
property photo in the `property-photos` bucket was **overwritten in place**
with a copy capped at 2000px long side, JPEG q80 (1278 replaced, 173 kept),
to get under the Free-plan 1 GB. The camera originals (median long side
3731px, up to 8188px) now exist in exactly one place:

- **Path:** `/Users/nikakodiashvili/rentcottage-photo-backup` (the owner's Mac)
- **Size:** 1,451 photos, 2,023,106,727 bytes (2.02 GB / 1.88 GiB), each
  listed with size + sha256 in `manifest.json` (written 2026-11-27T20:55Z).
  All 1,451 verified against it on 2026-11-30: none missing, none altered.
  (The folder also holds two macOS `.DS_Store` files, 182,280 bytes, which
  are not photos.)

Nothing else holds them: not Supabase, not git, not another machine. If
that disk is lost, they are gone. **Copy it off this machine** (external
drive and/or cloud) and record here where the copies are. Until then, do not
delete or move the folder; `compress-originals.mjs` and the 2026-11-30 JPEG
conversion both read from it.

### What the 2000px cap means for reels

render.py cover-crops each photo to 1080×1920 (9:16), so what matters is the
height of that crop, which for a landscape photo is its short side. Under the
cap a 4:3 landscape tops out at 2000×1500 (1.28× upscale), 3:2 at 2000×1333
(1.44×), 16:9 at 2000×1125 (1.71×). Since 2026-11-30 the reel job
(rentcottage-reels `social/lib/photo-size.js`) leaves out photos with a short
side under 960px, puts ≥1280px and portrait photos first, and skips a cottage
with fewer than 5 usable photos: **18 of the 101 reel-eligible listings** are
skipped on that rule (measured 2026-11-30). Most of them were small at upload
(WhatsApp/Facebook copies, 480–960px), not shrunk by the cap.

### Fixes applied 2026-11-30

- **8 listings had no JPEG at all** (WebP, made by our own uploaders: the host
  form saved WebP from 2026-07-13 until `2a25400`; the admin Photo Manager
  until this change). Instagram image posts need JPEG, so they could never be
  posted. Their 68 photos were converted from the backup (≤2000px, q80
  mozjpeg, EXIF baked in), uploaded at `<name>.jpg` next to the old object
  (so the `-400`/`-1600` variant names are unchanged), verified byte-for-byte,
  and the rows updated: Dusheti Inn Cottages, Twin Villa in Sager, Vakhrama,
  Villa Klarjeti, Villa Krystal San, კავკასიონის ხედი, კოტეჯი ჟა ღე, მწვანე ოდა
  – Green Oda. The old WebP/PNG objects are still in the bucket (unreferenced).
  The ninth (`14cb8d6c`, title is a Google Maps link, 3 PNG screenshots) was
  left for the owner.
- **The admin Photo Manager now saves JPEG** (`ORIGINAL_COMPRESSION`, same as
  host uploads); a test guards it.
- **23 zero-byte objects deleted** from `property-photos` and their URLs
  removed from the rows: Villa Vejini (2 of 10), კოტეჯი "სამეგობრო" (1 of 3),
  and the rejected "Seaside cottage კოტეჯი სისაიდი" (all 10 — it now has no
  photos). The other 10 were referenced nowhere. None was in the backup.

### Reels black in Instagram Stories for some viewers — investigated 2026-12-03

**The audio theory was wrong; don't re-investigate it.** The suspicion was
that reels had no audio stream (music "dropped in September"). ffprobe of the
live reel `social-videos/reels/2026-12-02-add809495f59d80b.mp4` showed an
AAC-LC stereo 44.1 kHz track — the music was never dropped (render.py picks a
track from `music/` every run; the render log names it).

**The real finding was the colour range.** Every colour tag was `unknown`
(range, matrix, primaries, transfer) while the pixels were full range (luma
2–253, 15 of 16 sampled frames above 235). Untagged, each player guesses the
range; a wrong guess shows the video dark or black — consistent with "black
for some viewers, fine for me". Everything else was already right: H.264
High 4.0, yuv420p, 30 fps, moov at the start (+faststart).

**Fix:** rentcottage-reels `e3c420f` — the graph converts to BT.709 limited
range and tags all four (`setparams`; the `-color_*` output flags alone left
primaries/transfer `unknown`), audio AAC-LC 48 kHz, a silent AAC track if
`music/` is ever empty, and `render_test.py` asserts the encode settings. A
sample render probed `tv`/bt709 ×3, luma 8–239. **Proof pending:** the first
live reel after the fix (Fri 2026-12-04, 18:10 Tbilisi) — check that Stories
play for everyone.

## 1g. Phone verification — users could verify themselves (fixed 2026-12-03)

### The hole
Any signed-in user could set `profiles.phone_verified = true` on their own row
with one PATCH to `/rest/v1/profiles`: `anon` and `authenticated` held the
table-wide INSERT/UPDATE grants (Supabase's default in `public`), and the only
update policy, "Users can update own profile", limits rows, not columns. No
trigger guarded the column. `bog-payment` trusts the flag to allow a booking,
so the SMS check could be skipped entirely. The grant existed because the
site's own code wrote the flag from the browser (the signup upsert in
`useAuth.ts`, profile setup from a localStorage stash, `auth-callback`).

No sign it was used: on 2026-12-03 all 43 verified profiles had a used SMS
code (`phone_otps.consumed`) for their own number.

### The fix — `30b1e44`, deployed 2026-12-03 in this order
1. Frontend pushed first and confirmed live (Vercel production deploy of
   `30b1e44` reported success; the live bundle no longer writes the flag).
   The other order would have broken signups: Postgres refuses the whole
   statement, so the number saved with the flag would have been lost too.
2. Migration `20261203160000` applied with `supabase db query --linked -f`:
   - `anon` loses INSERT/UPDATE on `profiles` entirely (RLS never let it write
     a row anyway); `authenticated` gets them back column by column, **every
     column except `phone_verified`**. A column added to `profiles` later is
     not writable by users until it is granted explicitly.
   - Trigger `profiles_protect_phone_verification`: a statement run as
     `anon`/`authenticated` cannot set the flag even if the grant comes back,
     and a user changing to a *different* number (by `phone_key`) loses the
     verified status. `service_role` (phone-otp) and `postgres` unaffected.
3. `python3 supabase/tests/db/phone_verified_test.py --linked` → all five
   checks false (anon/authenticated × INSERT/UPDATE, trigger present). Run it
   again after **any** change to `profiles` grants — nothing runs it
   automatically. A rolled-back write as a real user confirmed names and
   numbers still save and the flag is refused (`42501`).

The only writer of the flag is now `phone-otp` (service role): the profile
editor / Google completion pop-up (`stampProfilePhone`), and the `claim`
action that redeems a signup verification once the account has a session.
`tests/frontend/phoneVerifiedWrites.test.ts` fails if browser code puts the
flag into a write again.

### The server-side signup link never worked (0 of 18)
`attach` (bind the SMS check to the new account, `c141dc2`, 2026-08-26) never
recorded a binding in production: 18 verified `phone_otps` rows, `claimed_by`
null on all 18. Cause — React stale state: the register page and the signup
modal called `setOtpClaimToken(v.claimToken)` and then passed `otpClaimToken`
to `signUpWithEmail` in the same click; state is not updated until the next
render, so `''` was sent and `attach` was skipped. Fixed in `30b1e44` (a local
variable).

How the 43 verified profiles got their flag (read 2026-12-03): the **27 Google
accounts** were stamped by `phone-otp` itself (server write, through the
completion pop-up). Of the **16 email-signup accounts**, 11 used their code
at signup, which reached the profile only through the browser write (the
localStorage stash); the other 5 used it later, most likely in the profile
editor, which the server stamps. So the browser write removed here was how
signup verifications landed — not how every verified account got its flag. Since the stash only
worked when the confirmation link was opened in the same browser, signups
confirmed elsewhere lost verification.

### Manual correction — 2026-12-03
Profile `344e14ec-556d-43e1-aa8e-d185aa3bf24a` (email signup, 2026-12-01)
passed SMS (`phone_otps` `4dd32588-…`, verified 16:30 UTC) but the profile was
left unverified by the stale-state bug above. Set server-side with the admin
role: `phone_verified = true`, and the OTP row marked `claimed_by` = that
profile, `applied_at` = now, so it cannot be claimed again. Guarded on the
number matching (`phone_key`). Reason: our bug lost a verification the user
had really completed.

### Phase 2 — booking eligibility, live 2026-12-03 (`a3ad9f2`)
The property page knows before the captcha whether the visitor can book
(`src/lib/bookingEligibility.ts`, bog-payment's own rule) and offers the fix
inline: verify / add phone (SMS modal, dates kept), log in (login modal;
Google returns to the listing with dates via `src/lib/authReturn.ts`), or —
for a saved non-Georgian number — "Contact us" (pre-filled contact form) /
"Use a Georgian number". `PHONE_NOT_VERIFIED` and "already registered to
another account" are translated (en/ka/ru). Owner-tested on a Vercel preview
(Google return, signed-out notice, verified captcha, and the full
unverified → SMS → captcha path) before merging.

The contact form behind "Contact us" (and the footer's) posts to
`readdy.ai/api/form/…`. **It delivers:** the owner sent a test on 2026-12-04
and it arrived by email from `notifications@readdy.ai` (via
`tlncnb.readdy.co`). The open point is not delivery but routing: guest
messages pass through a third-party service belonging to the old site
builder, which RentCottage no longer uses — §2 item 24.

### Test-account changes — 2026-12-03 (owner-approved)
The unverified-phone path was tested on the owner's spare Google account
`afc57f99-21bf-4f44-be1e-98e1b97a7bec` (`bla…`, 0 bookings):
- Before: the owner's number (ending 89), unverified.
- For the test: a second owner number (`…128`, free on every account) set
  unverified; the owner verified it through the widget (`phone_otps`
  `804f9628` accepted; `a506ae78` sent, never entered). Both OTP rows since
  marked consumed + applied, claimed_by `afc57f99`.
- After: **no number, unverified** — the exact restore (number ending 89) is
  refused by `enforce_unique_contact`, because that number is on two other
  accounts; the owner chose to leave it empty. `…128` free again.
- Reused 2026-12-04 for the `/profile` display fix: `…128` set unverified
  again (no SMS) — the check itself never happened (Google auto-selected the
  owner's own account on the preview; see below) — then cleared again — `afc57f99`
  ends with no number, unverified; `…128` on no account.

### Finding: one number on several accounts
The owner's number (ending 89) was on **3** profiles despite the uniqueness
rule (`enforce_unique_contact`, `phone_key` = last 9 digits): the owner's
main account (`043d2786…`, Google, verified, 22 bookings), the spare above,
and `3e25d8a1-140f-4365-a808-8e6a936dbfe2` (`lek…`, Google, verified
2026-06-04, 0 bookings). The duplicates predate the trigger or bypassed it.
With another account on the number, `phone-otp` refuses to (re)verify it on
any of them.

Resolved 2026-12-04, owner-confirmed: `3e25d8a1` is a friend of the owner
who signed in on the June SMS test evening (2026-06-04, the first day any
`phone_otps` row exists; signed in once, zero activity since). Its verified
flag was written by the browser, not by an SMS — no code was ever sent to
that number before July. **Manual correction:** phone and `phone_verified`
cleared on `3e25d8a1` (now no number, unverified); the account itself left
alone. With the spare cleared too, the owner's number is on **exactly one
account**, `043d2786` (verified).

Across all profiles: 5 numbers on 10 accounts (2026-12-03) → **4 numbers on
8 accounts** after this (2026-12-04; `group by phone_key(phone) having
count(*) > 1`). The remaining four are not cleaned up; each needs a decision
about which account keeps the number. §2 item 23.

### `/profile` showed "—" for a saved but unverified number — fixed 2026-12-04
The page awaited `ensurePhoneVerification()` (a phone-otp call for every
unverified account) before showing the number, and reset it to `''` from a
cached copy whenever the user object changed. It now shows the number from
the database first (with "not verified" + "verify now"), redeems the signup
binding afterwards (8 s cap), never blanks a loaded number, and shows "…"
until the database answers. Root cause not reproduced (no signed-in session
on this machine).

**Not verified in a browser.** The preview check never saw the target state:
on the preview domain Google kept auto-selecting the owner's own account, so
the `afc57f99` ("Nick Black") profile with `…128` unverified was never
displayed. Shipped on code review and tests alone, as a deliberate owner
decision. The first real confirmation will be an unverified user's
`/profile` in production.

### Still user-writable on `profiles`
`role` and `email` are still writable by the user on their own row.
**Nothing currently trusts `role`**: no RLS policy, SQL function or Edge
Function reads it for authorisation (checked 2026-12-03; admin access is the
`ADMIN_PANEL_PASSWORD` check in `_shared/adminAuth.ts`); it is only displayed
in the admin user list. `email` mirrors `auth.users.email`; the profile page
deliberately no longer writes it. Lock either down the same way before
anything starts trusting it — §2 item 22.

## 1h. Booking abuse limits — live 2026-12-04

Why: the May–June fake bookings (pay-at-property bursts of 4–5 from two
accounts, host contacts revealed twice). Migration
`20261204120000_booking_abuse_limits.sql`, applied 08:25:16 UTC; bog-payment
deployed 08:26:32 UTC (handler.ts sha256 `3b2c760c…`, matches `main`).
Frontend first (`5881e0c`, Vercel). The migration→deploy window was 76 s;
the old bog-payment's one-argument call was verified to reach the new
function over PostgREST throughout.

All in `create_booking_checked(p_booking, p_client_ip_hash, p_test_hatch_skip_limits)`,
under per-account → per-IP → per-property locks:

| Refusal | Rule | HTTP |
|---|---|---|
| `ACCOUNT_BLOCKED` | email in `blocked_emails` with `kind = 'admin_ban'` | 403 |
| `BOOKING_RATE_LIMITED` | ≥5 bookings/h per account, ≥10/h per hashed IP | 429 + `retry_at` |
| `BOOKING_PAUSED` | 3 abandoned card orders in 24 h → 24 h after the third | 429 + `retry_at` |
| `UNPAID_LIMIT` | live unpaid: **3** SMS-verified, **1** otherwise; confirmed pay-at-property counts from 30 days before check-in; SMS accounts' card holds never count and a new SMS card booking skips this check | 409 + `limit` |

- Agencies (validated `corporate_id`) skip everything but the ban.
- **IP:** HMAC-SHA256(first XFF hop, secret `BOOKING_IP_PEPPER`) in
  `booking_client_meta` (service role only). Missing pepper → bookings
  continue without the IP limit, logged.
- **`blocked_emails.kind`** (`admin_ban` / `admin_cleanup` / `bounce`),
  backfilled 5 / 1 / 1. Trigger `blocked_emails_kind`: admin sources
  (`deleted_from_supabase`, `manual_block`) set `admin_ban`; a bounce never
  demotes or rewrites an admin row. All kinds still suppress email.
- **TEST HATCH:** secret `BOOKING_LIMITS_TEST_HATCH_ACCOUNTS` (comma-separated
  account uuids) skips rate/abandoned/unpaid, never the ban; logged and
  recorded in `booking_limit_test_hatch_uses`. **Set 08:47 UTC to one
  account, `043d2786-a73f-4efb-9ca5-635486e0bccb` (owner test account)**;
  unset = closed.
- **Ban vs cleanup (fixed 2026-12-04, was item 27).** Migration
  `20261204130000_blocked_emails_cleanup_kind.sql` (08:50:04 UTC): `kind` is
  derived from `source` only — `manual_block`/`deleted_from_supabase` →
  `admin_ban`, `deleted_cleanup` → `admin_cleanup`, mailer sources →
  `bounce`. A cleanup never lifts or rewrites a ban; a bounce never rewrites
  an admin row. `admin-user-management` (08:50:23 UTC, index.ts/deletion.ts/
  gate.ts hashes match `main`): `delete-user` **requires** `mode: ban|cleanup`
  (no default; refused before the auth user is deleted); `check-email` now
  refuses sign-up **only** for `admin_ban` (before: any row, so cleanups and
  bounces were permanent sign-up bans). Admin panel (`ba94735`): required
  Ban/Cleanup choice, kind badge per blocked row. Live check: ban → blocked,
  cleanup → allowed, bounce → allowed.
- Guest messages (en/ka/ru) in `src/lib/bookingLimits.ts` +
  `property.detail.*`; each says what happened, what to do, "Nothing was charged".
- Live check 08:43 UTC on the test listing `0ea55fdd` (owner account, 3 seeded
  requests, 4th via the site after hCaptcha): refused with the `UNPAID_LIMIT`
  message, nothing written. Listing was approved 08:41–08:44 for the check,
  then hidden again; the 3 seed rows deleted.
- Tests: `supabase/tests/db/booking_limits_test.py` (local PG17),
  `concurrency_test.py`, bog-payment `handler.test.ts`,
  `tests/frontend/bookingLimits.test.ts`.

---

## 1i. `phone_key()` keys the full international number — applied 2026-12-04

Migration `20261204140000_phone_key_international.sql`, applied 09:55:59 UTC
(Migration A of phase 3). Key = `+` and the full number: every Georgian
spelling (`995…`, `5…`, `+995…`, `0…`, `00995…`, spaced) → `+995` + 9 digits;
`+`/`00` numbers kept whole; anything else bare digits, not guessed. Used by
trigger `profiles_unique_contact`, `phone_in_use()`, trigger
`profiles_protect_phone_verification`, index `profiles_phone_key_idx`.

One transaction: lock `profiles` → snapshot old keys → drop index → replace
function → rebuild index → abort (`PHONE_KEY_PREFLIGHT`) unless the partition
of accounts into lines is unchanged. Post-check
(`supabase/tests/db/phone_key_postcheck.sql`) 09:56 UTC: index valid,
index hits 97 = 97 numbers, 93 lines, 0 non-`+995` keys, 4 duplicate groups
(8 accounts, pre-trigger). `phone_verified_test.py --linked` 5/5.

- Rollback: `supabase/rollbacks/20261204140000_phone_key_international.rollback.sql`
  — refuses once two stored numbers share their last 9 digits.
- A Georgian number typed `+5…` (no 995) is now a different key from `5…`;
  none stored. New-input validation belongs in phase 3's phone-otp.
- Tests: `supabase/tests/db/phone_key_test.py` (local PG17).

---

## 1j. `verification_method` — Migration B, applied 2026-12-04 10:15:28 UTC

`20261204150000_verification_method.sql`. How an account proved itself:

| `profiles.verification_method` | Meaning | Set by |
|---|---|---|
| `sms` | passed SMS on a +995 number — **exactly when `phone_verified`** | derived by trigger from the flag (any role); phone-otp unchanged |
| `email` | confirmed account email + full `+` non-Georgian number | server only (phone-otp, phase 3) |
| null | neither — cannot book | |

- Not user-writable: no column grant (anon/authenticated), and trigger
  `profiles_protect_phone_verification` refuses a user statement touching
  either column; a user changing to a different number (by `phone_key`)
  loses **both** flag and method; re-spelling keeps them.
- CHECK constraints (every role, postgres too): `profiles_verification_method_values`,
  `profiles_sms_method_is_the_flag`, `profiles_sms_only_georgian` (flag ⇒ +995),
  `profiles_email_method_not_georgian` (email ⇒ `+` number, not +995). So a
  +995 number can never be on the email path, and an account holding an
  SMS-verified Georgian number holds `sms`, never `email`.
- `bookings.guest_verification_method`: copied from the guest's profile by
  trigger `bookings_guest_verification_method` at insert (whatever the writer
  sends), never changed after; null for the 67 older bookings. Inserting a
  `pay_at_property` booking for an `email` guest raises
  `EMAIL_METHOD_CARD_ONLY` (control 1 backstop; bog-payment refuses first).
- Backfill: 43 `sms` = 43 verified, 0 mismatches. `phone_verified_test.py
  --linked` now 18 checks (both columns' grants, 4 constraints, both
  triggers), all pass. Rolled-back check on production: server setting
  `email` on the owner's verified account → stays `sms`; dropping the flag to
  force it → `profiles_email_method_not_georgian`; as the user → 42501.
- Tests: `supabase/tests/db/verification_method_test.py` (local PG17; 9
  mutants, all caught).
- **phone-otp deployed 10:20:16 UTC** (`6d4c47f`; index.ts `8487049d…`,
  international.ts `a67d5824…`, both match; `verify_jwt` false kept). New
  action `set-international`: signed-in + **confirmed email (auth.users)** +
  not SMS-verified → full `+` non-Georgian number, libphonenumber-js
  1.13.18 `/max` valid, stored E.164 (= `phone_key`), `verification_method =
  'email'`; write filtered on `phone_verified = false`. +995 always refused;
  bare numbers never guessed; uniqueness via `phone_in_use` as for SMS. SMS
  actions unchanged. Smoke test: unauthenticated → 401 `NOT_SIGNED_IN`;
  send/verify with a bad number → 400 as before. Backup of the previous
  build (= `c141dc2`) was taken before deploying. Not yet exercised with a
  real session — that happens on the frontend preview.
- **bog-payment deployed 10:23:12 UTC** (`dbc32b0` + `ee6f976`; handler.ts
  `158700c8…`, index.ts and the 4 `_shared` files match; `verify_jwt` false
  kept; previous build = `5bea90e`, backed up). `bookingIdentity()`: `sms`
  whenever `phone_verified` (wins over any method value), `email` only for
  `verification_method = 'email'` on a stored `+` non-+995 number, else
  `PHONE_NOT_VERIFIED`. **Control 1:** email-method + anything but `pay_now`
  → 403 `EMAIL_METHOD_CARD_ONLY`, before the property's own rule; TEST HATCH
  and agencies do not lift it; the trigger backstop maps to the same 403.
  Smoke test: create-order without a session → 401.
- **booking-handler deployed 10:25:49 UTC** (`3cbe847`; handler.ts
  `471decd0…`, templates.ts `f7b61d4f…`, index.ts, `_shared/telLink.ts` and
  the 4 other `_shared` files match; `verify_jwt` false kept; previous build
  = the commit before, backed up). `_shared/telLink.ts`: one `tel:` formatter
  (same reading as `phone_key`; Georgian shapes → `+995…`, `+`/`00` kept, no
  link when unreadable). Contact reveal finds the guest by `customer_id`
  (email fallback only without one). Host reveal email: "სტუმრის
  ვერიფიკაცია" line from `bookings.guest_verification_method` (none for
  old bookings). Smoke test: cron action without the secret → 401.
- **Next: frontend** (country picker, `set-international`, eligibility,
  card-only messaging, host badge, `BookingCard` tel link) on a Vercel preview.

## 1k. Only SMS-verified numbers are unique — applied 2026-12-04 17:19:36 UTC

Owner decision 2026-12-04: "Uniqueness applies only to SMS-verified numbers.
Unverified and email-method numbers reserve nothing." Migration
`20261204210000_phone_unique_sms_verified.sql`:

- `enforce_unique_contact()` checks the phone only when the row ends up
  `phone_verified` (and the number changed or it just became verified), and
  only against other verified rows. Email check unchanged.
- Trigger `profiles_unique_contact` now `BEFORE INSERT OR UPDATE OF phone,
  email, phone_verified` (before: `phone, email`), so a flag-only update that
  verifies a number is checked.
- `phone_in_use()` (sign-up availability, phone-otp before stamping,
  set-international) is true only for another account's SMS-verified number.
- **Grandfathered:** 3 numbers were already SMS-verified on two accounts each
  (the §1g "4 numbers on 8 accounts" minus one unverified pair). Left
  verified; the migration raises a NOTICE counting them. Which account keeps
  each number is the owner's call (§2 item 23). Pairs by masked key:
  `…529` fcc83551 / aeb8e545 (both 2026-07-07, 0 bookings, same day — looks
  like one person twice); `…395` b3f6fba1 (10 bookings, last 2026-07-30) /
  dbbdd34a (1 booking, 2026-04-24); `…192` 734fdad5 (host, 1 listing) /
  f3d986af (2026-08-15, 0 bookings).
- Tests `supabase/tests/db/phone_unique_sms_test.py` (21 checks, 5 mutants
  caught). Live post-check: trigger def as above, `phone_in_use` verified-only,
  43 verified profiles unchanged, anon has no execute.

### Manual correction 2026-12-04 18:58 UTC (owner-decided)
Cleared phone, `phone_verified` and `verification_method` on the second account of each shared verified number; accounts and bookings untouched. Reason: one SMS-verified number must belong to one account (§1k); the owner chose the keeper.
- `…529`: kept fcc83551, cleared aeb8e545 (same-day duplicate, 0 bookings).
- `…395`: kept b3f6fba1 (10 bookings), cleared dbbdd34a (1 booking).
- `…192`: kept 734fdad5 (host with a listing), cleared f3d986af (0 bookings).
Guarded SQL (aborts unless still verified on the keeper's number). After: 0 shared verified numbers, 40 verified profiles.

### Contact phones on become-host / corporate validated at the source — deployed 2026-12-04 19:00 UTC
`_shared/contactPhone.ts`: Georgian shapes → `+995`+9 digits; other countries via phone-otp's `classifyInternational` (foreign hosts welcome); anything else 400 `INVALID_PHONE` / `MISSING_PHONE`. Stored as E.164 (host_phone used to be stored as typed, 7 formats; it also went unescaped into the admin email). property-application-handler `6e9b7ba9…`, corporate-application-handler `ac533a3c…`, contactPhone.ts `823d050e…` verified by hash; previous builds = repo HEAD before (`bb9f9fa9…`, `68c727db…`). Smoke: bad number → 400 INVALID_PHONE. Existing host_phone rows backfilled 2026-12-05 (below).

### host_phone converted to E.164 — applied 2026-12-05 07:49:07 UTC
Migration `20261205090000_host_phone_e164.sql` (owner request): the old as-typed `host_phone` rows → `+995` + 9 digits, with the same Georgian rules as `_shared/contactPhone.ts`, written in SQL (no numbers in the repo). Every change and every refusal recorded in `ops.host_phone_backfill` (before/after; undo statement in the migration header). Guards: only `+995`+9 results, ≤ 100 changes. Dry run on a local copy of all 146 values matched `contactPhone()` exactly. Tests `supabase/tests/db/host_phone_e164_test.py` (5/5 mutants caught).
Result: 74 converted, 67 were already E.164 → 141 of 146 in one format. **5 left for the owner, untouched:**
- 71331f5f approved "კოტეჯი მთასთან და მდინარესთან ახლოს" — two numbers in one field ("… ან …").
- 830f0af2 approved "რაჭის მყუდრო სახლი" — `+955…` (likely a 995 typo; not guessed).
- f4196670 approved "Heaven Shalauri" — `+995` + 8 digits (one short).
- 565ea5ce rejected "trarsa" — 11 bare digits.
- 7027bb59 rejected "Wooden House Kopiti" — `+995` + 8 digits.

## 1l. Phase 3 frontend — on preview branch `phase3-intl-phone` (not live)

Country picker (`src/components/ui/PhoneInput.tsx`; Georgia first, 245
countries from a static table tested against libphonenumber-js 1.13.18; the
library loads lazily, 253 KB chunk, only to check a non-Georgian number) on
register, the signup modal, `PhoneVerifyModal` and `/profile`, and on
`ExperienceBookingForm` (it writes its own `customer_phone`; now validated,
stored `+995 …` or E.164). `BookingCalendar` also writes its own phone but is
imported nowhere (dead code), left alone.

- Georgian → SMS as before. Other countries → no SMS: sign-up stores the
  E.164 number unverified; `ensurePhoneVerification()` calls
  `set-international` once the email is confirmed (first sign-in). Signed-in
  users (modal, profile save) call it directly.
- The browser runs the server's own `classifyInternational()` (imported from
  `supabase/functions/phone-otp/international.ts`) and a `bookingIdentity()`
  tested case-for-case against bog-payment's.
- Eligibility: email-method → eligible, card only. The widget hides pay at
  property and says why; on a pay-at-property-only listing it explains and
  offers contact instead of Book. `EMAIL_METHOD_CARD_ONLY` handled.
  `ProfileCompletionGate` accepts email-method numbers.
- 2026-12-05 (`f6b9774`): picker also on become-host and corporate (default +995, any country, E.164; server check §1k "Contact phones" is live). Host bookings list shows a "Verified by SMS / by email" badge from `bookings.guest_verification_method` (no contact details). Guest `BookingCard` host link uses `_shared/telLink.ts`; no link when unreadable. Picker number field has an aria-label; placeholder = sample number of the picked country.
- Keyboard check (Playwright, local): Tab reaches the picker ("Country code"), then the number field ("Phone number"); placeholder and validation follow the country. Changing the country by keyboard could NOT be automated: headless Chromium on macOS can't drive the native select menu — owner to confirm by hand.
- Admin `ExperienceBookingsPanel` tel links now use the shared formatter (branch). `host_phone` backfilled (above).
- become-host and corporate forms: unchanged, and **nothing stops a
  non-Georgian** — no phone validation client- or server-side; only admin
  approval gates them.

---

## 1m. Storage cleanup — live 2026-12-24

**One-off:** 1,157 unreferenced files (170,277,671 bytes) were deleted from
`property-photos` and `experience-photos`; the total went from 711.6 to
541.3 MB. All 422 originals are in `~/rentcottage-photo-backup` (sha256
checked against its manifest). The 27 experience photos are in
`~/rentcottage-photo-backup-experience-photos`.

**Where they came from:** mostly repeated `/become-host` submits. Each retry
uploaded every photo again. The fix (`uploadedPhotos` in
`become-host/page.tsx` reuses what is already uploaded) is on preview branch
`fix/become-host-photo-reuse`, **not live**, awaiting the owner's click-through.

**Ongoing** (migrations `20261224180000`, `20261224180100`; function
`storage-cleanup`):

| Job | UTC | What |
|---|---|---|
| `storage-cleanup-queue` | `20 1 * * *` | files a row stopped using, queued by the `queue_removed_photos` triggers on `property_applications`, `property_activities`, `experiences`, `profiles` |
| `storage-cleanup-sweep` | `40 1 1 * *` | anything unreferenced and older than 7 days |

- The daily job runs after the nightly rebuild (23:10 UTC), so published pages
  never point at a deleted file.
- References are re-checked right before deleting, in every column of every
  table in `public` and `ops` plus `auth.users`. `ops.social_photo_sizes` is
  not a reference: it is a cache.
- The sweep refuses to run if it wants more than 50 files and over 25% of a bucket.
- `social-videos` is left to `reel-cleanup`.
- Runs: `select * from ops.storage_cleanup_runs order by id desc;` (no
  `finished_at` = failed). Files: `ops.storage_deletions`.
- Dry run: `select ops.run_storage_cleanup('sweep', true);`
- Tests: `supabase/tests/db/storage_cleanup_test.py`,
  `supabase/functions/storage-cleanup/handler.test.ts`.

**Rejected listings** (migrations `20261224190000`, `20261224190100`):
`property_applications.rejected_at` is set by a trigger on every rejection and
cleared if the listing leaves `rejected`. The daily job `rejected-photos-90d`
(`10 1 * * *`) empties `photo_urls`/`cover_photo_url` 90 days later, and the
queue job deletes the files the next night. The listing row stays. The 31
rejected listings that had photos were cleared by hand on 2026-12-24 (405
files, 49.6 MB; total then 491.7 MB). Their old URLs are in
`~/rentcottage-rejected-photo-urls-2026-12-24.json`, the photos in the backup.

**Free-plan limits:** the grace period ended 2026-12-24, so going over any
quota can now return 402. The 17 Nov–17 Dec cycle used 4.93 of 5 GB cached
egress, 3.9 GB of it on 27 Nov, the day of the photo backup and compression.
Do not bulk-download the bucket on the Free plan.

---

## 1n. Photo sizes — 800px copy for phones (live 2026-12-25)

Every photo has three WebP copies: `-400`, `-800` (new) and `-1600`. All 962
live photos got their `-800` file on 2026-12-24, made from the local backup.
The code was merged to `main` on 2026-12-25.

- Phones (up to 767px wide) load `-800` for the listing's main photo and the
  full-screen gallery. Larger screens still load `-1600`.
- `srcset` is not used on purpose: browsers multiply by the pixel ratio, so a
  3x phone would still pick 1600.
- The admin panel, host dashboard and listing activities no longer load
  full-size originals for small previews.
- Photos added in the admin Photo Manager now get all three copies. Before,
  they got none, so visitors downloaded the original.
- `/book-experience` still loads originals. Its bucket has no copies, and there
  are no experiences today.
- The storage cleanup (§1m)
  recognises `-800`. Any new size must be added there **before** files are
  uploaded, or the monthly sweep deletes them.

---

## 2. Open follow-ups

1. **Cancelled pay-now test** — the cancelled pay-now booking attempt was never
   re-tested after the Phase 2 no-overlap work. Marked pending at the time of
   the block-tables deploy.
2. **`refund_pending` → `refunded` reconciliation** — refunds are marked pending
   and never reconciled to a final state; nothing closes the loop today.
3. **`privacy_test.py` date-dependent fixture bug** — the `single-day block`
   spot check fails whenever "today" is 11–12 days before month end, because the
   seeded month-rollover block collides with the dates the spot check assumes
   are free. Pre-existing, not a product bug; the 120-day RPC-vs-server
   comparison in the same test still passes.
4. **Admin password in `sessionStorage`** — the admin session *is* the password
   (`rc_admin_pw`); any XSS on the admin origin yields the password itself, not
   just a session. A short-lived token issued by `verify-admin` would fix it,
   but touches every admin panel.
5. **Booking.com calendars #2 and #4 need new links** — those two iCal URLs are
   dead; the host must re-export them from Booking.com.
6. **`property-photos` path scoping** — anon may still INSERT anywhere in the
   bucket (no overwrite, no delete). Per-application path prefixes would scope
   it, but that changes the become-host submission flow.
7. **`experience-photos` bucket limits** — the bucket has no
   `allowed_mime_types` and no size limit; validation lives only in the
   `create-experience-photo-upload-url` action.
8. **The GitHub repo is public** (`rentcottage/recottage-latest`).
   `rentcottage/rentcottage-reels` is **private** and must stay that way — see
   the upload-URL note in §1c.
9. **Consent + unsubscribe missing** — there is no consent/opt-in column
   anywhere in the database and no unsubscribe mechanism in the code, while the
   published privacy policy promises both. Required before **any** marketing
   email goes out (EU guests + Georgian data-protection law). n8n phase 1 is
   listing data only and does not touch this.
10. **Renew the GitHub token `n8n-reels-dispatch` by mid-December 2026** (90
    days from 2026-09-20). When it lapses the Reels workflow stops dispatching
    and n8n will surface it as a 401 on the dispatch node, not as a render
    failure.
11. **Music licences in `rentcottage-reels/music/` are unconfirmed.** Three
    tracks with Pixabay-looking filenames. `render.py` picks at random from
    whatever is in the directory, so an unusable track can simply be deleted —
    no code change. Confirm before the reels reach a wider audience.
12. **`reel-cleanup` has never actually deleted anything yet.** The first
    objects become eligible 2026-09-23. Watch the first real run: it is the one
    path in this feature that removes data.
13. **`available-weekend` has no caller.** The action is live but no n8n
    workflow uses it. Until one does, the only thing exercising it is the test
    suite.
14. **`available-weekend` has never run against production data.** Its logic
    was checked by re-deriving the counts in SQL (§1d), not by calling the
    endpoint, because this machine does not hold `N8N_DATA_SECRET`. The first
    real call is still the first real call.
15. **"3 JPEG photos" is not a filter.** `min_photos` counts de-duplicated
    photos of any format. If JPEG specifically matters for the renderer, that
    is a new parameter, not a tweak.
16. **101 listings x 1 RPC each, twice a week.** Fine now; the 300-probe cap
    and the 8-wide batching are what keep it fine. If the catalogue grows past
    a few hundred, this action wants a single set-returning SQL function
    instead — which would be a migration, and was deliberately not written.
17. ✅ **DONE — the Vercel deploy hook and nightly rebuild are LIVE**, running
    at **03:00 Asia/Tbilisi** (23:00 UTC) since **2026-09-22**. Confirmed on
    2026-09-26 in the Vercel dashboard: the four most recent production
    deployments are all "Created: **Deploy Hook**", hook **`nightly-rebuild`**,
    branch `main`, rebuilding `358ab9f`. The latest was created
    **2026-09-24 23:00:07 UTC** and was live at 23:00:31 UTC (22 s build).
    - **Why it exists.** `scripts/prerender.mjs` and the sitemap read
      `public_properties` at BUILD time, so a database edit — a host dropping
      a pin, a title fix, a new approved listing — is invisible to crawlers
      until something builds. This bit on 2026-09-21. **An empty commit does
      not work** (`274d4a5` never built; Vercel deduplicates an identical git
      tree).
    - **It works.** On 2026-09-26 the live sitemap had 144 URLs, 105 of them
      `/property/`, and `public_properties` returned exactly 105 rows with the
      same ids both ways.
    - ⚠️ **The GitHub deployments API does not record hook rebuilds.**
      `gh api repos/rentcottage/recottage-latest/deployments` still shows the
      2026-09-21 push as the newest production deployment. **The Vercel
      dashboard is the source of truth for what is deployed**: open the
      deployment and look at "Created", or read `meta.deployHookName` from
      `/api/v13/deployments/<dpl_id>` in a logged-in vercel.com tab.
    - The sitemap's static-page `<lastmod>` is the build date **in UTC**, so
      a 03:00 Tbilisi build is stamped with the previous day. That is
      expected, not a stale build.
    - The hook URL is a **secret**. Anyone holding it can trigger unlimited
      production builds, and it carries no authentication of its own. It
      belongs in a scheduler credential only, never in this repo or in a node's
      URL field. *What calls it was not verified from this machine* — the
      dashboard only shows that the hook fired, on time, every night.
    - It fires at exactly 03:00 Tbilisi, well clear of the 11:00 and 20:00
      social posts and the Tue/Fri 18:00 reels, and after `available-weekend`
      rolls its weekend at Tbilisi midnight.
    - A rebuild has **no user-visible downtime**: Vercel builds to a new
      immutable deployment and flips the production alias atomically only on
      success; a failed build never flips. Content-hashed assets mean a page
      loaded mid-flip keeps working, and `lazyPage()` in
      `src/router/config.tsx` already handles a stale chunk with a one-shot
      reload.
18. **`supabase/functions/**` still carries the old brand spelling.** 13 files,
    **44 occurrences** of `RentCottage.Ge`, excluded from `3c71203` because
    changing them means **redeploying 13 production functions** — they are
    transactional e-mail copy plus one iCalendar `PRODID` in
    `ical-export/handler.ts` (`//RentCottage.Ge//Availability//EN`) that
    Booking.com and Airbnb parse as a machine identifier, not display text.
    Decide separately whether the PRODID should change at all. Files:
    `property-application-handler` (11), `corporate-application-handler` (8),
    `admin-host-actions` (8), `resend-approval-email` (3), `host-broadcast` (3),
    `experience-booking-notify` (3), `ical-export` (2 + 1 in its test),
    `booking-reminders/templates` (2), `booking-handler/templates` (1),
    `bog-payment` (1). **Still excluded as of 2026-09-26.**
19. **100 of 101 listings still have no coordinates**, and 94 have no street
    address. The JSON-LD omits `geo` and `streetAddress` rather than inventing
    them, so those pages publish a thinner entity than they could. The map pin
    picker (§1e) and the host e-mail campaign are what close this.
    **The host map-pin e-mail has NOT been sent** (as of 2026-09-26).
20. **Reels: blurred-fill framing for wide photos — not started.** A landscape
    photo is cover-cropped to 9:16, which keeps well under half of its width.
    A blurred copy of the photo behind the whole, uncropped image would show
    the full frame. Change it in `prepare_photo()` in `rentcottage-reels`, the
    one place every photo is framed since `1a440e4`.
21. **n8n: poll the render before publishing — not started (owner, n8n
    side).** n8n publishes `public_url` after a fixed wait whether or not the
    render succeeded, so a failed render becomes a silent non-post that only
    shows up as a Meta error. The workflow should poll
    `GET /repos/rentcottage/rentcottage-reels/actions/runs?event=workflow_dispatch`
    for the dispatched run and publish only if it concluded `success`. The
    renderer already fails loudly and opens an issue (§1a); this closes the
    loop on the n8n side. The stray trailing `"` in the Meta URL is also
    introduced inside n8n (§1a).
22. **`profiles.role` and `profiles.email` are still user-writable** (§1g).
    Harmless today because nothing trusts them; revoke them like
    `phone_verified` before anything does — e.g. an RLS policy or function
    checking `role = 'admin'` would be self-grantable.
23. **4 phone numbers are on 8 accounts** (§1g; was 5 on 10 — the owner's
    number was resolved 2026-12-04). None of those accounts can (re)verify
    the number while another holds it. Decide per number which account keeps
    it; the remaining four are unchanged.
24. **Guest contact messages route through readdy.ai** (§1g). The contact
    form (footer and the booking widget's "Contact us") posts to
    `readdy.ai/api/form/…` and arrives from `notifications@readdy.ai` — it
    works (owner test 2026-12-04), but it is a third-party service from the
    old site builder that RentCottage no longer uses, holding guest names,
    emails and messages. Move the form to our own endpoint (e.g. an Edge
    Function sending through the same mail provider as booking emails).
25. **Control 7 — host contacts revealed too early (not built).** On host
    approval `booking-handler` calls `revealContactsForBooking` at once,
    paid or not, however far off check-in (how the May attacker got two
    hosts' details). Change: reveal at approval only if the booking is paid
    or the guest is SMS-verified; otherwise send the host's contacts with
    the existing night-before email, only if the booking is still confirmed
    — **including unpaid pay-at-property stays** (owner decision 2026-12-04:
    the host must reach a guest arriving tomorrow). The host still gets the
    guest's details as today. One rule, tested both ways; booking-handler
    deploy with hash check.
26. **Phase 3 (foreign guests) in progress.** Migrations A/B, phone-otp,
    bog-payment, booking-handler and SMS-only uniqueness (§1k) are live;
    frontend on preview branch `phase3-intl-phone` (§1l) awaiting owner test. Control 1: email-method guests pay by
    card only. The two pay-at-property-only listings are Twin Villa in
    Sager (`89ab859e`) and კოტეჯი ჟა ღე (`9da5f832`), both 0 bookings.
27. ~~Future admin "cleanup" deletions become bans~~ — **resolved
    2026-12-04** (§1h "Ban vs cleanup").
28. **Hosts cannot delete photos from their own listing (queued, not built;
    owner 2026-12-24).** `HostPropertyEditModal` can only add photos and set
    the cover, so hosts re-submit the whole form instead. Needs a remove
    button that updates `photo_urls` (and moves the cover if it was removed),
    and a minimum photo count. Files need no extra work: the
    `queue_removed_photos` trigger deletes them (§1m).

---

## 2a. Working copy — the owner's WIP branch

The owner's in-progress frontend work lives on the **local-only** branch
**`wip/owner-frontend`** (commit `6838f16`, 33 files: frontend, i18n, and the
whole of `docs/`).

- It has **no upstream** and **must never be pushed**. Last checked
  2026-12-04: still `6838f16`, no upstream, no `wip*` branch on origin, and
  no remote branch contains the commit.
- **Don't assume `main` equals `origin/main`. Check it.** On 2026-12-04 the
  local `main` was 13 commits behind until it was fast-forwarded. Run `git
  fetch && git status -sb` first. The working tree also holds untracked
  owner files (`docs/booking-com-dead-links.md`,
  `docs/seo-baseline-2026-09-21.md`, `preview-higgsfield/`) and a stash
  (`feat/cottage-cards WIP`). Leave them alone.
- `docs/STATE.md` is **now tracked on `main`** (committed 2026-09-21 by owner
  request). **The other twelve files in `docs/` remain untracked and live only
  on `wip/owner-frontend`**; they are not in the working tree. Restore them
  with `git checkout wip/owner-frontend -- docs/ && git reset docs/` if you
  want the directory whole again — and note that `git reset docs/` would now
  also unstage this tracked file, so reset the other twelve by name.
- In this repo, stage only the specific files you changed, by explicit path.
  Never `git add -A`, `git add .`, or `commit -a` — a blanket add sweeps the
  owner's half-done work into an unrelated commit.

### Conflict status as of 2026-09-21: **7 files, 12 hunks**

| File | Hunks |
|---|---|
| `src/pages/home/page.tsx` | 4 |
| `src/pages/property/page.tsx` | 2 |
| `src/pages/property/components/BookingWidget.tsx` | 2 |
| `index.html` | 1 |
| `src/i18n/messages/en.ts` | 1 |
| `src/i18n/messages/ka.ts` | 1 |
| `src/i18n/messages/ru.ts` | 1 |

The four one-hunk files are all the same trivial shape: a one-character brand
casing change against a block that branch rewrites or deletes. Resolution rule
— take the branch's version of the line, then lowercase the `.Ge`;
`tests/frontend/brandSpelling.test.ts` fails if that is forgotten.

**`docs/STATE.md` will become an eighth conflicted file.** It was committed to
`main` on 2026-09-21 and `wip/owner-frontend` carries its own copy (+135 lines
against the old base). When resuming that branch, take this version — it is
newer and records everything through `3c71203`.

`src/i18n/messages/content.ts` is **clean** despite both sides touching it:
the changed lines are 13+ apart (this side 28/78/382/430/730/778, the branch
51/91/404/443/752/791) and never share a context window.

### ⚠️ How to measure this — the earlier numbers were wrong

Conflict counts reported before 2026-09-21 evening were produced by running
`git merge-tree` and counting `<<<<<<<` markers. **That method silently misses
modify/delete conflicts**, which produce no inline markers at all. It reported
3 files / 7 hunks when git's own merge reported **7 files**.

It was caught on `src/i18n/messages/ka.ts` line 116 — `why: 'რატომ
RentCottage.Ge?'`. This side *modifies* that line; the branch *deletes* it as
part of removing lines 116–124. A textbook modify/delete, invisible to marker
counting.

**Use a real merge in a throwaway worktree instead**, which never touches the
branch:

```sh
WT=$(mktemp -d)
git worktree add -q --detach "$WT" HEAD
git -C "$WT" merge --no-commit --no-ff wip/owner-frontend
git -C "$WT" status --porcelain | grep -E '^(UU|AA|DU|UD|AU|UA|DD)'
for f in $(git -C "$WT" status --porcelain | awk '/^UU/ {print $2}'); do
  echo "$f $(grep -c '^<<<<<<<' "$WT/$f")"
done
git -C "$WT" merge --abort
git worktree remove --force "$WT"
```

`UU` is a content conflict; `DU` / `UD` are the modify/delete cases the old
method missed.

---

## 3. Deploy conventions

- **GitHub: the `rentcottage` account only.** No account switching. Never
  force-push.
- **Supabase CLI: `/opt/homebrew/bin/supabase`** (not on `PATH`). Login is done
  by the owner through the browser flow in a regular Terminal window; `supabase
  login` cannot run inside the agent harness (non-TTY).
- **Migrations: `supabase db query --linked --project-ref fkjkyzpunatzkovqxyzp -f <file>`.**
  Every migration is written to be safe to re-run.
  **Never `db push`, never `migration repair`** — the remote history does not
  match the local `supabase/migrations` list, and those commands would try to
  reconcile it.
- **Functions: `supabase functions deploy <fn> --project-ref fkjkyzpunatzkovqxyzp --use-api`**,
  keeping each function's `verify_jwt` as declared in `supabase/config.toml`.
  Verify with `functions download` + hash comparison, never with the version
  counter.
- **Frontend**: Vercel auto-deploys on push to `main`. A backend-only commit
  still triggers a (no-op) rebuild — confirm it reports success. The
  `nightly-rebuild` deploy hook also rebuilds `main` at 03:00 Tbilisi. Check
  deploys in the **Vercel dashboard**, not the GitHub deployments API, which
  never sees hook rebuilds (§2 item 17).
- **Order that has worked**: additive migrations → functions → frontend →
  restrictive migrations (revokes/policies), with probes after each step.
- Local SQL tests run against a disposable Postgres 17 in the session scratchpad
  (socket `/private/tmp/rcpg`, port 55432), never against production. Stop it
  when done: `pg_ctl -D /tmp/rcpgdata stop`.
- **Reels renderer**: `python3 render_test.py` before pushing, and render a
  local preview with `--out` rather than dispatching the workflow. The workflow
  is dispatch-only, so a broken render otherwise surfaces mid-schedule.
- **Pushing `.github/workflows/**` needs the `workflow` OAuth scope** on the
  `gh` token. Without it the push is rejected with "refusing to allow an OAuth
  App to create or update workflow … without `workflow` scope"; fix with
  `gh auth refresh -h github.com -s workflow` in a real Terminal.
