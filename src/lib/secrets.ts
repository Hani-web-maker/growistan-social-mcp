/**
 * The last line of defence for "no secret leaves the server".
 *
 * Every secret the process holds is registered here: the configured ones (app secrets,
 * encryption keys, database and storage passwords) when the config loads, and every platform
 * token as it is encrypted or decrypted. `scrubSecrets` replaces any of them, plus anything
 * shaped like a credential parameter, before text leaves the process: tool results, error
 * pages, error text stored in the database (ToolError and AdapterError messages) and log
 * lines. A platform that echoes a token or our app secret back in an error message therefore
 * cannot leak it through us.
 */

const CENSOR = '[redacted]';
/** Shorter values are too likely to match ordinary text; no real secret is this short. */
const MIN_LENGTH = 12;
/** Bounded so a long-running worker cannot grow without limit; oldest tokens drop first. */
const MAX_DYNAMIC = 5000;

const fixed = new Set<string>();
const dynamic = new Set<string>();
/** One alternation over every known value, rebuilt only when the set changes. */
let known: RegExp | null | undefined;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function knownValues(): RegExp | null {
  if (known === undefined) {
    // Longest first, so a value containing another is replaced whole.
    const all = [...fixed, ...dynamic].sort((a, b) => b.length - a.length);
    known = all.length ? new RegExp(all.map(escape).join('|'), 'g') : null;
  }
  return known;
}

/** Credential-shaped parameters, whatever their value: `client_secret=…`, `Bearer …`. */
const SHAPES: RegExp[] = [
  /\b(access_token|refresh_token|client_secret|fb_exchange_token|id_token|code_verifier|password)=([^&\s"'<>]+)/gi,
  /("(?:access_token|refresh_token|client_secret|id_token|password)"\s*:\s*")([^"]+)(")/gi,
  /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{8,})/g,
];

/** A configured secret: kept for the life of the process. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= MIN_LENGTH && !fixed.has(value)) {
    fixed.add(value);
    known = undefined;
  }
}

/** A per-account token seen at runtime. */
export function registerToken(value: string | undefined | null): void {
  if (!value || value.length < MIN_LENGTH || fixed.has(value) || dynamic.has(value)) return;
  if (dynamic.size >= MAX_DYNAMIC) dynamic.delete(dynamic.values().next().value as string);
  dynamic.add(value);
  known = undefined;
}

export function scrubSecrets(text: string): string {
  const re = knownValues();
  let out = re ? text.replace(re, CENSOR) : text;
  out = out.replace(SHAPES[0]!, `$1=${CENSOR}`);
  out = out.replace(SHAPES[1]!, `$1${CENSOR}$3`);
  out = out.replace(SHAPES[2]!, `$1 ${CENSOR}`);
  return out;
}

/** For tests only: forget runtime tokens (configured secrets stay). */
export function forgetTokensForTests(): void {
  dynamic.clear();
  known = undefined;
}

/** The password part of a connection URL, if any. */
export function urlPassword(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const p = decodeURIComponent(new URL(url).password);
    return p || undefined;
  } catch {
    return undefined;
  }
}
