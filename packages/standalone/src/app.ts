import {
  type Destination,
  createReportHandler,
  github,
  linear,
  linearViewer,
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

/** The whole server as one function, without a port, so it can be tested directly. */
export function createApp(
  settings: Settings,
  { fetch: send, log, store }: { fetch: Send; log: Log; store?: Store },
): (request: Request) => Promise<Response> {
  const { viewer } = settings;
  const found: Destination[] = [];
  if (settings.linear) {
    found.push(
      linear({ ...settings.linear, ...(viewer ? { viewerUrl: `${viewer.publicUrl}/view` } : {}), fetch: send }),
    );
  }
  if (settings.slack) found.push(slack({ ...settings.slack, fetch: send }));
  if (settings.github) found.push(github({ ...settings.github, fetch: send }));
  if (found.length === 0 && store) {
    // No tracker: the list on this server is where reports go, so an unsaved one is a failure.
    found.push({
      name: 'files',
      async deliver(_report, replay) {
        if (!replay.watchUrl) throw new Error('The replay was not saved');
        return {};
      },
    });
  }
  const [first, ...others] = found;
  if (!first) throw new Error('No destination is set up');

  const { reports } = settings;
  const withinLimit = 'perMinute' in reports ? limitPerMinute(reports.perMinute) : () => true;
  const report = createReportHandler({
    destinations: [first, ...others],
    authorize: 'authUrl' in reports ? askBackend(reports.authUrl, send, log) : () => true,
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
      : askBackend(viewer.access.authUrl, send, log)
    : () => false;
  // Used when replays are not kept here: they are fetched from Linear instead.
  const view =
    viewer && settings.linear && !store
      ? linearViewer({
          apiKey: settings.linear.apiKey,
          ...(settings.linear.linkSecret ? { linkSecret: settings.linear.linkSecret } : {}),
          authorizeViewer: mayWatch,
          onError: (error) => log('The replay could not be fetched', error),
          fetch: send,
        })
      : null;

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
    const response =
      request.method === 'POST' && !withinLimit()
        ? problem(429, 'Too many reports', 'Try again in a minute.')
        : await report(request);
    if (response.status === 429) response.headers.set('retry-after', '60');
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  }

  /** The list, the player and the delete button. Null if the address is none of them. */
  async function browse(request: Request, pathname: string): Promise<Response | null> {
    if (!store || !viewer) return null;
    const [, id, action] = /^\/replays\/([^/]+)(\/delete)?$/.exec(pathname) ?? [];
    const method = action ? 'POST' : 'GET';
    if ((pathname !== '/' && !id) || request.method !== method) return null;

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
      return new Response(null, { status: 303, headers: { location: `${viewer.publicUrl}/` } });
    }
    const file = await store.open(id);
    if (!file) return problem(404, 'Replay not found', 'It may have been deleted.');
    return replayPage(withBackLink(file));
  }

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') return new Response('ok');
    if (pathname === '/report') return receive(request);
    if (pathname === '/view' && view) return view(request);
    return (
      (await browse(request, pathname)) ??
      problem(404, 'Not found', 'There is nothing at this address.')
    );
  };
}
