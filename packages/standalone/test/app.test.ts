import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { type Store, folderStore } from '../src/files';
import { readSettings } from '../src/settings';

const origin = 'https://app.test';
const assetUrl = 'https://uploads.linear.app/a/b/c';
const password = 'correct horse battery';
const base = {
  LINEAR_API_KEY: 'linear-key',
  LINEAR_TEAM: 'ENG',
  ALLOWED_ORIGINS: origin,
  REPORT_AUTH_URL: 'http://api.test/can-report',
};
const withViewer = {
  ...base,
  PUBLIC_URL: 'https://replays.test/base/',
  VIEWER_PASSWORD: password,
  DATA_DIR: '/data',
};

interface Call {
  url: string;
  init: RequestInit;
}

/** Plays the part of the team's own backend and of Linear. */
function world(auth: () => Response | Promise<Response> = () => new Response('{}')) {
  const calls: Call[] = [];
  let description = '';
  const send = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    if (url.startsWith('http://api.test/')) return auth();
    if (url === 'https://storage.test/put') return new Response(null);
    const { query, variables } = JSON.parse(String(init.body));
    if (query.includes('fileUpload')) {
      const uploadFile = { uploadUrl: 'https://storage.test/put', assetUrl, headers: [] };
      return Response.json({ data: { fileUpload: { success: true, uploadFile } } });
    }
    if (query.includes('issueCreate')) {
      description = variables.input.description;
      const issue = { url: 'https://linear.app/x/issue/ENG-1' };
      return Response.json({ data: { issueCreate: { success: true, issue } } });
    }
    const teams = { nodes: [{ id: '9cfb482a-81e3-4154-b5b9-2c805e70a02d', key: 'ENG' }] };
    return Response.json({ data: { teams, viewer: { teams } } });
  };
  return { calls, send, link: () => /\[Watch replay\]\(([^)]+)\)/.exec(description)?.[1] ?? '' };
}

function report(headers: Record<string, string> = { origin }): Request {
  const body = new FormData();
  body.set(
    'report',
    JSON.stringify({
      title: 'Save fails',
      description: '',
      route: '/',
      capturedAt: 1,
      replayFrom: 0,
      userAgent: 'Test',
    }),
  );
  body.set('replay', new Blob([gzipSync('[]')]), 'replay.json.gz');
  return new Request('http://server/report', { method: 'POST', body, headers });
}

const app = (env: Record<string, string>, send: ReturnType<typeof world>['send'], store?: Store) =>
  createApp(readSettings(env), {
    fetch: send,
    log: () => undefined,
    ...(store ? { store } : {}),
  });
const basic = (value: string): string => `Basic ${btoa(`team:${value}`)}`;
/** What the server receives after the team's proxy removed the public address. */
const inside = (link: string): string => link.replace('https://replays.test/base', 'http://server');

describe('reports', () => {
  it('asks the team backend, then creates the issue', async () => {
    const { send, calls } = world();
    const response = await app(
      base,
      send,
    )(report({ origin, authorization: 'Bearer user', cookie: 'session=1', 'x-other': 'no' }));
    expect(response.status).toBe(201);
    expect(response.headers.get('access-control-allow-origin')).toBe(origin);
    expect(calls[0]?.url).toBe('http://api.test/can-report');
    const sent = new Headers(calls[0]?.init.headers);
    expect(Object.fromEntries(sent)).toEqual({
      authorization: 'Bearer user',
      cookie: 'session=1',
    });
    // The user's login must never reach Linear.
    for (const call of calls.slice(1)) {
      expect(JSON.stringify([...new Headers(call.init.headers)])).not.toMatch(
        /Bearer user|session/,
      );
    }
  });

  it.each([
    ['refuses', () => new Response(null, { status: 401 })],
    ['redirects to a login page', () => Response.redirect('https://app.test/login', 302)],
    ['breaks', () => new Response(null, { status: 500 })],
    ['cannot be reached', () => Promise.reject(new Error('down'))],
  ])('sends nothing when the team backend %s', async (_name, auth) => {
    const { send, calls } = world(auth);
    expect((await app(base, send)(report())).status).toBe(401);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.redirect).toBe('manual');
  });

  it('gives up on slow services, and keeps addresses out of the logs', async () => {
    const { send, calls } = world();
    await app(base, send)(report());
    expect(calls.length).toBeGreaterThan(2);
    for (const { init } of calls) expect(init.signal).toBeInstanceOf(AbortSignal);

    const lines: unknown[] = [];
    const secret = { ...base, REPORT_AUTH_URL: 'http://api.test/me?token=hidden' };
    for (const auth of [
      () => new Response(null, { status: 401 }),
      () => Promise.reject(new Error('fetch http://api.test/me?token=hidden failed')),
    ]) {
      const handle = createApp(readSettings(secret), {
        fetch: world(auth).send,
        log: (...line) => lines.push(...line),
      });
      expect((await handle(report())).status).toBe(401);
    }
    expect(lines.join(' ')).toContain('REPORT_AUTH_URL');
    expect(lines.map(String).join(' ')).not.toContain('hidden');
  });

  it('refuses other websites before asking anyone', async () => {
    const { send, calls } = world();
    for (const headers of [{ origin: 'https://evil.test' }, {} as Record<string, string>]) {
      const response = await app(base, send)(report(headers));
      expect(response.status).toBe(403);
      expect(response.headers.has('access-control-allow-origin')).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it('answers the browser check for apps on another address', async () => {
    const { send } = world();
    const ask = (from: string): Promise<Response> =>
      app(
        base,
        send,
      )(new Request('http://server/report', { method: 'OPTIONS', headers: { origin: from } }));
    const allowed = await ask(origin);
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get('access-control-allow-headers')).toContain('authorization');
    expect((await ask('https://evil.test')).status).toBe(403);
  });
});

describe('the Watch replay link in a Linear issue', () => {
  async function ready(env: Record<string, string> = withViewer, auth?: () => Response) {
    const store = await folderStore(await mkdtemp(join(tmpdir(), 'safe-replay-')));
    const outside = world();
    await app(env, outside.send, store)(report());
    const later = world(auth);
    return { link: outside.link(), handle: app(env, later.send, store), calls: later.calls };
  }
  const open = (link: string, headers: Record<string, string> = {}): Request =>
    new Request(inside(link), { headers });

  it('opens the copy on this server, without contacting Linear', async () => {
    const { link, handle, calls } = await ready();
    expect(link).toMatch(/^https:\/\/replays\.test\/base\/replays\/[0-9a-f]{32}$/);
    const response = await handle(open(link, { authorization: basic(password) }));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('id="replay-data"');
    expect(calls).toHaveLength(0);
  });

  it('asks for the password, and refuses a wrong one', async () => {
    const { link, handle, calls } = await ready();
    const wrong: Record<string, string>[] = [
      {},
      { authorization: basic('wrong') },
      { authorization: 'Basic %%%' },
      { authorization: `Bearer ${password}` },
    ];
    for (const headers of wrong) {
      const response = await handle(open(link, headers));
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('Basic');
    }
    expect(calls).toHaveLength(0);
  });

  it('can ask the team backend instead of using a password', async () => {
    const { VIEWER_PASSWORD: _unused, ...rest } = withViewer;
    const env = { ...rest, VIEWER_AUTH_URL: 'http://api.test/can-view' };
    const yes = await ready(env);
    expect((await yes.handle(open(yes.link))).status).toBe(200);
    expect(yes.calls[0]?.url).toBe('http://api.test/can-view');
    const no = await ready(env, () => new Response(null, { status: 403 }));
    expect((await no.handle(open(no.link))).status).toBe(403);
    expect(no.calls).toHaveLength(1);
  });

  it('counts a saved report as sent when Linear is down', async () => {
    const store = await folderStore(await mkdtemp(join(tmpdir(), 'safe-replay-')));
    const { send } = world();
    const response = await app(
      withViewer,
      (url, init) =>
        url.startsWith('http://api.test/') ? send(url, init) : Promise.reject(new Error('down')),
      store,
    )(report());
    expect(response.status).toBe(207);
    expect(await response.json()).toMatchObject({ failed: [{ name: 'linear' }] });
    expect((await store.list()).replays).toHaveLength(1);
  });

  it('does not exist without PUBLIC_URL', async () => {
    const { send, link } = world();
    const handle = app(base, send);
    await handle(report());
    expect(link()).toBe('');
    expect((await handle(new Request('http://server/replays/x'))).status).toBe(404);
  });
});

describe('server', () => {
  it('has a health check and nothing else', async () => {
    const handle = app(base, world().send);
    expect((await handle(new Request('http://server/health'))).status).toBe(200);
    expect((await handle(new Request('http://server/'))).status).toBe(404);
  });
});

describe('settings', () => {
  it.each([
    ['no destination', { LINEAR_API_KEY: '', LINEAR_TEAM: '' }, 'LINEAR_API_KEY'],
    ['no origins', { ALLOWED_ORIGINS: '' }, 'ALLOWED_ORIGINS'],
    ['any origin', { ALLOWED_ORIGINS: '*' }, 'ALLOWED_ORIGINS'],
    ['an origin with a path', { ALLOWED_ORIGINS: 'https://a.test/x' }, 'ALLOWED_ORIGINS'],
    ['half of Slack', { SLACK_BOT_TOKEN: 'secret-token' }, 'SLACK_CHANNEL_ID'],
    ['a page without a check', { PUBLIC_URL: 'https://r.test' }, 'VIEWER_PASSWORD'],
    ['a page without storage', { ...withViewer, DATA_DIR: '' }, 'DATA_DIR'],
    ['a check without a page', { VIEWER_PASSWORD: password }, 'PUBLIC_URL'],
    ['a short password', { ...withViewer, VIEWER_PASSWORD: 'secret-token' }, 'VIEWER_PASSWORD'],
    [
      'two viewer checks',
      { ...withViewer, VIEWER_AUTH_URL: 'http://api.test/v' },
      'only one of VIEWER_PASSWORD',
    ],
    ['a bad port', { PORT: 'abc' }, 'PORT'],
  ])(
    'stops at startup with %s, naming the setting but not its value',
    (_name, change, expected) => {
      const read = (): unknown => readSettings({ ...base, ...change });
      expect(read).toThrow(expected);
      expect(read).not.toThrow('secret-token');
    },
  );

  it('accepts several origins and ignores a final slash', () => {
    const settings = readSettings({ ...base, ALLOWED_ORIGINS: 'https://a.test/, https://b.test' });
    expect(settings.origins).toEqual(['https://a.test', 'https://b.test']);
  });
});
