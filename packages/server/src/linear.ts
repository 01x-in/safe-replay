import * as z from 'zod/mini';
import type { Attachment, Destination, Report } from './index';
import { LinkSecretSchema } from './linear-viewer';
import { signLink } from './link';
import { escapeMarkdown } from './markdown';

const API_URL = 'https://api.linear.app/graphql';

/** Links open in the reader's browser, so plain HTTP is only accepted for local development. */
function isViewerUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  const local = hostname === 'localhost' || hostname === '127.0.0.1';
  return protocol === 'https:' || (protocol === 'http:' && local);
}

const ConfigSchema = z.object({
  apiKey: z.string().check(z.minLength(1, 'apiKey is empty')),
  team: z.optional(z.string()),
  teamId: z.optional(
    z.guid('teamId must be the UUID of the team. For a key such as "ENG", use team'),
  ),
  labelIds: z.optional(z.array(z.guid('labelIds must be label UUIDs'))),
  viewerUrl: z.optional(
    z.string().check(z.refine(isViewerUrl, 'viewerUrl must be a full https:// address')),
  ),
  linkSecret: LinkSecretSchema,
});

export interface LinearOptions {
  /** Sent as the Authorization header. For an OAuth token, pass `Bearer <token>`. */
  apiKey: string;
  /** Key of the team that receives the issues, such as `ENG`. Not needed if you are in one team. */
  team?: string;
  /** UUID of the team, instead of `team`. Saves looking it up. */
  teamId?: string;
  /** UUIDs of labels to put on each issue. */
  labelIds?: string[];
  /** Public address of your `linearViewer` route. Adds a "Watch replay" link to each issue. */
  viewerUrl?: string;
  /**
   * Signs the "Watch replay" links, instead of `apiKey`. Set it if the key changes, as OAuth tokens
   * do, because links stop working when their secret changes. At least 32 characters.
   */
  linkSecret?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const ErrorsSchema = z.object({
  errors: z.array(
    z.object({
      message: z.string(),
      extensions: z.optional(z.object({ code: z.optional(z.string()) })),
    }),
  ),
});
const EnvelopeSchema = z.object({ data: z.unknown() });
const TeamListSchema = z.object({
  nodes: z.array(z.object({ id: z.string(), key: z.string() })),
});
const TeamsSchema = z.object({
  teams: TeamListSchema,
  viewer: z.object({ teams: TeamListSchema }),
});
const UploadSchema = z.object({
  fileUpload: z.object({
    success: z.boolean(),
    uploadFile: z.nullable(
      z.object({
        uploadUrl: z.string(),
        assetUrl: z.string(),
        headers: z.array(z.object({ key: z.string(), value: z.string() })),
      }),
    ),
  }),
});
const IssueSchema = z.object({
  issueCreate: z.object({
    success: z.boolean(),
    issue: z.nullable(z.object({ url: z.string() })),
  }),
});

const TEAMS = `query {
  teams(first: 250) { nodes { id key } }
  viewer { teams(first: 250) { nodes { id key } } }
}`;
const UPLOAD = `mutation ($contentType: String!, $filename: String!, $size: Int!) {
  fileUpload(contentType: $contentType, filename: $filename, size: $size) {
    success
    uploadFile { uploadUrl assetUrl headers { key value } }
  }
}`;
const CREATE_ISSUE = `mutation ($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { url } }
}`;

function describeIssue(
  report: Report,
  watchUrl: string | undefined,
  file?: { name: string; url: string },
): string {
  const inline = (text: string): string => escapeMarkdown(text.replace(/\s+/g, ' '));
  return [
    escapeMarkdown(report.description),
    ...(watchUrl ? [`[Watch replay](${watchUrl})`] : []),
    ...(file ? [`[${file.name}](${file.url})`] : []),
    [
      `- Page: ${inline(report.route)}`,
      `- Reported: ${new Date(report.capturedAt).toISOString()}`,
      `- Browser: ${inline(report.userAgent)}`,
    ].join('\n'),
  ].join('\n\n');
}

/** Uploads the replay to Linear's private storage and creates an issue that links to it. */
export function linear(options: LinearOptions): Destination {
  const config = ConfigSchema.safeParse(options);
  if (!config.success) {
    throw new Error(`linear: ${config.error.issues.map((issue) => issue.message).join('; ')}`);
  }
  const { apiKey, team, labelIds, viewerUrl, linkSecret = apiKey } = config.data;
  let teamId = config.data.teamId;
  const send = options.fetch ?? fetch;

  async function query<T extends z.ZodMiniType>(
    document: string,
    variables: Record<string, unknown>,
    schema: T,
  ): Promise<z.output<T>> {
    const response = await send(API_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: apiKey },
      body: JSON.stringify({ query: document, variables }),
    });
    const body: unknown = await response.json().catch(() => null);
    // Linear can report errors with HTTP 200, so the body is checked whatever the status.
    const failure = ErrorsSchema.safeParse(body);
    const first = failure.success ? failure.data.errors[0] : undefined;
    if (first) {
      const code = first.extensions?.code;
      throw new Error(
        `Linear answered with HTTP ${response.status}: ${first.message}${code ? ` (${code})` : ''}`,
      );
    }
    const envelope = EnvelopeSchema.safeParse(body);
    const answer = schema.safeParse(envelope.data?.data);
    if (!response.ok || !answer.success) {
      throw new Error(`Linear sent an unexpected answer with HTTP ${response.status}`);
    }
    return answer.data;
  }

  async function findTeam(): Promise<string> {
    const { teams, viewer } = await query(TEAMS, {}, TeamsSchema);
    const matches = team
      ? teams.nodes.filter(({ key }) => key.toLowerCase() === team.toLowerCase())
      : viewer.teams.nodes;
    const [match, another] = matches;
    // Never guess: a wrong guess would post into another team's backlog.
    if (!match || another) {
      const problem = team ? `no team "${team}"` : `${matches.length} teams to choose from`;
      const keys = teams.nodes.map(({ key }) => key).join(', ');
      throw new Error(`Linear: ${problem}. Set team to one of: ${keys}`);
    }
    return match.id;
  }

  async function upload(replay: Attachment): Promise<string> {
    const { fileUpload } = await query(
      UPLOAD,
      {
        contentType: replay.contentType,
        filename: replay.filename,
        size: replay.bytes.byteLength,
      },
      UploadSchema,
    );
    if (!fileUpload.success || !fileUpload.uploadFile) {
      throw new Error('Linear did not prepare the upload');
    }
    const { uploadUrl, assetUrl, headers: signed } = fileUpload.uploadFile;
    // The URL is already signed: the API key must not be sent to the storage host.
    const headers = new Headers({
      'content-type': replay.contentType,
      'cache-control': 'public, max-age=31536000',
    });
    for (const { key, value } of signed) headers.set(key, value);
    const response = await send(uploadUrl, {
      method: 'PUT',
      headers,
      body: new Uint8Array(replay.bytes),
    });
    if (!response.ok) throw new Error(`Linear refused the upload with HTTP ${response.status}`);
    return assetUrl;
  }

  return {
    name: 'linear',
    async deliver(report, replay) {
      teamId ??= await findTeam();
      // Upload first: if it fails, no issue exists yet and a retry cannot make a duplicate.
      const file =
        'bytes' in replay
          ? { name: replay.filename, url: await upload(replay), type: replay.contentType }
          : undefined;
      // The viewer page can only show HTML, not raw events.
      const watchUrl =
        replay.watchUrl ??
        (viewerUrl && file?.type === 'text/html'
          ? await signLink(viewerUrl, file.url, linkSecret)
          : undefined);
      const { issueCreate } = await query(
        CREATE_ISSUE,
        {
          input: {
            teamId,
            title: report.title,
            description: describeIssue(report, watchUrl, file),
            ...(labelIds ? { labelIds } : {}),
          },
        },
        IssueSchema,
      );
      if (!issueCreate.success || !issueCreate.issue) {
        throw new Error('Linear did not create the issue');
      }
      return { url: issueCreate.issue.url };
    },
  };
}
