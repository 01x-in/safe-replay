import * as z from 'zod/mini';
import type { Attachment, Destination, Report } from './index';
import { escapeMarkdown, escapeUrl } from './markdown';

const API_URL = 'https://api.github.com/repos/';
const SAVE_ATTEMPTS = 3;

const repoName = (option: string): z.ZodMiniString =>
  z.string().check(z.regex(/^[\w.-]+\/[\w.-]+$/, `${option} must be "owner/name"`));

const ConfigSchema = z.object({
  token: z.string().check(z.minLength(1, 'token is empty')),
  repo: repoName('repo'),
  replayRepo: z.optional(repoName('replayRepo')),
  labels: z.optional(z.array(z.string())),
});

export interface GitHubOptions {
  /** Needs "Issues: write" on `repo` and "Contents: write" on `replayRepo`. */
  token: string;
  /** Repository that receives the issues, as `owner/name`. */
  repo: string;
  /** Private repository that stores the replay files, as `owner/name`. Not used with `linkOnly`. */
  replayRepo?: string;
  labels?: string[];
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const FailureSchema = z.object({ message: z.string() });
const RepoSchema = z.object({ visibility: z.string() });
const FileSchema = z.object({ content: z.object({ html_url: z.string() }) });
const IssueSchema = z.object({ html_url: z.string() });

/** `Buffer` is missing in some runtimes, and one call with every byte would overflow the stack. */
function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

/** An invisible space after `@` and `#` stops GitHub from notifying people or linking issues. */
function literal(text: string): string {
  return escapeMarkdown(text.replace(/&/g, '&amp;')).replace(/[@#]/g, '$&&#8203;');
}

function describeIssue(
  report: Report,
  watchUrl: string | undefined,
  file?: { name: string; url: string },
): string {
  const inline = (text: string): string => literal(text.replace(/\s+/g, ' '));
  return [
    literal(report.description),
    ...(watchUrl ? [`[Watch replay](${escapeUrl(watchUrl)})`] : []),
    ...(file ? [`[${file.name}](${file.url}) (download it, then open it in a browser)`] : []),
    [
      `- Page: ${inline(report.route)}`,
      `- Reported: ${new Date(report.capturedAt).toISOString()}`,
      `- Browser: ${inline(report.userAgent)}`,
    ].join('\n'),
  ].join('\n\n');
}

/** Saves the replay in a private repository and opens an issue that links to it. */
export function github(options: GitHubOptions): Destination {
  const config = ConfigSchema.safeParse(options);
  if (!config.success) {
    throw new Error(`github: ${config.error.issues.map((issue) => issue.message).join('; ')}`);
  }
  const { token, repo, replayRepo, labels } = config.data;
  const send = options.fetch ?? fetch;

  function request(method: string, path: string, body?: unknown): Promise<Response> {
    return send(API_URL + path, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'user-agent': 'safe-replay',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function read<T extends z.ZodMiniType>(
    response: Response,
    step: string,
    schema: T,
  ): Promise<z.output<T>> {
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const failure = FailureSchema.safeParse(body);
      const reason = failure.success ? `: ${failure.data.message}` : '';
      throw new Error(`GitHub failed to ${step} with HTTP ${response.status}${reason}`);
    }
    const answer = schema.safeParse(body);
    if (!answer.success) throw new Error(`GitHub sent an unexpected answer to: ${step}`);
    return answer.data;
  }

  async function save(replay: Attachment): Promise<string> {
    if (!replayRepo) throw new Error('github: set replayRepo, the private repo for replay files');
    // Checked every time: a repository can be made public after this was set up.
    const { visibility } = await read(
      await request('GET', replayRepo),
      `check ${replayRepo}`,
      RepoSchema,
    );
    if (visibility !== 'private') {
      throw new Error(`${replayRepo} is ${visibility}. Replays are only saved to a private repo.`);
    }
    const path = `${replayRepo}/contents/replays/${crypto.randomUUID()}/${replay.filename}`;
    const body = { message: 'Add replay', content: toBase64(replay.bytes) };
    let response = await request('PUT', path, body);
    // Each save is a commit, so two reports at the same moment can conflict.
    for (let attempt = 1; response.status === 409 && attempt < SAVE_ATTEMPTS; attempt += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, attempt * 200 + Math.random() * 200);
      });
      response = await request('PUT', path, body);
    }
    return (await read(response, 'save the replay', FileSchema)).content.html_url;
  }

  async function createIssue(
    report: Report,
    watchUrl?: string,
    replay?: Attachment,
  ): Promise<{ url: string }> {
    const file = replay && { name: replay.filename, url: await save(replay) };
    const issue = await read(
      await request('POST', `${repo}/issues`, {
        title: report.title,
        body: describeIssue(report, watchUrl, file),
        ...(labels ? { labels } : {}),
      }),
      'create the issue',
      IssueSchema,
    );
    return { url: issue.html_url };
  }

  return {
    name: 'github',
    deliver: (report, replay) => createIssue(report, replay.watchUrl, replay),
    deliverLink: (report, { watchUrl }) => createIssue(report, watchUrl),
  };
}
