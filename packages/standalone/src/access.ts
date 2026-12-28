import { createHash, timingSafeEqual } from 'node:crypto';

export type Send = (url: string, init: RequestInit) => Promise<Response>;
export type Log = (message: string, error?: unknown) => void;

const TIMEOUT_MS = 5_000;

/**
 * Lets the team's own backend decide: it receives the user's login and answers with a 2xx status
 * to allow. Everything else refuses, including a redirect to a login page and no answer at all.
 */
export function askBackend(url: string, send: Send, log: Log) {
  return async (request: Request): Promise<boolean> => {
    const headers = new Headers();
    for (const name of ['authorization', 'cookie']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    try {
      const signal = AbortSignal.timeout(TIMEOUT_MS);
      const answer = await send(url, { headers, redirect: 'manual', signal });
      await answer.body?.cancel();
      if (!answer.ok) log(`${url} refused with HTTP ${answer.status}`);
      return answer.ok;
    } catch (error) {
      log(`${url} did not answer, so access was refused`, error);
      return false;
    }
  };
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

/** Shows the browser's own login box. Without `user`, any user name works. */
export function askPassword(password: string, user?: string) {
  const expected = digest(user ? `${user}:${password}` : password);
  return (request: Request): true | Response => {
    const [scheme, encoded = ''] = (request.headers.get('authorization') ?? '').split(' ');
    const decoded = Buffer.from(encoded, 'base64').toString();
    const given = user ? decoded : decoded.slice(decoded.indexOf(':') + 1);
    if (scheme?.toLowerCase() === 'basic' && timingSafeEqual(digest(given), expected)) return true;
    return new Response('A password is needed to watch replays.', {
      status: 401,
      headers: { 'www-authenticate': 'Basic realm="safe-replay", charset="UTF-8"' },
    });
  };
}

/** Counts everyone together: behind a proxy, one visitor cannot be told from another. */
export function limitPerMinute(limit: number): () => boolean {
  let started = 0;
  let count = 0;
  return () => {
    const now = Date.now();
    if (now - started >= 60_000) {
      started = now;
      count = 0;
    }
    count += 1;
    return count <= limit;
  };
}
