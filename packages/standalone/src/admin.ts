import type { Saved } from './files';

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'cache-control': 'private, no-store',
  // With `no-referrer`, browsers hide where a form was sent from and deleting would be refused.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

const STYLES = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.4; }
  body { max-width: 960px; margin: 0 auto; padding: 32px 20px; }
  h1 { font-size: 22px; margin: 0; } .note { margin: 4px 0 24px; opacity: 0.7; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; gap: 16px; align-items: center; padding: 14px 0; border-top: 1px solid #8885; }
  .text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .title { font-weight: 600; } .about { font-size: 14px; opacity: 0.7; }
  button { font: inherit; font-size: 14px; padding: 6px 12px; cursor: pointer; }`;

const escape = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? '',
  );

function row({ id, title, description, route, savedAt }: Saved, publicUrl: string): string {
  const link = escape(`${publicUrl}/replays/${id}`);
  const when = `${new Date(savedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return `<li><div class="text">
<a class="title" href="${link}">${escape(title)}</a>
${description ? `<div>${escape(description)}</div>` : ''}
<div class="about">${when} · ${escape(route)}</div></div>
<form method="post" action="${link}/delete"><button aria-label="Delete ${escape(title)}">Delete</button></form></li>`;
}

/** The list of saved replays. Works without scripts. */
export function adminPage(saved: Saved[], publicUrl: string, keepDays: number): Response {
  const kept = keepDays > 0 ? `Deleted after ${keepDays} days.` : 'Kept until you delete them.';
  const list = saved.map((entry) => row(entry, publicUrl)).join('\n');
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Replays</title>
<style>${STYLES}</style>
</head>
<body>
<h1>Replays</h1>
<p class="note">${saved.length} saved on this server. ${kept}</p>
${list ? `<ul>${list}</ul>` : '<p>No reports yet. New ones appear here.</p>'}
</body>
</html>
`,
    { headers: HEADERS },
  );
}
