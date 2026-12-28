import { describe, expect, it } from 'vitest';
import { type Attachment, type Report, github } from '../src/index';

const api = 'https://api.github.com/repos';
const fileUrl = 'https://github.com/acme/replays/blob/main/replays/x/replay.html';
const issueUrl = 'https://github.com/acme/app/issues/7';
const options = { token: 'secret-token', repo: 'acme/app', replayRepo: 'acme/replays' };

const report: Report = {
  title: 'Save fails',
  description: 'I clicked save.\nNothing happened',
  route: '/patients/*',
  capturedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  replayFrom: 0,
  userAgent: 'TestBrowser/1.0',
};
// Every byte value, and long enough to need more than one chunk when encoded.
const replay: Attachment = {
  filename: 'replay.html',
  contentType: 'text/html',
  bytes: Uint8Array.from({ length: 100_000 }, (_, index) => index % 256),
};

interface Call {
  method: string;
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** Answers in the shapes that GitHub's REST pages describe. */
function fakeGitHub(
  answers: {
    repo?: () => Response;
    file?: (attempt: number) => Response | null;
    issue?: () => Response;
  } = {},
): { calls: Call[]; fetch: (url: string, init: RequestInit) => Promise<Response> } {
  const calls: Call[] = [];
  let fileAttempts = 0;
  return {
    calls,
    async fetch(url, init) {
      const method = init.method ?? 'GET';
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
      calls.push({ method, url, headers: new Headers(init.headers), body });
      if (method === 'GET' && url === `${api}/acme/replays`) {
        return answers.repo?.() ?? Response.json({ visibility: 'private' });
      }
      if (method === 'PUT' && url.startsWith(`${api}/acme/replays/contents/replays/`)) {
        fileAttempts += 1;
        return (
          answers.file?.(fileAttempts) ??
          Response.json({ content: { html_url: fileUrl } }, { status: 201 })
        );
      }
      if (method === 'POST' && url === `${api}/acme/app/issues`) {
        return answers.issue?.() ?? Response.json({ html_url: issueUrl }, { status: 201 });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    },
  };
}

const conflict = (): Response => Response.json({ message: 'is at abc' }, { status: 409 });

describe('github', () => {
  it('saves the replay in the private repo, then opens an issue that links to it', async () => {
    const fake = fakeGitHub();
    const result = await github({ ...options, fetch: fake.fetch }).deliver(report, replay);

    expect(result).toEqual({ url: issueUrl });
    expect(fake.calls.map((call) => call.method)).toEqual(['GET', 'PUT', 'POST']);
    const saved = Buffer.from(String(fake.calls[1]?.body['content']), 'base64');
    expect(new Uint8Array(saved)).toEqual(replay.bytes);

    const issue = fake.calls[2]?.body;
    expect(issue?.['title']).toBe('Save fails');
    expect(issue).not.toHaveProperty('labels');
    expect(issue?.['body']).toContain(`[replay.html](${fileUrl})`);
    expect(issue?.['body']).toContain('I clicked save.\nNothing happened');
    expect(issue?.['body']).toContain('2026-01-02T03:04:05.000Z');
    for (const { headers } of fake.calls) {
      expect(headers.get('authorization')).toBe('Bearer secret-token');
      expect(headers.get('user-agent')).toBe('safe-replay'); // GitHub rejects requests without one.
    }
  });

  it('gives each replay its own path, with nothing from the report in it', async () => {
    const fake = fakeGitHub();
    const destination = github({ ...options, fetch: fake.fetch });
    await destination.deliver(report, replay);
    await destination.deliver(report, replay);
    const saves = fake.calls.filter((call) => call.method === 'PUT');
    expect(new Set(saves.map((call) => call.url)).size).toBe(2);
    for (const { url, body } of saves) {
      expect(url).toMatch(/\/replays\/[0-9a-f-]{36}\/replay\.html$/);
      expect(body['message']).not.toContain('Save fails');
    }
  });

  it.each(['public', 'internal'])('never uploads to a repo that is %s', async (visibility) => {
    const fake = fakeGitHub({ repo: () => Response.json({ visibility }) });
    const delivery = github({ ...options, fetch: fake.fetch }).deliver(report, replay);
    await expect(delivery).rejects.toThrow(`acme/replays is ${visibility}`);
    expect(fake.calls).toHaveLength(1);
  });

  it('checks again on every report, because a repo can be made public later', async () => {
    let visibility = 'private';
    const fake = fakeGitHub({ repo: () => Response.json({ visibility }) });
    const destination = github({ ...options, fetch: fake.fetch });
    await destination.deliver(report, replay);
    visibility = 'public';
    await expect(destination.deliver(report, replay)).rejects.toThrow('is public');
  });

  it('adds labels when configured', async () => {
    const fake = fakeGitHub();
    await github({ ...options, labels: ['bug'], fetch: fake.fetch }).deliver(report, replay);
    expect(fake.calls[2]?.body).toMatchObject({ labels: ['bug'] });
  });

  it('shows typed text literally, so it cannot notify people or link other issues', async () => {
    const fake = fakeGitHub();
    await github({ ...options, fetch: fake.fetch }).deliver(
      {
        ...report,
        description: '@octocat fixes #12 ![x](https://evil.test/a.png) <b>hi</b> &#64;octocat',
        userAgent: '@acme/team\n# c',
      },
      replay,
    );
    const body = String(fake.calls[2]?.body['body']);
    expect(body).not.toMatch(/@[a-z]/);
    expect(body).not.toMatch(/#1/);
    expect(body).toContain('!\\[x\\](https://evil.test/a.png) \\<b\\>hi\\</b\\>');
    expect(body).toContain('&amp;#');
  });

  it('tries again when two reports are saved at the same moment', async () => {
    const fake = fakeGitHub({ file: (attempt) => (attempt === 1 ? conflict() : null) });
    const result = await github({ ...options, fetch: fake.fetch }).deliver(report, replay);
    expect(result).toEqual({ url: issueUrl });
    expect(fake.calls.map((call) => call.method)).toEqual(['GET', 'PUT', 'PUT', 'POST']);
  });

  it.each([
    [
      'a repo it cannot see',
      { repo: () => Response.json({ message: 'Not Found' }, { status: 404 }) },
      'HTTP 404: Not Found',
      1,
    ],
    ['an unknown visibility', { repo: () => Response.json({}) }, 'unexpected answer', 1],
    ['conflicts that never stop', { file: conflict }, 'HTTP 409', 4],
    [
      'issues being turned off',
      { issue: () => Response.json({ message: 'Issues are disabled' }, { status: 410 }) },
      'HTTP 410: Issues are disabled',
      3,
    ],
  ])('fails and stops on %s', async (_name, answers, message, callCount) => {
    const fake = fakeGitHub(answers);
    const delivery = github({ ...options, fetch: fake.fetch }).deliver(report, replay);
    await expect(delivery).rejects.toThrow(message);
    await expect(delivery).rejects.not.toThrow('secret-token');
    expect(fake.calls).toHaveLength(callCount);
  });

  it('rejects a wrong repo name or an empty token at startup', () => {
    expect(() => github({ ...options, repo: 'app' })).toThrow('repo must be');
    expect(() => github({ ...options, replayRepo: 'https://github.com/a/b' })).toThrow(
      'replayRepo must be',
    );
    expect(() => github({ ...options, token: '' })).toThrow('token is empty');
  });
});
