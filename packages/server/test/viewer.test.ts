import { describe, expect, it } from 'vitest';
import { type Report, linear, linearViewer } from '../src/index';

const assetUrl = 'https://uploads.linear.app/a/b/c';
const viewerUrl = 'https://app.test/safe-replay/view';
const page = '<!doctype html><p>•••</p>';
const report: Report = {
  title: 'Save fails',
  description: '',
  route: '/patients/*',
  capturedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  replayFrom: 0,
  userAgent: 'TestBrowser/1.0',
};

/** Sends one report through `linear` and returns the link that people would click. */
async function watchLink(
  options: { apiKey?: string; linkSecret?: string; viewerUrl?: string; asset?: string } = {},
  contentType = 'text/html',
): Promise<string | undefined> {
  let description = '';
  const { asset = assetUrl, apiKey = 'key', linkSecret, viewerUrl: address = viewerUrl } = options;
  await linear({
    apiKey,
    teamId: '9cfb482a-81e3-4154-b5b9-2c805e70a02d',
    ...(address ? { viewerUrl: address } : {}),
    ...(linkSecret ? { linkSecret } : {}),
    async fetch(url, init) {
      if (url === 'https://storage.test/put') return new Response(null);
      const body = JSON.parse(String(init.body));
      if (String(body.query).includes('fileUpload')) {
        const uploadFile = { uploadUrl: 'https://storage.test/put', assetUrl: asset, headers: [] };
        return Response.json({ data: { fileUpload: { success: true, uploadFile } } });
      }
      description = body.variables.input.description;
      const issue = { url: 'https://linear.app/acme/issue/ENG-1' };
      return Response.json({ data: { issueCreate: { success: true, issue } } });
    },
  }).deliver(report, { filename: 'replay.html', contentType, bytes: new Uint8Array([1]) });
  expect(description).toContain(`](${asset})`);
  return /\[Watch replay\]\(([^)]+)\)/.exec(description)?.[1];
}

function storage(answer: () => Response | Promise<Response> = () => new Response(page)): {
  calls: { url: string; headers: Headers }[];
  fetch: (url: string, init: RequestInit) => Promise<Response>;
} {
  const calls: { url: string; headers: Headers }[] = [];
  return {
    calls,
    async fetch(url, init) {
      calls.push({ url, headers: new Headers(init.headers) });
      return answer();
    },
  };
}

const open = async (
  link: string | undefined,
  options: Partial<Parameters<typeof linearViewer>[0]> = {},
  init: RequestInit = {},
): Promise<Response> =>
  linearViewer({ apiKey: 'key', authorizeViewer: () => true, ...storage(), ...options })(
    new Request(link ?? 'https://app.test/none', init),
  );

describe('watch link', () => {
  it('is left out unless a viewer page is configured', async () => {
    expect(await watchLink({ viewerUrl: '' })).toBeUndefined();
  });

  it('is left out when the file is not a page', async () => {
    expect(await watchLink({}, 'application/gzip')).toBeUndefined();
  });

  it('keeps the query of the viewer address and never contains the key', async () => {
    const link = new URL((await watchLink({ viewerUrl: `${viewerUrl}?tenant=a` })) ?? '');
    expect(link.origin + link.pathname).toBe(viewerUrl);
    expect(link.searchParams.get('tenant')).toBe('a');
    expect(link.href).not.toContain('key');
  });

  it('must be https, except on this computer', () => {
    const make = (url: string) => () => linear({ apiKey: 'key', viewerUrl: url });
    expect(make('http://app.test/view')).toThrow('viewerUrl');
    expect(make('/view')).toThrow('viewerUrl');
    expect(make('javascript:alert(1)')).toThrow('viewerUrl');
    expect(make('http://localhost:3000/view')).not.toThrow();
    expect(make('http://127.0.0.1:3000/view')).not.toThrow();
  });
});

describe('linearViewer', () => {
  it('fetches the file with the key and shows it', async () => {
    const files = storage();
    const response = await open(await watchLink(), files);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(page);
    expect(files.calls.map((call) => call.url)).toEqual([assetUrl]);
    expect(files.calls[0]?.headers.get('authorization')).toBe('key');
  });

  it('locks the page down and keeps it out of caches', async () => {
    const { headers } = await open(await watchLink());
    const policy = headers.get('content-security-policy') ?? '';
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain('sandbox allow-scripts allow-same-origin');
    expect(policy).not.toContain('connect-src');
    expect(headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(headers.get('cache-control')).toBe('private, no-store');
    expect(headers.get('x-content-type-options')).toBe('nosniff');
    expect(headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('refuses people who may not watch, before looking at the link', async () => {
    const files = storage();
    for (const link of [await watchLink(), viewerUrl]) {
      const response = await open(link, { ...files, authorizeViewer: () => false });
      expect(response.status).toBe(403);
    }
    expect(files.calls).toHaveLength(0);
  });

  it('refuses everyone when the access check fails', async () => {
    const files = storage();
    const authorizeViewer = (): Promise<boolean> => Promise.reject(new Error('session store down'));
    await expect(open(await watchLink(), { ...files, authorizeViewer })).rejects.toThrow();
    expect(files.calls).toHaveLength(0);
  });

  it('can send people to a login page', async () => {
    const login = new Response(null, { status: 302, headers: { location: '/login' } });
    const files = storage();
    const response = await open(await watchLink(), { ...files, authorizeViewer: () => login });
    expect(response).toBe(login);
    expect(files.calls).toHaveLength(0);
  });

  it('refuses changed, unsigned and foreign links without contacting Linear', async () => {
    const files = storage();
    const link = (await watchLink()) ?? '';
    const other = new URL(link);
    other.searchParams.set('file', 'https://uploads.linear.app/a/b/other');
    const unsigned = new URL(link);
    unsigned.searchParams.delete('signature');
    const garbled = new URL(link);
    garbled.searchParams.set('signature', '%%%');
    const foreign = await watchLink({ apiKey: 'another key' });
    for (const bad of [other.href, unsigned.href, garbled.href, foreign, viewerUrl]) {
      expect((await open(bad, files)).status).toBe(404);
    }
    expect(files.calls).toHaveLength(0);
  });

  it('sends the key to no host but Linear storage, even for a signed link', async () => {
    const files = storage();
    for (const asset of [
      'https://evil.test/a',
      'http://uploads.linear.app/a',
      'https://uploads.linear.app.evil.test/a',
      'https://uploads.linear.app:8443/a',
    ]) {
      expect((await open(await watchLink({ asset }), files)).status).toBe(404);
    }
    expect(files.calls).toHaveLength(0);
  });

  it('keeps links working across key changes when linkSecret is set', async () => {
    const linkSecret = 'a-long-secret-of-32-characters-or-more';
    const link = await watchLink({ apiKey: 'Bearer old', linkSecret });
    expect((await open(link, { apiKey: 'Bearer new', linkSecret })).status).toBe(200);
    expect((await open(link, { apiKey: 'Bearer new' })).status).toBe(404);
  });

  it('explains a missing file and hides the details of other failures', async () => {
    const errors: unknown[] = [];
    const onError = (error: unknown): void => void errors.push(error);
    const link = await watchLink();
    const gone = storage(() => new Response('private detail', { status: 404 }));
    expect((await open(link, { ...gone, onError })).status).toBe(404);
    for (const answer of [
      () => new Response('private detail', { status: 401 }),
      () => Promise.reject(new Error('private detail')),
    ]) {
      const response = await open(link, { ...storage(answer), onError });
      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain('private detail');
    }
    expect(errors).toHaveLength(2);
  });

  it('answers only GET', async () => {
    expect((await open(await watchLink(), {}, { method: 'POST' })).status).toBe(405);
  });

  it('refuses an empty key or a short secret at startup', () => {
    const authorizeViewer = (): boolean => true;
    expect(() => linearViewer({ apiKey: '', authorizeViewer })).toThrow('apiKey');
    expect(() => linearViewer({ apiKey: 'k', linkSecret: 'short', authorizeViewer })).toThrow(
      'linkSecret',
    );
  });
});
