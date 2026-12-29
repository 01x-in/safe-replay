import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  type Destination,
  type HandlerOptions,
  type Report,
  createReportHandler,
  github,
  linear,
  slack,
  webhook,
} from '../src/index';

const watchUrl = 'https://replays.test/replays/abc';
const MARKER = 'REPLAY-CONTENT';
const report: Report = {
  title: 'Save fails',
  description: 'Details',
  route: '/',
  capturedAt: 1,
  replayFrom: 0,
  userAgent: 'Test',
};

/** Accepts every request in the shape each service expects, and keeps what was sent. */
function service(): { urls: string[]; sent: string[]; fetch: HandlerFetch } {
  const urls: string[] = [];
  const sent: string[] = [];
  return {
    urls,
    sent,
    async fetch(url, init) {
      urls.push(url);
      sent.push(await new Response(init.body ?? null).text());
      return Response.json({
        ok: true,
        html_url: 'https://github.com/a/b/issues/1',
        data: { issueCreate: { success: true, issue: { url: 'https://linear.app/i' } } },
      });
    },
  };
}
type HandlerFetch = (url: string, init: RequestInit) => Promise<Response>;

function send(destination: Destination, options: Partial<HandlerOptions> = {}): Promise<Response> {
  const body = new FormData();
  body.set('report', JSON.stringify(report));
  body.set('replay', new Blob([gzipSync('[]')]));
  return createReportHandler({
    authorize: () => true,
    destinations: [destination],
    renderReplay: () => MARKER,
    saveReplay: async () => watchUrl,
    linkOnly: true,
    ...options,
  })(new Request('https://app.test/report', { method: 'POST', body }));
}

const targets: [string, (fetch: HandlerFetch) => Destination, string[]][] = [
  [
    'linear',
    (fetch) => linear({ apiKey: 'k', teamId: '9cfb482a-81e3-4154-b5b9-2c805e70a02d', fetch }),
    ['https://api.linear.app/graphql'],
  ],
  [
    'slack',
    (fetch) => slack({ token: 't', channelId: 'C0123', fetch }),
    ['https://slack.com/api/chat.postMessage'],
  ],
  [
    'github',
    (fetch) => github({ token: 't', repo: 'a/b', fetch }),
    ['https://api.github.com/repos/a/b/issues'],
  ],
  ['webhook', (fetch) => webhook({ url: 'https://hook.test/', fetch }), ['https://hook.test/']],
];

describe('linkOnly', () => {
  it.each(targets)('sends %s the text and the link, but no file', async (_name, make, urls) => {
    const api = service();
    expect((await send(make(api.fetch))).status).toBe(201);
    expect(api.urls).toEqual(urls);
    const text = decodeURIComponent(api.sent.join('\n'));
    expect(text).toContain('Save');
    expect(text).toContain(watchUrl);
    expect(text).not.toContain(MARKER);
    expect(text).not.toMatch(/replay\.(html|json)/);
  });

  it.each(targets)('sends %s nothing when the replay was not saved', async (_name, make) => {
    const api = service();
    const errors: string[] = [];
    const response = await send(make(api.fetch), {
      saveReplay: () => Promise.reject(new Error('disk full')),
      onError: (name) => errors.push(name),
    });
    expect(response.status).toBe(502);
    expect(api.urls).toEqual([]);
    expect(errors).toEqual(['saveReplay']);
  });

  it('gives custom destinations no bytes to forward', async () => {
    let received: unknown;
    await send({
      name: 'custom',
      deliver: () => Promise.reject(new Error('must not be called')),
      async deliverLink(_report, link) {
        received = link;
        return {};
      },
    });
    expect(received).toEqual({ watchUrl });
  });

  it('does not build a page that nobody receives', async () => {
    const response = await send(webhook({ url: 'https://hook.test/', fetch: service().fetch }), {
      renderReplay: () => Promise.reject(new Error('must not be called')),
    });
    expect(response.status).toBe(201);
  });

  it('refuses destinations that can only take a file', () => {
    expect(() =>
      createReportHandler({
        authorize: () => true,
        destinations: [{ name: 'custom', deliver: async () => ({}) }],
        saveReplay: async () => watchUrl,
        linkOnly: true,
      }),
    ).toThrow('custom');
  });

  it('needs saveReplay', () => {
    expect(() =>
      createReportHandler({
        authorize: () => true,
        destinations: [slack({ token: 't', channelId: 'C0123' })],
        linkOnly: true,
      }),
    ).toThrow('saveReplay');
  });

  it('is off by default, and GitHub then needs a repository for the file', async () => {
    const api = service();
    const errors: unknown[] = [];
    const response = await send(github({ token: 't', repo: 'a/b', fetch: api.fetch }), {
      linkOnly: false,
      onError: (_name, error) => errors.push(error),
    });
    expect(response.status).toBe(502);
    expect(String(errors[0])).toContain('replayRepo');
    expect(api.urls).toEqual([]);
  });
});
