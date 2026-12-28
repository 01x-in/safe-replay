import type { Report } from '@safe-replay/core/schema';
import { PLAYER_CSS, PLAYER_HASH, PLAYER_JS } from './player.generated';

// Images and stylesheets may load from the web, because an allowed image keeps its address.
const CSP = [
  "default-src 'none'",
  `script-src 'sha256-${PLAYER_HASH}'`,
  "style-src 'unsafe-inline' https:",
  'img-src data: https:',
  'font-src data: https:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

/** Turns a gzipped replay into one HTML file that plays by itself, with no server. */
export function replayToHtml(report: Report, replay: Uint8Array): string {
  const data = JSON.stringify({ report, replay: toBase64(replay) }).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width">
<title>Issue replay</title>
<style>${PLAYER_CSS}</style>
</head>
<body>
<script type="application/json" id="replay-data">${data}</script>
<script>${PLAYER_JS}</script>
</body>
</html>
`;
}
