import { createHash, timingSafeEqual } from 'node:crypto';

export type Send = (url: string, init: RequestInit) => Promise<Response>;
export type Log = (message: string, error?: unknown) => void;

const TIMEOUT_MS = 5_000;

/**
 * Lets the team's own backend decide: it receives the user's login and answers with a 2xx status
 * to allow. Everything else refuses, including a redirect to a login page and no answer at all.
 */
export function askBackend(setting: string, url: string, send: Send, log: Log) {
  return async (request: Request): Promise<boolean> => {
    const headers = new Headers();
    for (const name of ['authorization', 'cookie']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), request.signal]);
      const answer = await send(url, { headers, redirect: 'manual', signal });
      await answer.body?.cancel();
      if (!answer.ok) log(`${setting} refused with HTTP ${answer.status}`);
      return answer.ok;
    } catch (error) {
      if (request.signal.aborted) return false; // The visitor left, so the backend is not at fault.
      // The error can contain the address, and the address can contain a secret.
      const reason = error instanceof Error ? error.name : 'unknown error';
      log(`${setting} did not answer (${reason}), so access was refused`);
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

/**
 * Counts everyone together: behind a proxy, one visitor cannot be told from another. `take` returns
 * a function that gives the place back, or null when all are taken.
 */
export function limitPerMinute(limit: number): {
  isReached(): boolean;
  take(): (() => void) | null;
} {
  let current = { started: 0, count: 0 };
  const isReached = (): boolean => {
    if (Date.now() - current.started >= 60_000) current = { started: Date.now(), count: 0 };
    return current.count >= limit;
  };
  return {
    isReached,
    take() {
      if (isReached()) return null;
      const minute = current;
      minute.count += 1;
      return () => {
        minute.count -= 1;
      };
    },
  };
}
