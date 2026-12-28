import {
  type Destination,
  createReportHandler,
  github,
  linear,
  linearViewer,
  slack,
} from '@safe-replay/server';
import { replayToHtml } from '@safe-replay/viewer';
import { type Log, type Send, askBackend, askPassword } from './access';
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
  { fetch: send, log }: { fetch: Send; log: Log },
): (request: Request) => Promise<Response> {
  const { viewer } = settings;
  const found: Destination[] = [];
  if (settings.linear) {
    found.push(
      linear({ ...settings.linear, ...(viewer ? { viewerUrl: viewer.url } : {}), fetch: send }),
    );
  }
  if (settings.slack) found.push(slack({ ...settings.slack, fetch: send }));
  if (settings.github) found.push(github({ ...settings.github, fetch: send }));
  const [first, ...others] = found;
  if (!first) throw new Error('No destination is set up');

  const report = createReportHandler({
    destinations: [first, ...others],
    authorize: askBackend(settings.reportAuthUrl, send, log),
    renderReplay: replayToHtml,
    onError: (name, error) => log(`${name} did not accept the report`, error),
  });
  const view =
    viewer && settings.linear
      ? linearViewer({
          apiKey: settings.linear.apiKey,
          ...(settings.linear.linkSecret ? { linkSecret: settings.linear.linkSecret } : {}),
          authorizeViewer:
            'password' in viewer.access
              ? askPassword(viewer.access.password)
              : askBackend(viewer.access.authUrl, send, log),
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
    const response = await report(request);
    for (const [name, value] of Object.entries(cors)) response.headers.set(name, value);
    return response;
  }

  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') return new Response('ok');
    if (pathname === '/report') return receive(request);
    if (pathname === '/view' && view) return view(request);
    return problem(404, 'Not found', 'Use /report, /view or /health.');
  };
}
