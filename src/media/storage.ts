import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from '../config.js';

/**
 * Object storage. Two buckets:
 * - private: originals (never public);
 * - public: platform renditions, served at MEDIA_PUBLIC_BASE_URL because Instagram (and
 *   later TikTok/Pinterest) fetch media by URL. Keys are random UUID paths, not guessable.
 *
 * Works with any S3-compatible store (Garage on the VPS today, Cloudflare R2 later) by env.
 */
export interface Storage {
  putPrivate(key: string, body: Buffer, mime: string): Promise<void>;
  getPrivate(key: string): Promise<Buffer>;
  putPublic(key: string, body: Buffer, mime: string): Promise<string>;
  getPublic(key: string): Promise<Buffer>;
  deletePublic(key: string): Promise<void>;
  deletePrivate(key: string): Promise<void>;
  publicUrl(key: string): string;
  healthy(): Promise<boolean>;
  /** Stream a private object to a local file (videos never sit whole in memory here). */
  getPrivateToFile(key: string, path: string): Promise<void>;
  /** Stream a local file to the private bucket. */
  putPrivateFile(key: string, path: string, mime: string): Promise<void>;
  /** Stream a local file to the public bucket; returns its public URL. */
  putPublicFile(key: string, path: string, mime: string): Promise<string>;
  /** Bytes [start, end) of a public object: chunked uploads read one part at a time. */
  getPublicRange(key: string, start: number, end: number): Promise<Buffer>;
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,511}$/;

/**
 * Every object key is built by the server (`brands/<uuid>/originals/<uuid>`, `r/<uuid>.mp4`,
 * `reports/<uuid>/<month>-<random>.pdf`); none comes from a caller. Still, both stores refuse
 * anything that could step out of its prefix (`..`, `.`, empty segments, a leading slash,
 * backslashes, `%`, NUL, spaces) in case a future caller ever passes one through.
 */
export function checkKey(key: string): string {
  if (!KEY.test(key) || key.split('/').some((s) => s === '' || s === '.' || s === '..'))
    throw new Error(`Refused storage key ${JSON.stringify(key.slice(0, 80))}.`);
  return key;
}

export class S3Storage implements Storage {
  private readonly s3: S3Client;

  constructor(private readonly cfg: Config) {
    if (!cfg.S3_ENDPOINT || !cfg.S3_ACCESS_KEY_ID || !cfg.S3_SECRET_ACCESS_KEY) {
      throw new Error('S3_ENDPOINT, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required.');
    }
    this.s3 = new S3Client({
      endpoint: cfg.S3_ENDPOINT,
      region: cfg.S3_REGION,
      forcePathStyle: cfg.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: cfg.S3_ACCESS_KEY_ID, secretAccessKey: cfg.S3_SECRET_ACCESS_KEY },
      // Garage and R2 do not implement the newer default checksum headers everywhere.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async putPrivate(key: string, body: Buffer, mime: string): Promise<void> {
    checkKey(key);
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.cfg.S3_BUCKET_PRIVATE,
        Key: key,
        Body: body,
        ContentType: mime,
      }),
    );
  }

  async getPrivate(key: string): Promise<Buffer> {
    checkKey(key);
    return this.get(this.cfg.S3_BUCKET_PRIVATE, key);
  }

  async putPublic(key: string, body: Buffer, mime: string): Promise<string> {
    checkKey(key);
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.cfg.S3_BUCKET_PUBLIC,
        Key: key,
        Body: body,
        ContentType: mime,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
    return this.publicUrl(key);
  }

  async getPublic(key: string): Promise<Buffer> {
    checkKey(key);
    return this.get(this.cfg.S3_BUCKET_PUBLIC, key);
  }

  async deletePublic(key: string): Promise<void> {
    checkKey(key);
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.S3_BUCKET_PUBLIC, Key: key }));
  }

  async deletePrivate(key: string): Promise<void> {
    checkKey(key);
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.S3_BUCKET_PRIVATE, Key: key }));
  }

  publicUrl(key: string): string {
    checkKey(key);
    return `${this.cfg.MEDIA_PUBLIC_BASE_URL}/${key}`;
  }

  async healthy(): Promise<boolean> {
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.cfg.S3_BUCKET_PRIVATE }));
      return true;
    } catch {
      return false;
    }
  }

  async getPrivateToFile(key: string, path: string): Promise<void> {
    checkKey(key);
    const res = await this.s3.send(
      new GetObjectCommand({ Bucket: this.cfg.S3_BUCKET_PRIVATE, Key: key }),
    );
    if (!res.Body) throw new Error(`Object ${key} has no body.`);
    await pipeline(res.Body as Readable, createWriteStream(path, { mode: 0o600 }));
  }

  async putPrivateFile(key: string, path: string, mime: string): Promise<void> {
    checkKey(key);
    const { size } = await stat(path);
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.cfg.S3_BUCKET_PRIVATE,
        Key: key,
        Body: createReadStream(path),
        ContentLength: size,
        ContentType: mime,
      }),
    );
  }

  async putPublicFile(key: string, path: string, mime: string): Promise<string> {
    checkKey(key);
    const { size } = await stat(path);
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.cfg.S3_BUCKET_PUBLIC,
        Key: key,
        Body: createReadStream(path),
        ContentLength: size,
        ContentType: mime,
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
    return this.publicUrl(key);
  }

  async getPublicRange(key: string, start: number, end: number): Promise<Buffer> {
    checkKey(key);
    const res = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.cfg.S3_BUCKET_PUBLIC,
        Key: key,
        Range: `bytes=${start}-${end - 1}`,
      }),
    );
    if (!res.Body) throw new Error(`Object ${key} has no body.`);
    return Buffer.from(await res.Body.transformToByteArray());
  }

  private async get(bucket: string, key: string): Promise<Buffer> {
    checkKey(key);
    const res = await this.s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!res.Body) throw new Error(`Object ${key} has no body.`);
    return Buffer.from(await res.Body.transformToByteArray());
  }
}

/** In-memory storage for tests and local demos. */
export class MemoryStorage implements Storage {
  readonly priv = new Map<string, { body: Buffer; mime: string }>();
  readonly pub = new Map<string, { body: Buffer; mime: string }>();

  constructor(private readonly base = 'https://media.test') {}

  async putPrivate(key: string, body: Buffer, mime: string): Promise<void> {
    checkKey(key);
    this.priv.set(key, { body, mime });
  }
  async getPrivate(key: string): Promise<Buffer> {
    checkKey(key);
    const o = this.priv.get(key);
    if (!o) throw new Error(`No private object ${key}`);
    return o.body;
  }
  async putPublic(key: string, body: Buffer, mime: string): Promise<string> {
    checkKey(key);
    this.pub.set(key, { body, mime });
    return this.publicUrl(key);
  }
  async getPublic(key: string): Promise<Buffer> {
    checkKey(key);
    const o = this.pub.get(key);
    if (!o) throw new Error(`No public object ${key}`);
    return o.body;
  }
  async deletePublic(key: string): Promise<void> {
    checkKey(key);
    this.pub.delete(key);
  }
  async deletePrivate(key: string): Promise<void> {
    checkKey(key);
    this.priv.delete(key);
  }
  publicUrl(key: string): string {
    checkKey(key);
    return `${this.base}/${key}`;
  }
  async healthy(): Promise<boolean> {
    return true;
  }
  async getPrivateToFile(key: string, path: string): Promise<void> {
    checkKey(key);
    await writeFile(path, await this.getPrivate(key), { mode: 0o600 });
  }
  async putPrivateFile(key: string, path: string, mime: string): Promise<void> {
    checkKey(key);
    await this.putPrivate(key, await readFile(path), mime);
  }
  async putPublicFile(key: string, path: string, mime: string): Promise<string> {
    checkKey(key);
    return this.putPublic(key, await readFile(path), mime);
  }
  async getPublicRange(key: string, start: number, end: number): Promise<Buffer> {
    checkKey(key);
    return Buffer.from((await this.getPublic(key)).subarray(start, end));
  }
}
