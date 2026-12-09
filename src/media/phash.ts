import sharp from 'sharp';

/**
 * Perceptual image hash (dHash, 64 bits as 16 hex characters). Two images that look the same
 * (re-saved, resized, re-compressed, lightly cropped or brightened) get hashes a few bits apart;
 * unrelated photos differ in about half of the 64 bits. Used to catch near-duplicate media that
 * a byte hash (sha256) misses. Design: docs/design/manager.md
 *
 * Method: shrink to 9×8 greyscale and record, for each row, whether each pixel is brighter than
 * its right neighbour (8 comparisons × 8 rows).
 */
export async function dHash(input: Buffer): Promise<string> {
  const px = await sharp(input, { limitInputPixels: 100_000_000, failOn: 'error' })
    .rotate()
    .greyscale()
    .resize(9, 8, { fit: 'fill', kernel: 'lanczos3' })
    .raw()
    .toBuffer();
  let bits = 0n;
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      bits = (bits << 1n) | (px[y * 9 + x]! > px[y * 9 + x + 1]! ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

export { hamming, PHASH_NEAR } from '../lib/similarity.js';

export const isPhash = (s: unknown): s is string =>
  typeof s === 'string' && /^[0-9a-f]{16}$/.test(s);
