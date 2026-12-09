import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { dHash, isPhash } from '../../src/media/phash.js';
import { hamming, hasDetail, PHASH_NEAR, sharesNearImage } from '../../src/lib/similarity.js';

/** A synthetic "photo": soft diagonal gradient with a few shapes, so it has real structure. */
async function scene(variant: 'a' | 'b', w = 640, h = 480): Promise<Buffer> {
  const shapes =
    variant === 'a'
      ? `<circle cx="${w * 0.3}" cy="${h * 0.4}" r="${h * 0.2}" fill="#fff"/>
         <rect x="${w * 0.55}" y="${h * 0.5}" width="${w * 0.3}" height="${h * 0.3}" fill="#222"/>`
      : `<rect x="${w * 0.1}" y="${h * 0.1}" width="${w * 0.25}" height="${h * 0.7}" fill="#111"/>
         <circle cx="${w * 0.75}" cy="${h * 0.3}" r="${h * 0.15}" fill="#eee"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${variant === 'a' ? '#3a6' : '#a36'}"/>
      <stop offset="1" stop-color="${variant === 'a' ? '#136' : '#fc6'}"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>${shapes}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

describe('perceptual hash', () => {
  it('is 16 hex characters and stable for the same bytes', async () => {
    const img = await scene('a');
    const h = await dHash(img);
    expect(isPhash(h)).toBe(true);
    expect(await dHash(img)).toBe(h);
  });

  it('stays near for a resized, re-encoded, brightened or slightly cropped copy', async () => {
    const img = await scene('a');
    const base = await dHash(img);
    const copies = [
      await sharp(img).resize(320, 240).jpeg({ quality: 40 }).toBuffer(),
      await sharp(img).png().toBuffer(),
      await sharp(img).modulate({ brightness: 1.15 }).toBuffer(),
      await sharp(img).extract({ left: 8, top: 6, width: 624, height: 468 }).toBuffer(),
    ];
    for (const c of copies) expect(hamming(base, await dHash(c))).toBeLessThanOrEqual(PHASH_NEAR);
  });

  it('is far apart for a different picture', async () => {
    const d = hamming(await dHash(await scene('a')), await dHash(await scene('b')));
    expect(d).toBeGreaterThan(PHASH_NEAR * 2);
  });

  it('reads EXIF orientation, so a rotated-by-metadata copy matches', async () => {
    const img = await scene('a');
    const upright = await dHash(img);
    // Pixels rotated 90° but tagged orientation 8 (rotate 270° to display): looks the same.
    const tagged = await sharp(img).rotate(90).withMetadata({ orientation: 8 }).jpeg().toBuffer();
    expect(hamming(upright, await dHash(tagged))).toBeLessThanOrEqual(PHASH_NEAR);
  });

  it('rejects input that is not an image', async () => {
    await expect(dHash(Buffer.from('not an image'))).rejects.toThrow();
  });

  it('hamming counts bits and sharesNearImage compares every pair', () => {
    expect(hamming('0000000000000000', '0000000000000000')).toBe(0);
    expect(hamming('0000000000000000', 'ffffffffffffffff')).toBe(64);
    expect(hamming('0000000000000000', '0000000000000101')).toBe(2);
    expect(sharesNearImage(['ffffffffffffffff', 'f0f0f0f0f0f0f0f1'], ['f0f0f0f0f0f0f0f0'])).toBe(
      true,
    );
    expect(sharesNearImage(['0f0f0f0f0f0f0f0f'], ['f0f0f0f0f0f0f0f0'])).toBe(false);
    expect(sharesNearImage([], ['f0f0f0f0f0f0f0f0'])).toBe(false);
  });

  it('never matches low-detail images (flat colours all hash alike)', async () => {
    const flat = (c: string) =>
      sharp({ create: { width: 200, height: 150, channels: 3, background: c } })
        .jpeg()
        .toBuffer();
    const [a, b] = [await dHash(await flat('#3366cc')), await dHash(await flat('#cc3333'))];
    expect(hamming(a, b)).toBeLessThanOrEqual(PHASH_NEAR);
    expect(hasDetail(a)).toBe(false);
    expect(sharesNearImage([a], [b])).toBe(false);
    expect(hasDetail('ffffffffffffffff')).toBe(false);
    expect(hasDetail('f0f0f0f0f0f0f0f0')).toBe(true);
    expect(isPhash('xyz')).toBe(false);
    expect(isPhash(null)).toBe(false);
  });
});
