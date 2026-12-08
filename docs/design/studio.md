# Media studio: make_video, render_graphic, Drive folder import, brand assets

Issues #32 (make_video), #33 (render_graphic), #34 (Drive import at scale). Code:
`src/studio/*`, `src/services/studio.ts`, `src/worker/studio.ts`,
`src/db/migrations/005_studio.sql`. Tests: `test/unit/studio-*.test.ts`,
`test/integration/studio.test.ts`, the studio block of `test/integration/mcp-tools.test.ts`.

## Goals

Claude runs social media with no human at the keyboard, so the studio must:

- turn the brand's own library into posts (short videos, branded graphics) without a designer;
- never use music we have no right to use;
- give the same output for the same request (so retries and idempotency keys are safe, and
  visual tests are possible);
- treat every input file and every text as hostile.

## Brand assets (logos, music)

Table `brand_assets` (per brand, RLS like every brand table). A logo is any image; music is
probed in the ffmpeg sandbox (`src/studio/audio.ts`): the format comes from magic bytes, not
the name; a file with a real video stream is refused (`not_audio`; cover art is fine); length
5 s to 15 min, ≤ 50 MB.

**Licence rule.** Music needs a licence note (≥ 10 characters: where it comes from and why we
may use it), optionally the licensor, a source URL and an expiry date. It is enforced three
times: by the tool schema, by a database CHECK (`brand_assets_music_licence`), and by
`make_video`, which refuses music with no licence or with one past `expires_on`
(`licence_required`, `licence_expired`), and a retired asset. We cannot judge whether a
licence is real; the note makes a person state it and leaves an audit record
(`studio.upload_brand_asset`).

## make_video

### Plan (pure, `src/studio/video-spec.ts`)

`planVideo` turns the request into frames at 30 fps: the preset length (15/30/60 s) is split
over intro card, scenes and outro card; scene lengths given by the caller are kept and the rest
share what remains; transitions overlap neighbours by 0.5 s; the last scene absorbs any
rounding so the video is exactly the preset length (noted in `notes`). Refusals happen here,
before any rendering: `too_many_scenes` (fewer than ~1.5 s each), `too_few_scenes` (more than
20 s each), `clip_too_short` (`clip_start_s` past the clip's end). The watermark covers the
content frames only, not the cards. `dry_run` returns this plan.

### Render (`src/studio/video-render.ts`, `video-graph.ts`)

- Photos are cropped to the frame with sharp's attention crop at 1.5× size and moved with
  `zoompan` (Ken Burns: zoom in/out, pan left/right/up/down).
- Text is drawn by sharp (Pango), not ffmpeg `drawtext`: Pango shapes Urdu right-to-left with
  joined letters (Inter, then DejaVu as fallback). Text is escaped for Pango markup and stripped
  of control characters; it shrinks step by step to fit, else `text_too_long`.
- Cards use the brand's primary colour, logo, and readable text colours (`paletteFor`: WCAG
  contrast; a light brand colour gets dark text, noted).
- Transitions are `xfade`; audio `acrossfade`s at the same points.
- Audio: clip sound (if `keep_clip_audio`), music at `volume`, ducked under clip sound with
  `sidechaincompress`, mixed with `amix normalize=0`, normalised with `loudnorm` to −14 LUFS /
  −1.5 dBTP (same target as conversions, video.md). No audio at all → a silent track, because
  some players and platforms reject video with no audio stream.
- Output: H.264 High 4.2 yuv420p, 30 fps CFR, GOP 2 s, AAC 48 kHz, `+faststart`, metadata
  stripped. `draft` renders half size with a faster preset.

**Deterministic output.** x264's frame threads are not repeatable, so the encoder uses
`sliced-threads=1` (measured 10 s vs 21 s single-threaded for a 15 s 1080×1920 render), filter
threads are pinned to 1, all `bitexact` flags are set and time is computed in whole frames. Two
renders of the same request give the same SHA-256 (tested), so the media row dedupes.

**Memory.** Stills are single-frame inputs held in the graph (`loop=N-1:size=1`), not
`-loop 1` inputs, which ffmpeg decodes ahead of `zoompan` and which ran out of memory.

### Inputs (threat: hostile files)

The job directory holds only files we wrote: library originals copied from storage under fixed
names, PNGs we drew, the music file. Every ffmpeg input has `-protocol_whitelist file` and a
forced demuxer (`image2 -pattern_type none` for our PNGs; `mov`/`matroska` with
`-enable_drefs 0` for clips; the music format from its magic bytes), so a file cannot make
ffmpeg open a URL, another file or a playlist. ffmpeg runs through `runSandboxed`
(video.md: empty environment, prlimit CPU/memory/file size, timeout, process group kill).

### Jobs (`studio_jobs`, `src/worker/studio.ts`)

`make_video` queues a job and returns at once. `spec_hash` = SHA-256 of the canonical spec and
the engine version (`video-1`): a unique partial index makes an identical request return the
same waiting job, or the finished video (unless that media was deleted, then a new render).
At most 5 waiting jobs per brand (`too_many_jobs`). The worker claims jobs through the
`worker_claim_studio_jobs` SECURITY DEFINER function (lease, attempts), fences every write on
`lease_owner`, and stores the result in one transaction: media row (dedup on SHA-256), job
`ready`, audit row. If the lease was lost, the uploaded file is deleted. Content errors fail
the job with the reason; infrastructure errors release it for a retry; after 3 claims it fails.
The worker re-checks before rendering that every scene's media still exists and that the music
is neither retired nor past its licence date (a retry can run hours after the request).

## render_graphic

### Templates (`src/studio/templates.ts`)

Eleven templates (tip, quote, before_after, showcase, offer, review, faq, stat, event,
announcement, carousel) at 1080×1080, 1080×1350, 1080×1920 and 1200×675. Each has a zod field
schema with length limits, a photo rule (`TEMPLATE_PHOTOS`: min/max photos) and a one-line help
string, which the tool description lists so Claude knows the fields. Every value goes through
`esc()` (HTML escaping of `& < > " '`); there is no other way for caller text into the page.
Photos are re-encoded by sharp to JPEG data URIs and the logo to a PNG data URI, so Chromium
only ever decodes images we produced.

### Drawing (`src/studio/graphics.ts`)

One shared headless Chromium (Playwright `chromium-headless-shell`), closed after 60 s idle;
at most `GRAPHICS_CONCURRENCY` renders at once and 20 waiting (beyond that `graphics_busy`). A
browser that crashes is dropped on its `disconnected` event and the next render starts a new one. Each render gets a new browser context:

- JavaScript off (`javaScriptEnabled: false`), offline, service workers blocked, downloads off;
- every request routed to `abort` (and counted, `blockedRequests()`), so a page can fetch
  nothing even if a template bug let markup through;
- the page carries `default-src 'none'; img-src data:; style-src 'unsafe-inline'` as CSP (fonts are the
  system's: Inter, DejaVu);
- the browser process gets an empty environment (no secrets), `--disable-dev-shm-usage`;
- a hard timeout per page.

Chromium's own OS sandbox needs unprivileged user namespaces, which Docker's default seccomp
profile blocks; it runs with `--no-sandbox` unless `GRAPHICS_SANDBOX=true`. The controls above
are what make that acceptable: the browser never runs page script, never sees a URL, and only
renders HTML we generated with escaped values and images we re-encoded. It runs as the
non-root app user inside the app container, which holds no owner secrets (security.md).

**Auto-fit.** After layout, a function run in Playwright's utility world (page scripts stay
off) shrinks the page's text evenly while the page overflows, then each `.fit` element whose
text overflows sideways (or downwards for fixed-height `.grow` boxes), by 8 % per step down to
45 % of the design size. Text that still does not fit is refused (`text_too_long`) rather than
clipped. The result reports the smallest scale used, as a note.

**Contrast.** Templates take colours from `paletteFor` (WCAG luminance): a brand colour with
too little contrast against its text gets dark or light text instead; each swap is a note.

**Visual regression.** `test/unit/studio-graphics.test.ts` draws every template (and every
carousel slide) with fixed content and compares a 270 px-wide copy with the baseline PNG in
`test/fixtures/graphics`; more than 1 % of pixels changing fails. The fonts are pinned
(fonts-inter, fonts-dejavu-core in CI and the image) and the browser revision by the
`playwright-core` version. After an intended change: `UPDATE_GRAPHICS_BASELINES=1 pnpm vitest
run studio-graphics`, then review the PNGs in the diff.

## Drive folder import (#34)

`import_drive_folder` queues a `drive_import` job. The worker walks the folder breadth-first
(subfolders when `recursive`) with Drive `files.list` (`q = '<id>' in parents and trashed =
false`, `orderBy = modifiedTime`, 200 per page, `nextPageToken`), source cited in
`src/connect/google.ts`. Per file:

- skipped without download if this brand already has it (`media.source->>'file_id'`, indexed);
- skipped after download if the bytes are already in the library (SHA-256 dedup);
- otherwise stored through the same path as `import_media` (type sniffing, size limits,
  sandboxed probe for videos; metadata is stripped when renditions are made);
- tagged: kind and shape first (`photo`/`video`, `portrait`/`landscape`/`square`), then folder
  names, then file-name words minus camera noise (`img`, `dsc`, `whatsapp`, dates, numbers), at
  most 12 tags.

Drive-native files (Docs, Sheets, shortcuts: `application/vnd.google-apps.*`) are counted as
`not_media` without a download. A tree with more than 200 folders stops opening new ones and
says which to import separately (`folders_skipped`). Per-file failures are listed in the result and do not stop the import; a revoked Drive
connection does (`drive_reconnect`). The job extends its lease with every progress update.
`max_files` (≤ 1000) bounds one job; when files remain, the result says `truncated` and a
second call continues (already imported files are skipped by id).

**Unused first.** `list_media order=least_used` sorts never-posted media first, then by how
often and how recently each was used in a post that was not cancelled or rejected, so a daily
run naturally rotates through a big import instead of repeating favourites.

## Erasure

`erase-brand` deletes brand asset files along with media (`src/services/erasure.ts`); rows go
with the brand (`ON DELETE CASCADE`).

## Not done here (later milestones)

Perceptual-hash near-duplicate detection is issue #39 (Milestone D).
