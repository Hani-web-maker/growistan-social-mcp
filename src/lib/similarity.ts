/** Pure similarity helpers shared by the policy engine and the calendar tools. */

/** Number of differing bits between two 16-hex-character perceptual hashes (0..64). */
export function hamming(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) {
    x &= x - 1n;
    n += 1;
  }
  return n;
}

/**
 * At or below this many differing bits two images count as the same picture. 10 of 64 catches
 * resizes, re-encodes and small crops in our fixtures (test/unit/phash.test.ts) while unrelated
 * photos stay far above it.
 */
export const PHASH_NEAR = 10;

/**
 * A hash with almost no set (or almost no clear) bits comes from an image with no structure,
 * e.g. a flat colour: every such image hashes alike, so it says nothing about sameness.
 */
export function hasDetail(h: string): boolean {
  const bits = hamming(h, '0000000000000000');
  return bits > 4 && bits < 60;
}

/** True when some image in `a` looks like some image in `b` (low-detail images never match). */
export function sharesNearImage(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => hasDetail(x) && b.some((y) => hasDetail(y) && hamming(x, y) <= PHASH_NEAR));
}
