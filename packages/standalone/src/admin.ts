import type { Listing, Saved } from './files';

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'cache-control': 'private, no-store',
  // With `no-referrer`, browsers hide where a form was sent from and deleting would be refused.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
};

// The same colours as the player and the report form.
const STYLES = `
  :root {
    color-scheme: light dark;
    --line: light-dark(#d5dbe1, #38424d); --muted: light-dark(#56616d, #a3afbb);
    --card: light-dark(#fff, #14191f); --accent: light-dark(#1f4e79, #8fc1ee);
    --danger: light-dark(#a3201a, #ff9d96);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 40px 20px; font: 15px/1.45 system-ui, sans-serif;
    background: light-dark(#f3f5f7, #0d1115); color: light-dark(#1a222b, #e8edf2);
  }
  main { max-width: 820px; margin: 0 auto; }
  h1 { margin: 0; font-size: 22px; }
  .note { margin: 4px 0 20px; color: var(--muted); }
  ul, .empty { margin: 0; padding: 0; background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
  .problem { margin: 0 0 20px; padding: 12px 20px; border: 1px solid var(--danger); border-radius: 10px; color: var(--danger); }
  .empty { padding: 40px 20px; text-align: center; color: var(--muted); }
  li { display: flex; gap: 16px; align-items: flex-start; padding: 16px 20px; }
  li + li { border-top: 1px solid var(--line); }
  .text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .title { font-weight: 600; font-size: 16px; color: var(--accent); text-decoration: none; }
  .title:hover { text-decoration: underline; }
  .details { margin: 2px 0 0; white-space: pre-wrap; }
  .about { margin: 6px 0 0; font-size: 13px; color: var(--muted); }
  button {
    font: inherit; font-size: 14px; padding: 6px 12px; border: 1px solid var(--line);
    border-radius: 6px; background: transparent; color: inherit; cursor: pointer;
  }
  .ask { border-color: transparent; color: var(--muted); }
  .ask:hover { border-color: var(--line); color: var(--danger); }
  .sure { border-color: #a3201a; background: #a3201a; color: #fff; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  [popover] {
    width: min(400px, calc(100vw - 32px)); padding: 22px 24px; border: 1px solid var(--line);
    border-radius: 10px; background: var(--card); color: inherit; overflow-wrap: anywhere;
    box-shadow: 0 12px 40px rgb(0 0 0 / .3);
  }
  [popover]::backdrop { background: rgb(0 0 0 / .4); }
  h2 { margin: 0 0 6px; font-size: 18px; }
  form { display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; }`;

const DATE = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'UTC',
});

const escape = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? '',
  );

function row({ id, title, description, route, savedAt }: Saved, publicUrl: string): string {
  const link = escape(`${publicUrl}/replays/${id}`);
  const name = escape(title);
  // The browser opens and closes the question by itself, so the page needs no scripts.
  return `<li>
<div class="text">
<a class="title" href="${link}">${name}</a>
${description ? `<p class="details">${escape(description)}</p>` : ''}
<p class="about">${DATE.format(savedAt)} UTC · ${escape(route)}</p>
</div>
<button class="ask" type="button" popovertarget="delete-${id}" aria-label="Delete ${name}">Delete</button>
<div popover id="delete-${id}" role="dialog" aria-labelledby="ask-${id}">
<h2 id="ask-${id}">Delete this replay?</h2>
<div>“${name}” will be deleted from this server. This cannot be undone.</div>
<form method="post" action="${link}/delete">
<button type="button" popovertarget="delete-${id}" popovertargetaction="hide">Cancel</button>
<button class="sure">Delete replay</button>
</form>
</div>
</li>`;
}

/** The list of saved replays. Works without scripts. */
export function adminPage(
  { replays, unreadable }: Listing,
  publicUrl: string,
  keepDays: number,
): Response {
  const amount = (count: number): string => (count === 1 ? '1 replay' : `${count} replays`);
  const kept =
    keepDays > 0 ? `Each is deleted after ${keepDays} days.` : 'Kept until you delete them.';
  const problem = unreadable
    ? `<p class="problem" role="alert">${amount(unreadable)} could not be read and cannot be shown here. The server log says why.</p>`
    : '';
  const empty = unreadable ? '' : '<p class="empty">No reports yet. New ones appear here.</p>';
  const list = replays.map((entry) => row(entry, publicUrl)).join('\n');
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
<main>
<h1>Replays</h1>
<p class="note">${amount(replays.length)} on this server. ${kept}</p>
${problem}
${list ? `<ul>${list}</ul>` : empty}
</main>
</body>
</html>
`,
    { headers: HEADERS },
  );
}

const BACK =
  '<a href="./" style="padding:10px 20px 0;font-size:13px;color:light-dark(#1f4e79,#8fc1ee)">← All replays</a>';

/** Adds a link to the list when showing a replay. The saved file stays as it was. */
export function withBackLink(file: Uint8Array): string {
  return new TextDecoder().decode(file).replace('<body>', () => `<body>${BACK}`);
}
