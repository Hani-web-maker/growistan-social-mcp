# Video: conversion and publishing

Issues #15 (video publishing) and #31 (transcoder). Code: `src/media/video.ts`,
`src/media/sandbox.ts`, `src/worker/renditions.ts`, `src/db/migrations/003_video.sql`, the
adapters in `src/adapters/`.

## Formats and rules

Video rules live in `src/rules/platforms.ts` (`PlatformRules.video.formats`), one entry per
publishing format, each fact with its source:

| Platform  | Formats                     | Source                                                                                                                                          |
| --------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Facebook  | `feed` (Page video), `reel` | https://developers.facebook.com/docs/video-api/guides/publishing, .../reels-publishing, https://www.facebook.com/business/help/1197310377458076 |
| Instagram | `reel`, `carousel_item`     | https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media                                             |
| LinkedIn  | `feed`                      | https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api                                                     |

A post picks a format with `per_platform.<platform>.format` (`feed` or `reel`); otherwise the
platform default (`reel` on Instagram, `feed` elsewhere); a video inside an Instagram carousel
uses `carousel_item`. `validate_post` checks length per format and reports the conversion that
will happen (`needs_rendition`, auto-fix).

## One output profile

Every video is re-encoded, whatever it arrived as, to a profile all three platforms accept:

- MP4, `+faststart` (moov first), metadata and chapters stripped;
- H.264 High, level 4.2, yuv420p, constant frame rate clamped into the format's band
  (unknown → 30), closed GOPs of 2 s, no scene-cut keyframes;
- long side ≤ 1920 (our cap; LinkedIn allows 4096 but the gain is invisible in a feed), short
  side ≥ the format minimum (Facebook Reels: 540, upscaled if needed);
- outside the format's aspect band: centre crop to the recommended ratio (Reels 9:16);
- bitrate: 0.1 bit per pixel per frame (at least 600 kbps), capped by the format's maximum and
  by what fits the size limit for the duration (90% of the limit, for container overhead);
  below 250 kbps the conversion is refused (`cannot_compress`: trim the video);
- AAC-LC 48 kHz stereo 128 kbps; loudness normalised with ffmpeg `loudnorm` (EBU R128) to
  **-14 LUFS integrated, -1.5 dBTP**. -14 LUFS is our choice: the big platforms normalise
  playback near that level, so quiet phone clips stop sounding weak next to other posts.
- a JPEG cover frame at 1 s (or mid-clip for short clips), used as the Instagram Reel
  `cover_url` and the LinkedIn thumbnail.

**Deterministic output.** Same input + rules + ffmpeg build → the same bytes (tests compare
SHA-256 of two runs). That needs `-fflags +bitexact`, `-flags +bitexact` on both encoders,
stripped metadata, and x264 **average bitrate without VBV**: measured on ffmpeg 6.1, x264's
VBV rate control (`-maxrate/-bufsize`) gives different bytes on every run with frame threads,
while ABR without VBV is repeatable. The size check after encoding keeps the size guarantee.

## Sandbox (threat: hostile media files)

ffmpeg parses untrusted files, so (`src/media/sandbox.ts`, `src/media/video.ts`):

- argv only (no shell), stdin closed, empty environment (PATH, HOME=job dir, LC_ALL): no tokens,
  keys or database URLs reach the child (unit-tested);
- `prlimit`: address space (`VIDEO_MEMORY_MB`), CPU seconds (timeout × threads), largest file
  written, 64 open files, no core dumps; wall-clock `VIDEO_TIMEOUT_MS` then SIGKILL;
- the demuxer is forced from magic bytes (`mov` for `ftyp`, `matroska` for EBML); anything else
  (HLS playlists, ffconcat scripts, image sequences, text) is refused before ffmpeg runs;
- `-protocol_whitelist file` and `-enable_drefs 0` (MOV external references off): ffmpeg can
  read only the one input file, never the network or other local files (tested with a playlist
  that points at `file:///etc/passwd`);
- each job works in its own `mkdtemp` directory (mode 0600 files), removed afterwards;
- the import-time probe uses the same sandbox.

The container runs as the unprivileged `node` user (Dockerfile), which bounds the rest.

## Where conversions run

Converting takes seconds to minutes, so it never runs in a request or in the publisher:

1. `create_post` (not drafts) and `prepare_media` insert a `pending` row in `media_renditions`
   (unique per media × platform × variant × rules version) and `NOTIFY` the worker.
2. The worker's video loop (beside the publisher, `VIDEO_CONCURRENCY` at a time) claims rows with
   `worker_claim_renditions` (SECURITY DEFINER, `gsm_worker` only) and a lease of
   `VIDEO_TIMEOUT_MS + 5 min`, then works inside that brand's RLS scope.
3. Content problems (unreadable, too long, cannot fit) → `failed` with the reason, at once.
   Infrastructure problems (storage, disk) → lease released, retried after 2 minutes. A job
   claimed `MAX_ATTEMPTS` (3) times fails for good (a poison file cannot loop).
4. Writes are fenced on `lease_owner`; a job that lost its lease deletes its uploads.

The publisher asks for the rendition; while it is `pending` the target is deferred
(`retry_wait`, code `media_processing`, no attempt used); `failed` fails the target with the
reason and a fix.

Memory: originals stream from storage to the job dir and results stream back
(`getPrivateToFile`, `putPublicFile`); chunked uploads read one part at a time
(`getPublicRange`). Reel uploads send the whole rendition in one request; the size cap per
format (Reels 1 GB, Instagram 300 MB, at the bitrates above usually far less) bounds that.

## Uploads and processing (never a blocking wait)

Each adapter checkpoints every step, and every checkpoint save extends the publish lease.
Processing on the platform is checked once per worker visit: not ready → `defer` (30 s), the
target keeps its place without using an attempt. The 6-hour "missed" rule does not apply to a
publish already under way (checkpoint not empty); instead each adapter bounds processing
(Facebook 2 h, Instagram 1 h, LinkedIn 2 h) and then asks a human (`processing_timeout`).

- **Facebook Page video**: `upload_phase=start` → `transfer` chunks (≤ 8 MB, offsets from Meta,
  next offset checkpointed: a retry resumes at that offset) → `finish` (the irreversible call,
  `publish_call_at` first) → status checks. A rejected session is dropped and restarted.
- **Facebook Reel**: `/video_reels` start → one rupload (`offset`/`file_size` headers; resent
  from 0 on retry, same video id) → finish with `video_state=PUBLISHED` → status checks.
- **Instagram Reel**: container with `media_type=REELS, upload_type=resumable` (+ `cover_url`)
  → rupload to `/ig-api-upload/{ver}/{container}` → `status_code` checks → `media_publish`.
  Carousel videos are `media_type=VIDEO` children fetched from our public URL.
- **LinkedIn**: `initializeUpload` (byte ranges + upload URLs) → PUT each part, ETag
  checkpointed per part (resume at the next part) → thumbnail → `finalizeUpload` with ETags in
  order → status `AVAILABLE` → post with `content.media.id`. `PROCESSING_FAILED` clears the
  upload so a retry starts fresh.

Exactly once: a video is one platform object, so finishing it again after a lost response
cannot create a second post. Facebook's reconcile asks the video object whether the finish
landed; a retried finish that fails because it already landed counts as success.

Unconfirmed details (endpoint field names, status values) carry `VERIFY` markers.
