import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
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
  publicUrl(key: string): string;
  healthy(): Promise<boolean>;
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
    return this.get(this.cfg.S3_BUCKET_PRIVATE, key);
  }

  async putPublic(key: string, body: Buffer, mime: string): Promise<string> {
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
    return this.get(this.cfg.S3_BUCKET_PUBLIC, key);
  }

  async deletePublic(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.cfg.S3_BUCKET_PUBLIC, Key: key }));
  }

  publicUrl(key: string): string {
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

  private async get(bucket: string, key: string): Promise<Buffer> {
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
    this.priv.set(key, { body, mime });
  }
  async getPrivate(key: string): Promise<Buffer> {
    const o = this.priv.get(key);
    if (!o) throw new Error(`No private object ${key}`);
    return o.body;
  }
  async putPublic(key: string, body: Buffer, mime: string): Promise<string> {
    this.pub.set(key, { body, mime });
    return this.publicUrl(key);
  }
  async getPublic(key: string): Promise<Buffer> {
    const o = this.pub.get(key);
    if (!o) throw new Error(`No public object ${key}`);
    return o.body;
  }
  async deletePublic(key: string): Promise<void> {
    this.pub.delete(key);
  }
  publicUrl(key: string): string {
    return `${this.base}/${key}`;
  }
  async healthy(): Promise<boolean> {
    return true;
  }
}
