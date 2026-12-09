/** A scripted fetch for adapter contract tests: routes by "METHOD /path" (API version stripped). */
export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: Record<string, unknown>;
  /** Raw byte bodies (uploads): their length; FormData files: '<file:N>' in body. */
  bytes?: number;
}
export type Route = (c: Call) => unknown;

export function fixture(routes: Array<[string, Route]>) {
  const calls: Call[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    let body: Record<string, unknown> = {};
    let bytes: number | undefined;
    if (init?.body instanceof URLSearchParams) body = Object.fromEntries(init.body);
    else if (init?.body instanceof FormData)
      body = Object.fromEntries(
        [...init.body.entries()].map(([k, v]) => [
          k,
          typeof v === 'string' ? v : `<file:${(v as Blob).size}>`,
        ]),
      );
    else if (typeof init?.body === 'string')
      body = JSON.parse(init.body) as Record<string, unknown>;
    else if (init?.body instanceof Uint8Array) bytes = init.body.length;
    const c: Call = {
      method,
      url,
      headers: new Headers(init?.headers),
      body,
      ...(bytes !== undefined ? { bytes } : {}),
    };
    calls.push(c);
    const key = `${method} ${url.pathname.replace(/^\/v\d+\.\d+/, '')}`;
    const r = routes.find(([k]) => k === key);
    if (!r) throw new Error(`unexpected ${key}`);
    const out = r[1](c);
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
  };
  return { calls, fetchFn };
}

export const graphErr = (code: number, status = 400, message = 'boom') =>
  new Response(JSON.stringify({ error: { code, message } }), { status });
