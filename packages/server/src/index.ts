import { type Report, ReportSchema, redactPatterns } from '@safe-replay/core/schema';

export type { Report } from '@safe-replay/core/schema';
export { type GitHubOptions, github } from './github';
export { type LinearOptions, linear } from './linear';
export { type SlackOptions, slack } from './slack';

export interface Attachment {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

/** Anything that can take a JSON report and one file: a tracker, a chat channel, your API. */
export interface Destination {
  name: string;
  deliver(report: Report, replay: Attachment): Promise<{ url?: string }>;
}

export interface HandlerOptions {
  destinations: readonly [Destination, ...Destination[]];
  /** Required: without it, anyone could post to your tracker through this endpoint. */
  authorize(request: Request): boolean | Promise<boolean>;
  maxReplayBytes?: number;
  /**
   * Turns the replay into a page people can open, normally `replayToHtml` from
   * `@safe-replay/viewer`. Without it, destinations receive the raw events as `replay.json.gz`.
   */
  renderReplay?(report: Report, replay: Uint8Array): string | Promise<string>;
  /** Receives the real error. The browser only learns which destination failed. */
  onError?(destination: string, error: unknown): void;
}

function problem(status: number, title: string, detail: string): Response {
  return new Response(JSON.stringify({ type: 'about:blank', title, status, detail }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

function parseReport(value: unknown): Report | null {
  if (typeof value !== 'string') return null;
  try {
    const result = ReportSchema.safeParse(JSON.parse(value));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** Web-standard handler: works in Next.js routes, Hono, Workers, Bun, Deno and Node adapters. */
export function createReportHandler(
  options: HandlerOptions,
): (request: Request) => Promise<Response> {
  const maxReplayBytes = options.maxReplayBytes ?? 10 * 1024 * 1024;

  return async (request) => {
    if (request.method !== 'POST') {
      return problem(405, 'Method not allowed', 'Send the report with POST.');
    }
    if (!(await options.authorize(request))) {
      return problem(401, 'Unauthorized', 'You are not allowed to send reports.');
    }
    // Checked before reading, so an honest client cannot make us buffer a huge body.
    if (Number(request.headers.get('content-length') ?? 0) > maxReplayBytes + 64 * 1024) {
      return problem(413, 'Replay too large', `The limit is ${maxReplayBytes} bytes.`);
    }

    const form = await request.formData().catch(() => null);
    const report = parseReport(form?.get('report'));
    const file = form?.get('replay');
    if (!report) return problem(400, 'Invalid report', 'The "report" field is missing or invalid.');
    if (!(file instanceof Blob)) {
      return problem(400, 'Invalid replay', 'The "replay" file is missing.');
    }
    if (file.size > maxReplayBytes) {
      return problem(413, 'Replay too large', `The limit is ${maxReplayBytes} bytes.`);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
      return problem(400, 'Invalid replay', 'The "replay" file is not gzip data.');
    }

    const safeReport: Report = {
      ...report,
      title: redactPatterns(report.title),
      description: redactPatterns(report.description),
    };
    const attachment: Attachment = options.renderReplay
      ? {
          filename: 'replay.html',
          contentType: 'text/html',
          bytes: new TextEncoder().encode(await options.renderReplay(safeReport, bytes)),
        }
      : { filename: 'replay.json.gz', contentType: 'application/gzip', bytes };

    const delivered: { name: string; url?: string }[] = [];
    const failed: { name: string }[] = [];
    await Promise.all(
      options.destinations.map(async (destination) => {
        try {
          const result = await destination.deliver(safeReport, attachment);
          delivered.push({ name: destination.name, ...result });
        } catch (error) {
          failed.push({ name: destination.name });
          options.onError?.(destination.name, error);
        }
      }),
    );

    if (delivered.length === 0) {
      return problem(502, 'Delivery failed', 'No destination accepted the report.');
    }
    return Response.json({ delivered, failed }, { status: failed.length > 0 ? 207 : 201 });
  };
}

export interface WebhookOptions {
  url: string;
  headers?: Record<string, string>;
  name?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/** Posts multipart form data: a `report` JSON field and a `replay` file. */
export function webhook(options: WebhookOptions): Destination {
  const send = options.fetch ?? fetch;
  return {
    name: options.name ?? 'webhook',
    async deliver(report, replay) {
      const body = new FormData();
      body.set('report', JSON.stringify(report));
      body.set(
        'replay',
        new Blob([new Uint8Array(replay.bytes)], { type: replay.contentType }),
        replay.filename,
      );
      const response = await send(options.url, {
        method: 'POST',
        body,
        headers: options.headers ?? {},
      });
      if (!response.ok) throw new Error(`Webhook answered with HTTP ${response.status}`);
      return {};
    },
  };
}
