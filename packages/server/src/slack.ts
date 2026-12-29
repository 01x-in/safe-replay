import * as z from 'zod/mini';
import type { Attachment, Destination, Report } from './index';
import { escapeUrl } from './markdown';

const API_URL = 'https://slack.com/api/';

const ConfigSchema = z.object({
  token: z.string().check(z.minLength(1, 'token is empty')),
  channelId: z
    .string()
    .check(
      z.regex(/^[A-Z][A-Z0-9]+$/, 'channelId must be an ID such as "C0123AB4CDE", not a name'),
    ),
});

export interface SlackOptions {
  /** Bot token with the `files:write` scope, or `chat:write` with `linkOnly`. */
  token: string;
  /** ID of the channel that receives the reports. The app must be a member of it. */
  channelId: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const FailureSchema = z.object({ ok: z.literal(false), error: z.string() });
const UploadSchema = z.object({ ok: z.literal(true), upload_url: z.string(), file_id: z.string() });
const SentSchema = z.object({ ok: z.literal(true) });

/** Slack reads `<...>` as mentions and links, so typed text could otherwise notify a channel. */
function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function describeReport(report: Report, watchUrl = ''): string {
  const inline = (text: string): string => escapeText(text.replace(/\s+/g, ' '));
  return [
    `*${inline(report.title)}*`,
    escapeText(report.description),
    watchUrl && `<${escapeText(escapeUrl(watchUrl))}|Watch replay>`,
    [
      `Page: ${inline(report.route)}`,
      `Reported: ${new Date(report.capturedAt).toISOString()}`,
      `Browser: ${inline(report.userAgent)}`,
    ].join('\n'),
  ]
    .filter((part) => part !== '')
    .join('\n\n');
}

/** Posts each report to a channel, with the replay attached as a file. */
export function slack(options: SlackOptions): Destination {
  const config = ConfigSchema.safeParse(options);
  if (!config.success) {
    throw new Error(`slack: ${config.error.issues.map((issue) => issue.message).join('; ')}`);
  }
  const { token, channelId } = config.data;
  const send = options.fetch ?? fetch;

  async function call<T extends z.ZodMiniType>(
    method: string,
    fields: Record<string, string>,
    schema: T,
  ): Promise<z.output<T>> {
    const response = await send(API_URL + method, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: new URLSearchParams(fields),
    });
    const body: unknown = await response.json().catch(() => null);
    // Slack reports most errors with HTTP 200, so the body is checked whatever the status.
    const failure = FailureSchema.safeParse(body);
    if (failure.success) throw new Error(`Slack ${method} failed: ${failure.data.error}`);
    const answer = schema.safeParse(body);
    if (!response.ok || !answer.success) {
      throw new Error(`Slack ${method} sent an unexpected answer with HTTP ${response.status}`);
    }
    return answer.data;
  }

  async function upload(replay: Attachment): Promise<string> {
    const { upload_url: uploadUrl, file_id: fileId } = await call(
      'files.getUploadURLExternal',
      { filename: replay.filename, length: String(replay.bytes.byteLength) },
      UploadSchema,
    );
    // The address is single-use and needs no token, so the token is not sent to it.
    const response = await send(uploadUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(replay.bytes),
    });
    if (!response.ok) throw new Error(`Slack refused the upload with HTTP ${response.status}`);
    return fileId;
  }

  return {
    name: 'slack',
    async deliver(report, replay) {
      const id = await upload(replay);
      // Nothing appears in Slack until this call, so a failed upload leaves no half-made message.
      await call(
        'files.completeUploadExternal',
        {
          files: JSON.stringify([{ id, title: replay.filename }]),
          channel_id: channelId,
          initial_comment: describeReport(report, replay.watchUrl),
        },
        SentSchema,
      );
      return {};
    },
    async deliverLink(report, { watchUrl }) {
      const text = describeReport(report, watchUrl);
      const fields = { channel: channelId, text, unfurl_links: 'false', unfurl_media: 'false' };
      await call('chat.postMessage', fields, SentSchema);
      return {};
    },
  };
}
