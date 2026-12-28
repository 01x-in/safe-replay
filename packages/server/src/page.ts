// The replay runs on your app's address, so it may not call your API, open windows, leave the page
// or be framed. The file's own policy also limits scripts to the player. A sandbox without
// `allow-same-origin` would be stricter, but rrweb cannot play in one.
// Nothing loads from the web either: a forged replay could name addresses that act for the reader.
const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    'font-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    'sandbox allow-scripts allow-same-origin',
  ].join('; '),
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

/** Answers with a page made by `replayToHtml`, locked down so it can only play. */
export function replayPage(html: BodyInit | null): Response {
  return new Response(html, { headers: HEADERS });
}
