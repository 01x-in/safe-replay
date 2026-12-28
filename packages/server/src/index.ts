import { type Report, ReportSchema, redactPatterns } from '@safe-replay/core/schema';
import { problem } from './problem';

export type { Report } from '@safe-replay/core/schema';
export { type GitHubOptions, github } from './github';
export { type LinearOptions, linear } from './linear';
export { type LinearViewerOptions, linearViewer } from './linear-viewer';
export { replayPage } from './page';
export { type SlackOptions, slack } from './slack';

export interface Attachment {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  /** Address where the replay plays in the browser, if `saveReplay` returned one. */
  watchUrl?: string;
}

/** What destinations receive with `linkOnly`: there is no file, so none can be passed on. */
export interface ReplayLink {
  watchUrl: string;
}

/** Anything that can take a JSON report and one file: a tracker, a chat channel, your API. */
export interface Destination {
  name: string;
  deliver(report: Report, replay: Attachment | ReplayLink): Promise<{ url?: string }>;
}

export interface HandlerOptions {
  destinations: readonly [Destination, ...Destination[]];
  /** Required: without it, anyone could post to your tracker through this endpoint. */
  authorize(request: Request): boolean | Promise<boolean>;
  maxReplayBytes?: number;
  /** Limit after unpacking, so a tiny file cannot freeze the reader's browser. Default 100 MB. */
  maxExpandedBytes?: number;
  /**
   * Turns the replay into a page people can open, normally `replayToHtml` from
   * `@safe-replay/viewer`. Without it, destinations receive the raw events as `replay.json.gz`.
   */
  renderReplay?(report: Report, replay: Uint8Array): string | Promise<string>;
  /**
   * Keeps a copy in your own storage and returns the address where your team can watch it. The
   * issue or message then links to it. If this fails, the report is still sent, without the link.
   */
  saveReplay?(report: Report, replay: Attachment): Promise<string>;
  /**
   * Destinations get the text and the address from `saveReplay`, but never the replay itself. If
   * saving fails, nothing is sent and the user is asked to try again.
   */
  linkOnly?: boolean;
  /** Receives the real error. The browser only learns which destination failed. */
  onError?(destination: string, error: unknown): void;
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

/** Reads the body, or returns null as soon as it is larger than `limit`. */
async function readLimited(request: Request, limit: number): Promise<Blob | null> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const reader = request.body?.getReader();
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(new Uint8Array(value));
  }
  return new Blob(chunks);
}

/** Unpacks the replay without keeping it, to learn whether it is valid and how large it gets. */
async function checkGzip(
  bytes: Uint8Array<ArrayBuffer>,
  limit: number,
): Promise<'ok' | 'broken' | 'large'> {
  try {
    const unpacked = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const reader = unpacked.getReader();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return 'ok';
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        return 'large';
      }
    }
  } catch {
    return 'broken';
  }
}

/** Web-standard handler: works in Next.js routes, Hono, Workers, Bun, Deno and Node adapters. */
export function createReportHandler(
  options: HandlerOptions,
): (request: Request) => Promise<Response> {
  if (options.linkOnly && !options.saveReplay) {
    throw new Error('linkOnly needs saveReplay, or nobody could watch the replay');
  }
  const maxReplayBytes = options.maxReplayBytes ?? 10 * 1024 * 1024;
  const maxExpandedBytes = options.maxExpandedBytes ?? 100 * 1024 * 1024;

  return async (request) => {
    if (request.method !== 'POST') {
      return problem(405, 'Method not allowed', 'Send the report with POST.');
    }
    if (!(await options.authorize(request))) {
      return problem(401, 'Unauthorized', 'You are not allowed to send reports.');
    }
    const maxBodyBytes = maxReplayBytes + 64 * 1024;
    const tooLarge = Number(request.headers.get('content-length') ?? 0) > maxBodyBytes;
    // The size header can be missing or wrong, so the body is also counted while it is read.
    const body = tooLarge
      ? null
      : await readLimited(request, maxBodyBytes).catch(() => new Blob([]));
    if (!body) {
      return problem(413, 'Replay too large', `The limit is ${maxReplayBytes} bytes.`);
    }

    const headers = { 'content-type': request.headers.get('content-type') ?? '' };
    const form = await new Response(body, { headers }).formData().catch(() => null);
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
    const gzip = await checkGzip(bytes, maxExpandedBytes);
    if (gzip === 'broken') {
      return problem(400, 'Invalid replay', 'The "replay" file is not valid gzip data.');
    }
    if (gzip === 'large') {
      return problem(413, 'Replay too large', `The limit is ${maxExpandedBytes} bytes unpacked.`);
    }

    const safeReport: Report = {
      ...report,
      title: redactPatterns(report.title),
      description: redactPatterns(report.description),
    };
    const rendered: Attachment = options.renderReplay
      ? {
          filename: 'replay.html',
          contentType: 'text/html',
          bytes: new TextEncoder().encode(await options.renderReplay(safeReport, bytes)),
        }
      : { filename: 'replay.json.gz', contentType: 'application/gzip', bytes };

    const watchUrl = await options.saveReplay?.(safeReport, rendered).catch((error: unknown) => {
      options.onError?.('saveReplay', error);
      return undefined;
    });
    let replay: Attachment | ReplayLink = watchUrl ? { ...rendered, watchUrl } : rendered;
    if (options.linkOnly) {
      if (!watchUrl) return problem(502, 'Delivery failed', 'The replay could not be saved.');
      replay = { watchUrl };
    }

    const delivered: { name: string; url?: string }[] = [];
    const failed: { name: string }[] = [];
    await Promise.all(
      options.destinations.map(async (destination) => {
        try {
          const result = await destination.deliver(safeReport, replay);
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

/** Posts multipart form data: a `report` JSON field, a `replay` file and, if saved, a `watchUrl`. */
export function webhook(options: WebhookOptions): Destination {
  const send = options.fetch ?? fetch;
  return {
    name: options.name ?? 'webhook',
    async deliver(report, replay) {
      const body = new FormData();
      body.set('report', JSON.stringify(report));
      if (replay.watchUrl) body.set('watchUrl', replay.watchUrl);
      if ('bytes' in replay) {
        body.set(
          'replay',
          new Blob([new Uint8Array(replay.bytes)], { type: replay.contentType }),
          replay.filename,
        );
      }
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
