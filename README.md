# safe-replay (working name)

Bug reports with the last 30 seconds of the page attached, and the content masked **in the browser**
before anything is sent. You install it and connect it to your own tools. There is no hosted service.

**We run no servers and never receive your replays.** They go from your user's browser to your own
backend, then to your own Linear, Slack or GitHub.

| Package | Purpose |
|---|---|
| `@safe-replay/widget` | "Report issue" button and form for your frontend. Start here |
| `@safe-replay/server` | Handler for your backend; holds your tokens and forwards reports |
| `@safe-replay/viewer` | Turns a replay into one HTML file that plays by itself |
| [`standalone`](packages/standalone/README.md) | The backend as a container, with a page to list and watch replays |
| `@safe-replay/core` | Recording and masking, if you want to build your own form |

Try it with `pnpm install && pnpm demo` (Node 22.18 or later), then open http://127.0.0.1:4173.

Not published to npm yet.

## Frontend

```ts
import { mountReportButton } from '@safe-replay/widget';

mountReportButton({
  endpoint: '/api/report',
  recorder: {
    rules: [{ route: '/patients/*', allow: ['.field-label', 'nav'], block: ['.id-card'] }],
  },
});
```

Call it once in the browser, as early as possible, because recording starts then. To open the form
from your own button, pass `hideButton: true` and call `open()` on the result. Set
`--safe-replay-accent` on `:root` to change the colour.

The 30 seconds are saved when the form opens. Neither the button nor the form is recorded. To rebuild
the page as it was, the file also holds an older snapshot and the masked page changes since then. Older clicks
and pointer movement are left out, and so are values and texts that were replaced before then.

## Backend

```ts
import { createReportHandler, webhook } from '@safe-replay/server';
import { replayToHtml } from '@safe-replay/viewer';

export const POST = createReportHandler({
  authorize: (request) => isSignedIn(request), // your own check
  renderReplay: replayToHtml, // attach replay.html; leave out to send raw events
  destinations: [webhook({ url: process.env.REPORT_WEBHOOK_URL })],
});
```

Backend not in JavaScript? Run the same handler as a [small container](packages/standalone/README.md)
next to your FastAPI, Django, Rails or other backend. It can keep the replays in your own folder and
has a page to list, watch and delete them.

`replay.html` works offline, straight from the ticket. Many tools do not preview HTML, so people
download it and open it in a browser. It adds about 300 KB to each report.

To keep a copy in your own storage, pass `saveReplay`. It receives the report and the file, and
returns the address where your team can watch it. Issues and messages then get a **Watch replay**
link. Protect that address with your own login, and answer with `replayPage(html)`, which adds the
security headers. Add `linkOnly: true` to send trackers only the text and that link, so the replay
itself never leaves your infrastructure. Slack then needs the `chat:write` scope instead of
`files:write`, and GitHub needs no `replayRepo`.

### Linear

```ts
import { linear } from '@safe-replay/server';

linear({ apiKey: process.env.LINEAR_API_KEY })
```

Add it to `destinations`. Each report becomes an issue with the replay file linked in its
description. `labelIds` is optional. Keep the API key on the server. For an OAuth token, pass
`Bearer <token>` as `apiKey`.

If you belong to one Linear team, issues go there. If you belong to several, choose one by the key in
its issue numbers: `team: 'ENG'`. Without that, nothing is sent and the error lists the keys.

The file goes to Linear's private storage. Opening it needs a Linear login, but any workspace
member who has the file's link can open it, even without access to the team.

#### Watch without downloading (optional)

Linear does not preview HTML files. To add a **Watch replay** link to each issue, serve the replay
from your own app. Add a GET route, for example at `/safe-replay/view`:

```ts
import { linearViewer } from '@safe-replay/server';

export const GET = linearViewer({
  apiKey: process.env.LINEAR_API_KEY,
  authorizeViewer: (request) => isTeamMember(request), // your own check
});
```

Then give its public address to `linear`:

```ts
linear({
  apiKey: process.env.LINEAR_API_KEY,
  viewerUrl: 'https://app.example.com/safe-replay/view',
})
```

- The route fetches the file from Linear each time. Nothing else is stored or hosted.
- `authorizeViewer` decides who may watch. If your customers can send reports, do not reuse that
  check here. It can also return a `Response`, such as a redirect to your login page.
- Links are signed with `apiKey`, so changing the key breaks old links. OAuth tokens change often:
  with those, set the same `linkSecret` (32 characters or more) on both. The file link in the issue
  keeps working either way.
- The replay runs on your app's address under a strict policy that blocks calls to your API. For
  full separation, serve the route from its own subdomain.

To try it with the demo, set `LINEAR_API_KEY`, and `LINEAR_TEAM` if needed, then run `pnpm demo`. This
creates real issues. Their Watch replay link works only on your computer while the demo runs.

### Slack

```ts
import { slack } from '@safe-replay/server';

slack({ token: process.env.SLACK_BOT_TOKEN, channelId: process.env.SLACK_CHANNEL_ID })
```

Add it to `destinations`. Each report becomes a message with the replay file attached.

1. Create a Slack app, give its bot the `files:write` scope, and install it to your workspace.
2. Copy the bot token. Keep it on the server.
3. Invite the app to the channel. Otherwise Slack answers `not_in_channel` or `channel_not_found`.
4. Copy the channel's ID, such as `C0123AB4CDE`, from the channel details. The name does not work.

An incoming webhook URL is not enough, because those cannot carry files. Everyone in the channel can
open the replay, including guests and people from other companies in a shared channel.

To try it with the demo, set `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID`, then run `pnpm demo`. This
posts real messages.

### GitHub Issues

```ts
import { github } from '@safe-replay/server';

github({
  token: process.env.GITHUB_REPLAY_TOKEN,
  repo: 'your-org/your-app', // receives the issues
  replayRepo: 'your-org/bug-replays', // stores the replay files
})
```

Add it to `destinations`. GitHub has no official API for attaching a file to an issue, so each replay
is committed to `replayRepo` and linked from the issue. `labels` is optional.

1. Create a **private** repo that holds only replays. Do not use your app's repo: every report adds a
   commit, which could start your builds. Uploads are refused if the repo is public or internal.
2. Create a fine-grained token with **Issues: write** on `repo` and **Contents: write** on
   `replayRepo`. One such token covers one owner, so keep both repos under the same owner.
3. Keep the token on the server.

- The issue can be in a public repo. Its title and text are then public; only the replay is private.
- Only people with access to `replayRepo` can open a replay.
- Deleting a replay file does not remove it from git history. To purge old replays, delete the repo
  and start a new one.

To try it with the demo, set `GITHUB_REPLAY_TOKEN`, `GITHUB_ISSUE_REPO` and `GITHUB_REPLAY_REPO`, then
run `pnpm demo`. This creates real commits and issues.

### Anything else

`webhook` sends multipart form data: a `report` JSON field and a `replay` file. For any other
service, implement `Destination`: a `name` and a `deliver(report, replay)` function.

## Masking

Everything is masked unless you allow it. A mask always wins over an allow.

| Markup | Route rule | Effect |
|---|---|---|
| `data-phi-allow` | `allow` | Record this text |
| `data-phi-mask` | `mask` | Mask, even inside an allowed element |
| `data-phi-block` | `block` | Replace with an empty box |

- Images are blocked, even when a route rule allows them. To record one, put `data-phi-allow` on the
  image itself.
- Allowed text is still checked for SSNs, phone numbers, emails, dates and long numbers.
- Text typed into an allowed field stays masked until the user leaves the field.
- Passwords, one-time codes and card fields are never recorded, even if you allow them. They are
  recognised by `type`, `autocomplete`, or a telling `name`, `id`, placeholder or label. Mask any
  other secret field yourself.
- Real URLs are never recorded, only the matching route pattern.
- `block` selectors apply on every page, because rrweb reads them once at startup.
- Prefer markup over route rules. In a single-page app, the URL and the content can change at
  slightly different moments, so an `allow` rule may briefly apply to the next page.

## What it cannot do

- **Find names in allowed text.** Allow only fixed interface text, never elements that show data.
- **Clean `class` and `id` values** beyond recognisable numbers and emails. Avoid `id="jane-doe"`.
- **Clean unquoted CSS variables**, such as `--name: Jane`.
- **Hide shape.** Masked text keeps its length, and mouse movement is recorded.
- **Make you HIPAA compliant.** Review it against your own requirements first.

## Demo video

`pnpm --filter @safe-replay/demo film` drives a real browser through the whole story and saves
`demo/film/demo.mp4`. `film fields` instead shows a page whose
rules let some fields be recorded. It needs ffmpeg, and records only that browser page, not your screen. If Linear,
Slack or GitHub settings are present, it also sends one real report there.

## Development

```bash
pnpm install
pnpm --filter @safe-replay/demo exec playwright install chromium
pnpm typecheck && pnpm test && pnpm build
```

Set `SAFE_REPLAY_CHROMIUM` to use a Chromium you already have. When you find a new way for content to
leak, plant a `ZQ…` value for it in `packages/core/test/fixture.html` first, then fix it.

## Licence

[MIT with the Commons Clause](LICENSE). Your team may use and change this for free, including at
work. You may not sell it, or sell a product or service whose value comes mainly from it. Because of
that limit, this is "source available", not open source.
