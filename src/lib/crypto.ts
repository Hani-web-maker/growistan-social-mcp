import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/**
 * AES-256-GCM envelope for every stored secret (platform tokens, refresh tokens).
 *
 * Format: `v1.<keyId>.<iv b64url>.<tag b64url>.<ciphertext b64url>`.
 * The key id lets us rotate keys: new data uses the active key, old data stays readable.
 * Associated data binds a ciphertext to its row (e.g. `account:<uuid>:access`), so a
 * ciphertext copied into another row fails to decrypt.
 */
export class Encryptor {
  private readonly keys: Map<string, Buffer>;

  constructor(
    keysSpec: string,
    private readonly activeKeyId: string,
  ) {
    this.keys = parseKeys(keysSpec);
    if (!this.keys.has(activeKeyId)) {
      throw new Error(`ENCRYPTION_ACTIVE_KEY_ID "${activeKeyId}" is not in ENCRYPTION_KEYS.`);
    }
  }

  encrypt(plaintext: string, aad: string): string {
    const key = this.keys.get(this.activeKeyId)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', this.activeKeyId, b64u(iv), b64u(tag), b64u(ct)].join('.');
  }

  decrypt(envelope: string, aad: string): string {
    const parts = envelope.split('.');
    if (parts.length !== 5 || parts[0] !== 'v1') throw new Error('Malformed ciphertext.');
    const [, keyId, ivS, tagS, ctS] = parts as [string, string, string, string, string];
    const key = this.keys.get(keyId);
    if (!key) throw new Error(`Unknown encryption key id "${keyId}".`);
    const decipher = createDecipheriv('aes-256-gcm', key, fromB64u(ivS));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(fromB64u(tagS));
    return Buffer.concat([decipher.update(fromB64u(ctS)), decipher.final()]).toString('utf8');
  }

  /** True when the envelope was written with a key other than the active one. */
  needsRotation(envelope: string): boolean {
    return envelope.split('.')[1] !== this.activeKeyId;
  }
}

function parseKeys(spec: string): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  for (const pair of spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const idx = pair.indexOf(':');
    if (idx <= 0) throw new Error('ENCRYPTION_KEYS entries must look like id:base64key.');
    const id = pair.slice(0, idx);
    const key = Buffer.from(pair.slice(idx + 1), 'base64');
    if (key.length !== 32) throw new Error(`Encryption key "${id}" must be 32 bytes (base64).`);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Encryption key id "${id}" is invalid.`);
    map.set(id, key);
  }
  if (map.size === 0) throw new Error('ENCRYPTION_KEYS is empty.');
  return map;
}

export function b64u(buf: Buffer): string {
  return buf.toString('base64url');
}

export function fromB64u(s: string): Buffer {
  return Buffer.from(s, 'base64url');
}

/** URL-safe random token with the given prefix, e.g. `gsm_at_…`. 256 bits of entropy. */
export function randomToken(prefix = ''): string {
  return `${prefix}${b64u(randomBytes(32))}`;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function hmacHex(secret: string, input: string): string {
  return createHmac('sha256', secret).update(input).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** Stable JSON (sorted keys) for hashing requests. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}
