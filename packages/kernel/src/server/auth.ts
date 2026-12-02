import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

/**
 * The session cookie's name carries the service's port: cookies are per host, not per port, so with one fixed name two
 * services on 127.0.0.1 in one browser would overwrite each other's session.
 */
export const cookieName = (port: number): string => `trellis_token_${port}`;
export const TOKEN_HEADER = 'x-trellis-token';

export const newToken = (): string => crypto.randomBytes(24).toString('base64url');

/** Constant-time comparison; strings of different lengths are simply unequal. */
export function tokensEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** True when the request carries the access token in the cookie of the service on `port` or the `X-Trellis-Token` header. */
export function hasValidToken(headers: IncomingHttpHeaders, token: string, port: number): boolean {
  const header = headers[TOKEN_HEADER];
  const fromHeader = typeof header === 'string' ? header : undefined;
  const fromCookie = cookieValue(headers.cookie, cookieName(port));
  return (fromHeader !== undefined && tokensEqual(fromHeader, token)) || (fromCookie !== undefined && tokensEqual(fromCookie, token));
}

/** The Host header must name this server: `127.0.0.1:<port>` or `localhost:<port>` (blocks DNS rebinding). */
export function hostAllowed(host: string | undefined, port: number): boolean {
  return host !== undefined && (host === `127.0.0.1:${port}` || host.toLowerCase() === `localhost:${port}`);
}

/** An Origin header, when present, must be this server's own origin. */
export function originAllowed(origin: string | undefined, port: number): boolean {
  return origin === undefined || origin === `http://127.0.0.1:${port}` || origin.toLowerCase() === `http://localhost:${port}`;
}

/** Why a request is refused before authentication, or null when Host and Origin are fine. */
export function originProblem(headers: IncomingHttpHeaders, port: number): string | null {
  if (!hostAllowed(headers.host, port)) return 'forbidden host';
  if (!originAllowed(headers.origin, port)) return 'forbidden origin';
  return null;
}

export function sessionCookie(token: string, port: number): string {
  return `${cookieName(port)}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}
