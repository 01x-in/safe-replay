import { describe, expect, it } from 'vitest';
import { type Attachment, type Report, slack } from '../src/index';

const channelId = 'C0123AB4CDE';
const prepareUrl = 'https://slack.com/api/files.getUploadURLExternal';
const uploadUrl = 'https://files.slack.com/upload/v1/abc';
const completeUrl = 'https://slack.com/api/files.completeUploadExternal';

const report: Report = {
  title: 'Save fails',
  description: 'I clicked save.\nNothing happened',
  route: '/patients/*',
  capturedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  replayFrom: 0,
  userAgent: 'TestBrowser/1.0',
};
// Non-ASCII, so counting characters instead of bytes gives the wrong size.
const replay: Attachment = {
  filename: 'replay.html',
  contentType: 'text/html',
  bytes: new TextEncoder().encode('<p>•••</p>'),
};

interface Call {
  url: string;
  headers: Headers;
  init: RequestInit;
  fields: URLSearchParams;
}

/** Answers in the shapes that Slack's method pages describe. */
function fakeSlack(
  answers: { prepare?: () => Response; put?: () => Response; complete?: () => Response } = {},
): { calls: Call[]; fetch: (url: string, init: RequestInit) => Promise<Response> } {
  const calls: Call[] = [];
  return {
    calls,
    async fetch(url, init) {
      const fields = init.body instanceof URLSearchParams ? init.body : new URLSearchParams();
      calls.push({ url, init, headers: new Headers(init.headers), fields });
      if (url === prepareUrl) {
        return (
          answers.prepare?.() ??
          Response.json({ ok: true, upload_url: uploadUrl, file_id: 'F123ABC456' })
        );
      }
      if (url === uploadUrl) return answers.put?.() ?? new Response('OK - 12');
      if (url === completeUrl) {
        return (
          answers.complete?.() ??
          Response.json({ ok: true, files: [{ id: 'F123ABC456', title: 'replay.html' }] })
        );
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  };
}

describe('slack', () => {
  it('uploads the replay, then posts it to the channel with the report', async () => {
    const api = fakeSlack();
    await slack({ token: 'token', channelId, fetch: api.fetch }).deliver(report, replay);

    expect(api.calls.map((call) => call.url)).toEqual([prepareUrl, uploadUrl, completeUrl]);
    expect(Object.fromEntries(api.calls[0]?.fields ?? [])).toEqual({
      filename: 'replay.html',
      length: String(replay.bytes.byteLength),
    });
    const post = api.calls[2]?.fields;
    expect(post?.get('channel_id')).toBe(channelId);
    expect(JSON.parse(post?.get('files') ?? '')).toEqual([
      { id: 'F123ABC456', title: 'replay.html' },
    ]);
    const comment = post?.get('initial_comment');
    expect(comment).toContain('*Save fails*');
    expect(comment).toContain('I clicked save.\nNothing happened');
    expect(comment).toContain('/patients/*');
    expect(comment).toContain('2026-01-02T03:04:05.000Z');
    expect(comment).toContain('TestBrowser/1.0');
  });

  it('sends the exact bytes, but never the token, to the upload address', async () => {
    const api = fakeSlack();
    await slack({ token: 'token', channelId, fetch: api.fetch }).deliver(report, replay);

    const upload = api.calls[1];
    expect(upload?.init.method).toBe('POST');
    expect(upload?.headers.has('authorization')).toBe(false);
    const sent = await new Response(upload?.init.body ?? null).arrayBuffer();
    expect(new Uint8Array(sent)).toEqual(replay.bytes);
    expect(api.calls[0]?.headers.get('authorization')).toBe('Bearer token');
    expect(api.calls[2]?.headers.get('authorization')).toBe('Bearer token');
  });

  it('cannot be used to notify the channel or disguise a link', async () => {
    const api = fakeSlack();
    await slack({ token: 'token', channelId, fetch: api.fetch }).deliver(
      {
        ...report,
        title: '<!channel>',
        description: '<https://evil.test|Log in> & <@U123>',
        route: '<!here>',
        userAgent: '<!everyone>',
      },
      replay,
    );
    const comment = api.calls[2]?.fields.get('initial_comment');
    expect(comment).not.toMatch(/[<>]/);
    expect(comment).toContain('&lt;!channel&gt;');
    expect(comment).toContain('&lt;https://evil.test|Log in&gt; &amp; &lt;@U123&gt;');
  });

  it.each([
    [
      'an error sent with HTTP 200',
      { prepare: () => Response.json({ ok: false, error: 'invalid_auth' }) },
      'invalid_auth',
      1,
    ],
    [
      'a rate limit',
      { prepare: () => new Response('', { status: 429, headers: { 'retry-after': '30' } }) },
      'HTTP 429',
      1,
    ],
    [
      'an answer without an upload address',
      { prepare: () => Response.json({ ok: true }) },
      'unexpected answer',
      1,
    ],
    ['a refused upload', { put: () => new Response(null, { status: 500 }) }, 'HTTP 500', 2],
    [
      'a channel the app cannot post to',
      { complete: () => Response.json({ ok: false, error: 'not_in_channel' }) },
      'not_in_channel',
      3,
    ],
  ])('fails and stops on %s', async (_name, answers, message, callCount) => {
    const api = fakeSlack(answers);
    const delivery = slack({ token: 'secret-token', channelId, fetch: api.fetch }).deliver(
      report,
      replay,
    );
    await expect(delivery).rejects.toThrow(message);
    await expect(delivery).rejects.not.toThrow('secret-token');
    expect(api.calls).toHaveLength(callCount);
  });

  it('rejects a channel name or an empty token at startup', () => {
    expect(() => slack({ token: 'token', channelId: '#bugs' })).toThrow('channelId must be');
    expect(() => slack({ token: '', channelId })).toThrow('token is empty');
  });
});
