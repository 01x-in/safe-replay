import * as z from 'zod/mini';
import { readLink } from './link';
import { problem } from './problem';

const STORAGE_ORIGIN = 'https://uploads.linear.app';

// The replay runs on your app's address, so it may not call your API, open windows, leave the page
// or be framed. The file's own policy also limits scripts to the player. A sandbox without
// `allow-same-origin` would be stricter, but rrweb cannot play in one.
const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline' https:",
    'img-src data: https:',
    'font-src data: https:',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    'sandbox allow-scripts allow-same-origin',
  ].join('; '),
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

export const LinkSecretSchema = z.optional(
  z.string().check(z.minLength(32, 'linkSecret must have at least 32 characters')),
);
const ConfigSchema = z.object({
  apiKey: z.string().check(z.minLength(1, 'apiKey is empty')),
  linkSecret: LinkSecretSchema,
});

export interface LinearViewerOptions {
  /** The same key that `linear` uses. */
  apiKey: string;
  /**
   * Required: decides who may watch. Do not reuse the check for sending reports if your customers
   * can send them. Return a `Response` to answer yourself, for example to redirect to your login.
   */
  authorizeViewer(request: Request): boolean | Response | Promise<boolean | Response>;
  /** Needed only if `linear` has one. Must be the same. */
  linkSecret?: string;
  /** Receives the real error when a file cannot be fetched. */
  onError?(error: unknown): void;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/** Web-standard GET handler for `viewerUrl`: plays replays that are stored in Linear. */
export function linearViewer(
  options: LinearViewerOptions,
): (request: Request) => Promise<Response> {
  const config = ConfigSchema.safeParse(options);
  if (!config.success) {
    throw new Error(
      `linearViewer: ${config.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  const { apiKey, linkSecret = apiKey } = config.data;
  const send = options.fetch ?? fetch;

  return async (request) => {
    if (request.method !== 'GET') {
      return problem(405, 'Method not allowed', 'Open the replay with GET.');
    }
    const allowed = await options.authorizeViewer(request);
    if (allowed instanceof Response) return allowed;
    if (allowed !== true) return problem(403, 'Forbidden', 'You are not allowed to watch replays.');

    const fileUrl = await readLink(request.url, linkSecret);
    // Checked even though the link is signed, because the API key is sent to this address.
    if (!fileUrl || !URL.canParse(fileUrl) || new URL(fileUrl).origin !== STORAGE_ORIGIN) {
      return problem(404, 'Replay not found', 'This link is incomplete or no longer valid.');
    }
    try {
      const file = await send(fileUrl, { headers: { authorization: apiKey } });
      if (file.status === 404) {
        return problem(404, 'Replay not found', 'The file is no longer in Linear.');
      }
      if (!file.ok) throw new Error(`Linear storage answered with HTTP ${file.status}`);
      return new Response(file.body, { headers: HEADERS });
    } catch (error) {
      options.onError?.(error);
      return problem(502, 'Replay not available', 'The file could not be fetched from Linear.');
    }
  };
}
