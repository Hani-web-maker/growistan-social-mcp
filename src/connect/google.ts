import { ToolError } from '../lib/errors.js';
import { registerToken } from '../lib/secrets.js';

/**
 * Google OAuth 2.0 + Drive v3, over an injectable fetch so tests use fixtures.
 * Docs: https://developers.google.com/identity/protocols/oauth2/web-server
 *       https://developers.google.com/workspace/drive/api/reference/rest/v3/files
 */

export type FetchFn = typeof fetch;

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DRIVE_API = 'https://www.googleapis.com/drive/v3';
export const LOGIN_SCOPES = ['openid', 'email'];
export const DRIVE_SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/drive.readonly'];

export interface GoogleTokens {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
}

export interface IdClaims {
  iss: string;
  aud: string;
  email?: string;
  email_verified?: boolean;
  exp: number;
  sub: string;
}

export class GoogleClient {
  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  authUrl(p: {
    redirectUri: string;
    scopes: string[];
    state: string;
    offline: boolean;
    codeChallenge?: string;
  }): string {
    const u = new URL(GOOGLE_AUTH_URL);
    u.searchParams.set('client_id', this.clientId);
    u.searchParams.set('redirect_uri', p.redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', p.scopes.join(' '));
    u.searchParams.set('state', p.state);
    if (p.codeChallenge) {
      u.searchParams.set('code_challenge', p.codeChallenge);
      u.searchParams.set('code_challenge_method', 'S256');
    }
    if (p.offline) {
      u.searchParams.set('access_type', 'offline');
      u.searchParams.set('prompt', 'consent');
      u.searchParams.set('include_granted_scopes', 'true');
    } else {
      u.searchParams.set('prompt', 'select_account');
    }
    return u.toString();
  }

  async exchangeCode(
    code: string,
    redirectUri: string,
    codeVerifier?: string,
  ): Promise<GoogleTokens> {
    const body = new URLSearchParams({
      code,
      client_id: this.clientId,
      client_secret: this.clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    if (codeVerifier) body.set('code_verifier', codeVerifier);
    return this.token(body, 'Google sign-in');
  }

  async refresh(refreshToken: string): Promise<GoogleTokens> {
    return this.token(
      new URLSearchParams({
        refresh_token: refreshToken,
        client_id: this.clientId,
        client_secret: this.clientSecret,
        grant_type: 'refresh_token',
      }),
      'Google token refresh',
    );
  }

  private async token(body: URLSearchParams, what: string): Promise<GoogleTokens> {
    const res = await this.fetchFn(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof json.access_token !== 'string') {
      const err = String(json.error ?? res.status);
      throw new GoogleAuthError(`${what} failed: ${err}`, err === 'invalid_grant');
    }
    registerToken(json.access_token);
    if (typeof json.refresh_token === 'string') registerToken(json.refresh_token);
    return json as unknown as GoogleTokens;
  }

  /**
   * Claims from an ID token received directly from Google's token endpoint over TLS.
   * Per OpenID Connect Core 3.1.3.7 the signature check may be skipped in that case; we still
   * check issuer, audience and expiry.
   */
  idClaims(idToken: string, nowSec = Math.floor(Date.now() / 1000)): IdClaims {
    const part = idToken.split('.')[1];
    if (!part) throw new GoogleAuthError('Malformed ID token.', false);
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as IdClaims;
    if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
      throw new GoogleAuthError('ID token has the wrong issuer.', false);
    }
    if (claims.aud !== this.clientId)
      throw new GoogleAuthError('ID token has the wrong audience.', false);
    if (claims.exp < nowSec - 60) throw new GoogleAuthError('ID token has expired.', false);
    return claims;
  }
}

export class GoogleAuthError extends Error {
  constructor(
    message: string,
    readonly revoked: boolean,
  ) {
    super(message);
  }
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
}

export const FOLDER_MIME = 'application/vnd.google-apps.folder';

function q(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export class DriveClient {
  constructor(
    private readonly accessToken: string,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  private async get(
    path: string,
    params: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const u = new URL(`${DRIVE_API}${path}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const res = await this.fetchFn(u, { headers: { Authorization: `Bearer ${this.accessToken}` } });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw driveError(res.status, json);
    return json;
  }

  /** Resolve "Social/Photos" (from My Drive root, or from `rootId`) to a folder id. */
  async resolveFolderPath(path: string, rootId = 'root'): Promise<string> {
    let parent = rootId;
    for (const name of path
      .split('/')
      .map((s) => s.trim())
      .filter(Boolean)) {
      const json = await this.get('/files', {
        q: `'${q(parent)}' in parents and name = '${q(name)}' and mimeType = '${FOLDER_MIME}' and trashed = false`,
        fields: 'files(id,name)',
        pageSize: '10',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      });
      const files = (json.files ?? []) as DriveFile[];
      if (files.length === 0) {
        throw new ToolError(
          'drive_folder_not_found',
          `Drive folder "${name}" was not found in "${path}".`,
          'Check the folder path (case-sensitive), or pass folder_id.',
        );
      }
      parent = files[0]!.id;
    }
    return parent;
  }

  /** Images and videos in a folder, newest first. */
  async listMedia(folderId: string, limit: number): Promise<DriveFile[]> {
    const json = await this.get('/files', {
      q: `'${q(folderId)}' in parents and trashed = false and (mimeType contains 'image/' or mimeType contains 'video/')`,
      fields: 'files(id,name,mimeType,size,createdTime,modifiedTime)',
      orderBy: 'createdTime desc',
      pageSize: String(Math.min(Math.max(limit, 1), 100)),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    return (json.files ?? []) as DriveFile[];
  }

  /**
   * One page of a folder: its images, videos and subfolders.
   * https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list
   */
  async listFolderPage(
    folderId: string,
    pageToken?: string,
  ): Promise<{ files: DriveFile[]; nextPageToken?: string }> {
    // Verified 2026-12-08 (files.list): "The maximum value is 1000"; "If nextPageToken is
    // populated, then this list may be incomplete" (so we page until it is absent, never stop on
    // a short page); createdTime: "Avoid using this key for queries on large item collections",
    // hence modifiedTime. search-files guide: "'1234567' in parents" returns direct children
    // only (subfolders are walked by the caller) and shows `mimeType contains 'image/'`.
    const json = await this.get('/files', {
      q: `'${q(folderId)}' in parents and trashed = false and (mimeType contains 'image/' or mimeType contains 'video/' or mimeType = '${FOLDER_MIME}')`,
      fields: 'nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime)',
      orderBy: 'modifiedTime',
      pageSize: '200',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      ...(pageToken ? { pageToken } : {}),
    });
    const next = typeof json.nextPageToken === 'string' ? json.nextPageToken : undefined;
    return { files: (json.files ?? []) as DriveFile[], ...(next ? { nextPageToken: next } : {}) };
  }

  async getFile(fileId: string): Promise<DriveFile> {
    return (await this.get(`/files/${encodeURIComponent(fileId)}`, {
      fields: 'id,name,mimeType,size,createdTime,modifiedTime',
      supportsAllDrives: 'true',
    })) as unknown as DriveFile;
  }

  async download(fileId: string, maxBytes: number): Promise<Buffer> {
    const u = new URL(`${DRIVE_API}/files/${encodeURIComponent(fileId)}`);
    u.searchParams.set('alt', 'media');
    u.searchParams.set('supportsAllDrives', 'true');
    const res = await this.fetchFn(u, { headers: { Authorization: `Bearer ${this.accessToken}` } });
    if (!res.ok)
      throw driveError(res.status, (await res.json().catch(() => ({}))) as Record<string, unknown>);
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > maxBytes)
      throw new ToolError(
        'media_too_large',
        `The Drive file is larger than ${Math.floor(maxBytes / 1048576)} MB.`,
        'Use a smaller file.',
      );
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes)
      throw new ToolError(
        'media_too_large',
        `The Drive file is larger than ${Math.floor(maxBytes / 1048576)} MB.`,
        'Use a smaller file.',
      );
    return buf;
  }
}

function driveError(status: number, json: Record<string, unknown>): ToolError {
  const msg = String((json.error as { message?: string } | undefined)?.message ?? `HTTP ${status}`);
  if (status === 401)
    return new ToolError(
      'drive_reconnect',
      `Google Drive rejected our token: ${msg}`,
      'Reconnect Google Drive: get_connect_link with platform="google_drive".',
    );
  if (status === 403)
    return new ToolError(
      'drive_forbidden',
      `Google Drive refused access: ${msg}`,
      'Share the file/folder with the connected Google account, or reconnect Drive.',
    );
  if (status === 404)
    return new ToolError(
      'drive_not_found',
      'That Drive file or folder was not found.',
      'Check the ID, or that it is shared with the connected Google account.',
    );
  return new ToolError('drive_error', `Google Drive error: ${msg}`, 'Try again in a minute.');
}
