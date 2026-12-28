import { describe, expect, it } from 'vitest';
import { type Attachment, type Report, linear } from '../src/index';

const teamId = '9cfb482a-81e3-4154-b5b9-2c805e70a02d';
const labelId = '1f0f1a52-6d3c-4f0e-9a57-0f6b0c9d7e11';
const uploadUrl = 'https://storage.test/signed';
const assetUrl = 'https://uploads.linear.app/a/b/c';
const issueUrl = 'https://linear.app/acme/issue/ENG-1/save-fails';

const report: Report = {
  title: 'Save fails',
  description: 'I clicked save.\n1. Nothing happened',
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
  variables: Record<string, unknown>;
}

const uploadReady = {
  data: {
    fileUpload: {
      success: true,
      uploadFile: { uploadUrl, assetUrl, headers: [{ key: 'x-signed', value: 'yes' }] },
    },
  },
};
const issueReady = { data: { issueCreate: { success: true, issue: { url: issueUrl } } } };

/** Answers in the shapes that Linear's published schema describes. */
function fakeLinear(
  answers: { upload?: () => Response; put?: () => Response; issue?: () => Response } = {},
): { calls: Call[]; fetch: (url: string, init: RequestInit) => Promise<Response> } {
  const calls: Call[] = [];
  return {
    calls,
    async fetch(url, init) {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
      calls.push({
        url,
        init,
        headers: new Headers(init.headers),
        variables: body.variables ?? {},
      });
      if (url === uploadUrl) return answers.put?.() ?? new Response(null, { status: 200 });
      if (url !== 'https://api.linear.app/graphql') throw new Error(`Unexpected URL ${url}`);
      return String(body.query).includes('fileUpload')
        ? (answers.upload?.() ?? Response.json(uploadReady))
        : (answers.issue?.() ?? Response.json(issueReady));
    },
  };
}

function issueInput(calls: Call[]): Record<string, unknown> {
  return calls[2]?.variables['input'] as Record<string, unknown>;
}

describe('linear', () => {
  it('uploads the replay, then creates an issue that links to it', async () => {
    const api = fakeLinear();
    const result = await linear({ apiKey: 'key', teamId, fetch: api.fetch }).deliver(
      report,
      replay,
    );

    expect(result).toEqual({ url: issueUrl });
    expect(api.calls.map((call) => call.url)).toEqual([
      'https://api.linear.app/graphql',
      uploadUrl,
      'https://api.linear.app/graphql',
    ]);
    expect(api.calls[0]?.variables).toEqual({
      contentType: 'text/html',
      filename: 'replay.html',
      size: replay.bytes.byteLength,
    });
    const input = issueInput(api.calls);
    expect(input).toMatchObject({ teamId, title: 'Save fails' });
    expect(input).not.toHaveProperty('labelIds');
    expect(input['description']).toContain(`[replay.html](${assetUrl})`);
    expect(input['description']).toContain('I clicked save.\n1. Nothing happened');
    expect(input['description']).toContain('/patients/');
    expect(input['description']).toContain('2026-01-02T03:04:05.000Z');
  });

  it('sends the signed headers and exact bytes, but never the key, to storage', async () => {
    const api = fakeLinear();
    await linear({ apiKey: 'key', teamId, fetch: api.fetch }).deliver(report, replay);

    const put = api.calls[1];
    expect(put?.init.method).toBe('PUT');
    expect(put?.headers.get('content-type')).toBe('text/html');
    expect(put?.headers.get('x-signed')).toBe('yes');
    expect(put?.headers.has('authorization')).toBe(false);
    const sent = await new Response(put?.init.body ?? null).arrayBuffer();
    expect(new Uint8Array(sent)).toEqual(replay.bytes);
    expect(api.calls[0]?.headers.get('authorization')).toBe('key');
    expect(api.calls[2]?.headers.get('authorization')).toBe('key');
  });

  it('adds labels when configured', async () => {
    const api = fakeLinear();
    const destination = linear({ apiKey: 'key', teamId, labelIds: [labelId], fetch: api.fetch });
    await destination.deliver(report, replay);
    expect(issueInput(api.calls)).toMatchObject({ labelIds: [labelId] });
  });

  it('shows typed text literally, so it cannot add images, links or HTML', async () => {
    const api = fakeLinear();
    await linear({ apiKey: 'key', teamId, fetch: api.fetch }).deliver(
      { ...report, description: '![x](https://evil.test/a.png) <b>hi</b>', userAgent: '[a](b)\n# c' },
      replay,
    );
    const description = String(issueInput(api.calls)['description']);
    expect(description).toContain('!\\[x\\](https://evil.test/a.png) \\<b\\>hi\\</b\\>');
    expect(description).toContain('\\[a\\](b) # c');
  });

  it.each([
    [
      'a GraphQL error sent with HTTP 200',
      { upload: () => Response.json({ errors: [{ message: 'Bad team' }] }) },
      'Bad team',
      1,
    ],
    [
      'a rate limit',
      {
        upload: () =>
          Response.json(
            { errors: [{ message: 'Slow down', extensions: { code: 'RATELIMITED' } }] },
            { status: 429 },
          ),
      },
      'HTTP 429: Slow down (RATELIMITED)',
      1,
    ],
    [
      'an answer that is not JSON',
      { upload: () => new Response('<html>', { status: 502 }) },
      'HTTP 502',
      1,
    ],
    [
      'an upload that was not prepared',
      { upload: () => Response.json({ data: { fileUpload: { success: false, uploadFile: null } } }) },
      'did not prepare',
      1,
    ],
    ['a refused upload', { put: () => new Response(null, { status: 403 }) }, 'HTTP 403', 2],
    [
      'an issue that was not created',
      { issue: () => Response.json({ data: { issueCreate: { success: false, issue: null } } }) },
      'did not create',
      3,
    ],
  ])('fails and stops on %s', async (_name, answers, message, callCount) => {
    const api = fakeLinear(answers);
    const delivery = linear({ apiKey: 'secret-key', teamId, fetch: api.fetch }).deliver(
      report,
      replay,
    );
    await expect(delivery).rejects.toThrow(message);
    await expect(delivery).rejects.not.toThrow('secret-key');
    expect(api.calls).toHaveLength(callCount);
  });

  it('rejects a team key or an empty API key at startup', () => {
    expect(() => linear({ apiKey: 'key', teamId: 'ENG' })).toThrow('teamId must be');
    expect(() => linear({ apiKey: '', teamId })).toThrow('apiKey is empty');
  });
});

describe('linear without a teamId', () => {
  const eng = { id: teamId, key: 'ENG' };
  const ops = { id: labelId, key: 'OPS' };

  /** `mine` are the teams of the key's owner; `all` are the teams the key can see. */
  function withTeams(mine: object[], all: object[] = mine) {
    const api = fakeLinear();
    let lookups = 0;
    return {
      calls: api.calls,
      lookups: (): number => lookups,
      async fetch(url: string, init: RequestInit): Promise<Response> {
        if (!String(init.body).includes('viewer')) return api.fetch(url, init);
        lookups += 1;
        return Response.json({
          data: { teams: { nodes: all }, viewer: { teams: { nodes: mine } } },
        });
      },
    };
  }

  it('uses the only team the key owner belongs to, and looks it up once', async () => {
    const api = withTeams([eng], [ops, eng]);
    const destination = linear({ apiKey: 'key', fetch: api.fetch });
    await destination.deliver(report, replay);
    await destination.deliver(report, replay);
    expect(issueInput(api.calls)).toMatchObject({ teamId });
    expect(api.lookups()).toBe(1);
  });

  it('finds a team by its short key', async () => {
    const api = withTeams([ops], [ops, eng]);
    await linear({ apiKey: 'key', team: 'eng', fetch: api.fetch }).deliver(report, replay);
    expect(issueInput(api.calls)).toMatchObject({ teamId });
  });

  it.each([
    ['several teams', undefined, [eng, ops], 'Set team to one of: ENG, OPS'],
    ['no team', undefined, [], 'Set team to one of: ENG, OPS'],
    ['an unknown key', 'NOPE', [eng], 'no team "NOPE". Set team to one of: ENG, OPS'],
  ])('sends nothing with %s', async (_name, team, mine, message) => {
    const api = withTeams(mine, [eng, ops]);
    const destination = linear({ apiKey: 'key', ...(team ? { team } : {}), fetch: api.fetch });
    await expect(destination.deliver(report, replay)).rejects.toThrow(message);
    expect(api.calls).toHaveLength(0);
  });

  it('looks again after a failed lookup', async () => {
    const api = withTeams([eng]);
    let down = true;
    const destination = linear({
      apiKey: 'key',
      fetch: async (url, init) => (down ? new Response('', { status: 503 }) : api.fetch(url, init)),
    });
    await expect(destination.deliver(report, replay)).rejects.toThrow('HTTP 503');
    down = false;
    expect(await destination.deliver(report, replay)).toEqual({ url: issueUrl });
  });
});
