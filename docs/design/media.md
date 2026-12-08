# Media

Code: `src/services/media.ts`, `src/media/*`.

- Sources: `drive_folder {path|folder_id, pick: latest|all, limit}`, `drive_file`, `url`, `base64`.
  Drive: v3 `files.list` (newest first by `createdTime`), `alt=media` download, read-only scope
  (https://developers.google.com/workspace/drive/api/reference/rest/v3/files).
- Dedup by SHA-256 per brand. Originals in the private bucket; never public.
- Renditions per platform with sharp: rotate by EXIF, strip metadata, attention-based crop into
  the platform's aspect range, resize within limits, JPEG; stored in the public bucket under a
  random UUID key (served by Garage website mode at `media.growistan.com`, immutable caching).
- URL import uses the SSRF guard (see security.md). Videos: probed with the sandboxed ffprobe at
  import; converted per platform format by the worker (see [video.md](video.md)).
