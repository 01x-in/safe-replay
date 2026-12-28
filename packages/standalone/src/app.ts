import {
  type Destination,
  type ReplayLink,
  createReportHandler,
  github,
  linear,
  replayPage,
  slack,
} from '@safe-replay/server';
import { replayToHtml } from '@safe-replay/viewer';
import { type Log, type Send, askBackend, askPassword, limitPerMinute } from './access';
import { adminPage, withBackLink } from './admin';
import type { Store } from './files';
import type { Settings } from './settings';

function problem(status: number, title: string, detail: string): Response {
  return new Response(JSON.stringify({ type: 'about:blank', title, status, detail }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

const SERVICE_TIMEOUT_MS = 30_000;
/** Each upload is kept in memory until it is saved, so only so many may run at once. */
const MAX_UPLOADS = 10;

function retryLater(status: number, title: string, seconds: number): Response {
  const response = problem(status, title, 'Try again in a moment.');
  response.headers.set('retry-after', String(seconds));
  return response;
}

/** The whole server as one function, without a port, so it can be tested directly. */
export function createApp(
  settings: Settings,
  { fetch: outside, log, store }: { fetch: Send; log: Log; store?: Store },
): (request: Request) => Promise<Response> {
  const { viewer } = settings;
  const send: Send = (url, init) =>
    outside(url, { signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS), ...init });
  const found: Destination[] = [];
  if (settings.linear) {
    found.push(linear({ ...settings.linear, fetch: send }));
  }
  if (settings.slack) found.push(slack({ ...settings.slack, fetch: send }));
  if (settings.github) found.push(github({ ...settings.github, fetch: send }));
  if (store) {
    // The list on this server counts too: a saved report must not be sent again if Linear is down.
    const saved = async ({ watchUrl }: Partial<ReplayLink>): Promise<object> => {
      if (!watchUrl) throw new Error('The replay was not saved');
      return {};
    };
    found.push({
      name: 'files',
      deliver: (_report, replay) => saved(replay),
      deliverLink: (_report, link) => saved(link),
    });
  }
  const [first, ...others] = found;
  if (!first) throw new Error('No destination is set up');

  const { reports } = settings;
  const limit = 'perMinute' in reports ? limitPerMinute(reports.perMinute) : null;
  let uploads = 0;
  const report = createReportHandler({
    destinations: [first, ...others],
    authorize:
      'authUrl' in reports ? askBackend('REPORT_AUTH_URL', reports.authUrl, send, log) : () => true,
    renderReplay: replayToHtml,
    ...(store && viewer
      ? {
          saveReplay: async (details, replay) =>
            `${viewer.publicUrl}/replays/${await store.save(details, replay.bytes)}`,
          linkOnly: settings.linkOnly,
        }
      : {}),
    onError: (name, error) => log(`${name} failed for a report`, error),
  });
  const mayWatch = viewer
    ? 'password' in viewer.access
      ? askPassword(viewer.access.password, viewer.access.user)
      : askBackend('VIEWER_AUTH_URL', viewer.access.authUrl, send, log)
    : () => false;
  async function accept(request: Request): Promise<Response> {
    if (request.method !== 'POST') return report(request);
    if (limit?.isReached()) return retryLater(429, 'Too many reports', 60);
    if (uploads >= MAX_UPLOADS) return retryLater(503, 'Too busy', 10);
    uploads += 1;
    try {
      const response = await report(request);
      // Only accepted reports count, so broken requests cannot use up the limit.
      if (response.ok) limit?.count();
      return response;
    } finally {
      uploads -= 1;
    }
  }

  async function receive(request: Request): Promise<Response> {
    // Browsers always send this for a POST, so other websites cannot use a visitor's login here.
    const origin = request.headers.get('origin');
    if (!origin || !settings.origins.includes(origin)) {
      return problem(403, 'Forbidden', 'This website is not in ALLOWED_ORIGINS.');
    }
    const cors = { 'access-control-allow-origin': origin, vary: 'Origin' };
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': 'authorization, content-type',
          'access-control-max-age': '600',
        },
      });
    }
    const response = await accept(request);
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  }

  /** The list, the player and the delete button. Null if the address is none of them. */
  async function browse(request: Request, pathname: string): Promise<Response | null> {
    if (!store || !viewer) return null;
    const list = `${viewer.publicUrl}/replays/`;
    if (request.method === 'GET' && /^\/(replays)?$/.test(pathname)) {
      // Browsers send a password to every address next to the one that asked for it. The list is
      // therefore below /replays/, so other apps on the same address never receive it.
      return new Response(null, { status: 302, headers: { location: list } });
    }
    const [, id, action] = /^\/replays\/([^/]+)(\/delete)?$/.exec(pathname) ?? [];
    const method = action ? 'POST' : 'GET';
    if ((pathname !== '/replays/' && !id) || request.method !== method) return null;

    const allowed = await mayWatch(request);
    if (allowed instanceof Response) return allowed;
    if (!allowed) return problem(403, 'Forbidden', 'You are not allowed to watch replays.');

    if (!id) return adminPage(await store.list(), viewer.publicUrl, settings.files?.keepDays ?? 0);
    if (action) {
      // The browser sends the password by itself, so other websites must not be able to delete.
      if (request.headers.get('origin') !== new URL(viewer.publicUrl).origin) {
        return problem(403, 'Forbidden', 'Delete replays from the list on this server.');
      }
      await store.remove(id);
      return new Response(null, { status: 303, headers: { location: list } });
    }
    const file = await store.open(id);
    if (!file) return problem(404, 'Replay not found', 'It may have been deleted.');
    return replayPage(withBackLink(file));
  }

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') return new Response('ok');
    if (pathname === '/report') return receive(request);
    return (
      (await browse(request, pathname)) ??
      problem(404, 'Not found', 'There is nothing at this address.')
    );
  };
}
