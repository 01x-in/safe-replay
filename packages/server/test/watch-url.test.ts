import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  type Attachment,
  type HandlerOptions,
  type Report,
  createReportHandler,
  github,
  linear,
  replayPage,
  slack,
} from '../src/index';

const address = 'https://replays.test/replays/a(b)|c>';
const watchUrl = 'https://replays.test/replays/a%28b%29%7Cc%3E';
const report: Report = {
  title: 'Save fails',
  description: '',
  route: '/',
  capturedAt: 1,
  replayFrom: 0,
  userAgent: 'Test',
};
const replay: Attachment = {
  filename: 'replay.html',
  contentType: 'text/html',
  bytes: new Uint8Array([1]),
  watchUrl: address,
};

function send(options: Partial<HandlerOptions>): Promise<Response> {
  const body = new FormData();
  body.set('report', JSON.stringify({ ...report, title: 'Call 415-555-0134' }));
  body.set('replay', new Blob([gzipSync('[]')]));
  return createReportHandler({
    authorize: () => true,
    destinations: [{ name: 'none', deliver: async () => ({}) }],
    renderReplay: () => '<p>replay</p>',
    ...options,
  })(new Request('https://app.test/report', { method: 'POST', body }));
}

describe('saveReplay', () => {
  it('receives the redacted report and the recording, and passes the address on', async () => {
    const saved: { report: Report; recording: Uint8Array }[] = [];
    const received: Attachment[] = [];
    const response = await send({
      async saveReplay(given, recording) {
        saved.push({ report: given, recording });
        return watchUrl;
      },
      destinations: [
        {
          name: 'test',
          async deliver(_report, file) {
            received.push(file);
            return {};
          },
        },
      ],
    });
    expect(response.status).toBe(201);
    expect(saved).toMatchObject([{ report: { title: 'Call [redacted]' } }]);
    expect(gunzipSync(saved[0]?.recording ?? '').toString()).toBe('[]');
    // Destinations still get the page.
    expect(new TextDecoder().decode(received[0]?.bytes)).toBe('<p>replay</p>');
    expect(received[0]?.watchUrl).toBe(watchUrl);
  });

  it('still sends the report when saving fails', async () => {
    const errors: string[] = [];
    let received: Attachment | undefined;
    const response = await send({
      saveReplay: () => Promise.reject(new Error('disk full')),
      onError: (name) => errors.push(name),
      destinations: [
        {
          name: 'test',
          async deliver(_report, file) {
            received = file;
            return {};
          },
        },
      ],
    });
    expect(response.status).toBe(201);
    expect(received).toBeDefined();
    expect(received?.watchUrl).toBeUndefined();
    expect(errors).toEqual(['saveReplay']);
  });
});

it('sends the report when saveReplay fails before it returns a promise', async () => {
  const errors: string[] = [];
  const response = await send({
    saveReplay: () => {
      throw new Error('not configured');
    },
    onError: (name) => errors.push(name),
  });
  expect(response.status).toBe(201);
  expect(errors).toEqual(['saveReplay']);
});

describe('the Watch replay link', () => {
  const bodies: string[] = [];
  const record = (init: RequestInit): void => {
    bodies.push(init.body instanceof URLSearchParams ? init.body.toString() : String(init.body));
  };

  it('is shown in Linear', async () => {
    let description = '';
    await linear({
      apiKey: 'key',
      teamId: '9cfb482a-81e3-4154-b5b9-2c805e70a02d',
      async fetch(url, init) {
        if (url === 'https://s.test/') return new Response(null);
        const { query, variables } = JSON.parse(String(init.body));
        if (query.includes('fileUpload')) {
          const uploadFile = {
            uploadUrl: 'https://s.test/',
            assetUrl: 'https://u.test/',
            headers: [],
          };
          return Response.json({ data: { fileUpload: { success: true, uploadFile } } });
        }
        description = variables.input.description;
        return Response.json({ data: { issueCreate: { success: true, issue: { url: '' } } } });
      },
    }).deliver(report, replay);
    expect(description).toContain(`[Watch replay](${watchUrl})`);
  });

  it('is shown in Slack', async () => {
    bodies.length = 0;
    await slack({
      token: 'token',
      channelId: 'C0123',
      async fetch(_url, init) {
        record(init);
        return Response.json({ ok: true, upload_url: 'https://up.test/', file_id: 'F1' });
      },
    }).deliver(report, replay);
    const comment = new URLSearchParams(bodies.at(-1)).get('initial_comment');
    expect(comment).toContain(`<${watchUrl}|Watch replay>`);
  });

  it('is shown in GitHub', async () => {
    bodies.length = 0;
    await github({
      token: 'token',
      repo: 'a/b',
      replayRepo: 'a/c',
      async fetch(_url, init) {
        record(init);
        return Response.json({
          visibility: 'private',
          content: { html_url: 'https://github.com/f' },
          html_url: 'https://github.com/i',
        });
      },
    }).deliver(report, replay);
    expect(JSON.parse(bodies.at(-1) ?? '').body).toContain(`[Watch replay](${watchUrl})`);
  });
});

it('replayPage locks the page down', () => {
  const { headers } = replayPage('<p>replay</p>');
  // A forged replay could otherwise call other websites, or your app, as the person watching.
  expect(headers.get('content-security-policy')).not.toContain('http');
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
