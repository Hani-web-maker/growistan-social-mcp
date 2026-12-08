/**
 * Tags for media imported from Drive, so a library of hundreds of photos stays searchable
 * (list_media tag=…). Built only from what we know for certain: the folder path the file came
 * from, meaningful words in its name, its kind and its shape. No image recognition, no guessing.
 */

const NOISE = new Set([
  'img',
  'dsc',
  'dscn',
  'dcim',
  'pxl',
  'mvimg',
  'vid',
  'mov',
  'mp4',
  'jpg',
  'jpeg',
  'png',
  'heic',
  'webp',
  'image',
  'images',
  'photo',
  'photos',
  'pic',
  'pics',
  'video',
  'videos',
  'screenshot',
  'whatsapp',
  'copy',
  'final',
  'edit',
  'edited',
  'new',
  'untitled',
  'social',
  'my',
  'drive',
  'and',
  'the',
  'for',
  'with',
]);

export const MAX_AUTO_TAGS = 12;

export function slugTag(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

function words(s: string): string[] {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((w) => w.length >= 3 && !NOISE.has(w));
}

export interface TagInput {
  /** Folder names from the imported root down to the file's folder. */
  folders: string[];
  filename: string;
  kind: 'image' | 'video';
  width: number;
  height: number;
}

export function autoTags(t: TagInput): string[] {
  // Kind and shape first (always), then names, minus noise words.
  const r = t.width / t.height;
  const out: string[] = [
    t.kind === 'image' ? 'photo' : 'video',
    r > 1.1 ? 'landscape' : r < 0.9 ? 'portrait' : 'square',
  ];
  const add = (tag: string) => {
    if (tag && !NOISE.has(tag) && !out.includes(tag) && out.length < MAX_AUTO_TAGS) out.push(tag);
  };
  for (const f of t.folders) add(slugTag(f));
  for (const w of words(t.filename.replace(/\.[A-Za-z0-9]{2,5}$/, ''))) add(slugTag(w));
  return out;
}

/** Merge tags given by the caller with the automatic ones (caller's first, no duplicates). */
export function mergeTags(given: string[], auto: string[]): string[] {
  const out: string[] = [];
  for (const t of [...given.map(slugTag), ...auto]) if (t && !out.includes(t)) out.push(t);
  return out.slice(0, 20);
}
