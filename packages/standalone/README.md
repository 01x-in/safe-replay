# Run safe-replay on your own server

For teams whose backend is not JavaScript, such as FastAPI, Django, Rails or Go. You run one small
container next to your backend. It receives reports, keeps the replays in a folder you choose, and
gives your team a page to list, watch and delete them. It can also create issues in Linear, Slack or
GitHub with a **Watch replay** link. Nothing is sent to the makers of safe-replay.

If your backend is JavaScript, you do not need this. Use `@safe-replay/server` in your own routes.

## 1. Choose who may report

You do not need to change your backend.

**Only logged-in users (recommended).** Set `REPORT_AUTH_URL` to a route you already have that works
only for logged-in users, such as `/api/me`. The container sends it a GET request with the user's
`Authorization` and `Cookie` headers. Any 2xx answer allows the report. Everything else refuses it, and
the content of the answer is ignored. Check that the route answers logged-out users with an error such
as 401, not with 200 and an empty user.

**Everyone.** Set `ALLOW_ANONYMOUS_REPORTS=true` instead. People can then also report problems on
pages before login. Nobody can watch replays without your team's login, but a script could send fake
reports, so the number of reports per minute is limited.

## 2. Write the settings

Save this as `safe-replay.env`. Keep it out of git.

```bash
ALLOWED_ORIGINS=https://app.example.com
REPORT_AUTH_URL=http://api:8000/api/me

# Keep replays here, and let your team watch them
DATA_DIR=/data
LINK_ONLY=true
PUBLIC_URL=https://replays.example.com
VIEWER_USER=admin
VIEWER_PASSWORD=

# Optional: also create Linear issues
LINEAR_API_KEY=
LINEAR_TEAM=ENG
```

| Setting | Meaning |
|---|---|
| `ALLOWED_ORIGINS` | Addresses of your app, separated by commas. Other websites are refused |
| `REPORT_AUTH_URL` | The route from step 1, as the container reaches it |
| `ALLOW_ANONYMOUS_REPORTS` | `true` accepts reports without a login check. Use it instead of `REPORT_AUTH_URL` |
| `REPORTS_PER_MINUTE` | Limit for reports without a login check, for all visitors together. Default 30 |
| `DATA_DIR` | Folder for replays. Use `/data` and mount a volume there |
| `RETENTION_DAYS` | Replays older than this are deleted. Default 30. `0` keeps them until you delete them |
| `MAX_STORAGE_MB` | When the replays take up this much, new ones are not saved. Old ones are never deleted to make room. Default 1024. `0` means no limit |
| `LINK_ONLY` | `true` sends Linear, Slack and GitHub only the text and the link. The replay stays on this server |
| `LINEAR_API_KEY`, `LINEAR_TEAM` | Create Linear issues. `LINEAR_TEAM` is needed only if you are in several teams |
| `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` | Send to Slack. The bot needs `files:write`, or `chat:write` with `LINK_ONLY` |
| `GITHUB_REPLAY_TOKEN`, `GITHUB_ISSUE_REPO`, `GITHUB_REPLAY_REPO` | Create GitHub issues. `GITHUB_REPLAY_REPO` is not needed with `LINK_ONLY` |
| `PUBLIC_URL` | Address of this container, as your team's browsers reach it. Open it to see the list |
| `VIEWER_USER`, `VIEWER_PASSWORD` | One login that your team shares. The password needs at least 16 characters. Without `VIEWER_USER`, any user name works |
| `VIEWER_AUTH_URL` | Instead of a password: a route in your backend that answers 2xx only for people who may watch |
| `LINK_SECRET` | Without `DATA_DIR` only: signs the links instead of the Linear key, so they survive a key change. At least 32 characters |
| `PORT` | Default 8080 |

The container stops at startup and lists every problem if the settings are incomplete.

## 3. Start it

There is no published image yet, so build it from this repository:

```bash
docker build -t safe-replay .
```

```bash
docker run -d --restart unless-stopped --env-file safe-replay.env -p 8080:8080 -v replays:/data safe-replay
```

With Docker Compose, next to your API:

```yaml
services:
  safe-replay:
    image: safe-replay
    restart: unless-stopped
    env_file: safe-replay.env
    ports: ['8080:8080']
    volumes: ['replays:/data']
volumes:
  replays:
```

Put it behind the proxy that already gives your backend HTTPS. If you use a path instead of its own
address, such as `https://app.example.com/safe-replay`, the proxy must remove `/safe-replay` before
passing requests on.

## 4. Point the button at it

```ts
mountReportButton({
  endpoint: 'https://replays.example.com/report',
  headers: () => ({ authorization: `Bearer ${getToken()}` }),
});
```

- **Login by token:** works on any address, as above.
- **Login by cookie:** browsers send the cookie only if the container is on the same address as your
  app, so use a path such as `/safe-replay/report` and leave out `headers`.
- `VIEWER_AUTH_URL` needs a cookie too, because a link cannot carry a token. If your app uses
  tokens, choose `VIEWER_PASSWORD`.

## 5. Watch

Open `PUBLIC_URL` to see every saved report, newest first. Click a title to play it. Issues in
Linear, Slack and GitHub link straight to the same player.

You do not need a tracker: with `DATA_DIR` alone, reports only appear in this list.

## Without storage

Leave out `DATA_DIR` to keep nothing on this server. With `LINEAR_API_KEY` and `PUBLIC_URL`, the
**Watch replay** link then fetches each file from Linear when someone opens it. There is no list, and
Slack and GitHub get no link.

## Limits

- Replays are kept in a folder. A mounted network drive works too. S3 and similar storage are not
  supported yet.
- Without `LINK_ONLY=true`, the tracker gets its own copy of `replay.html`. Deleting a replay here does
  not remove that copy, and neither does `RETENTION_DAYS`.
- With `LINK_ONLY=true`, the title and details that the user typed still go to the tracker. If the
  replay cannot be saved here, nothing is sent and the user is asked to try again.
- Replays are masked but not encrypted on disk. Use an encrypted volume if your rules need it.

- The login is shared by the whole team, and wrong guesses are not limited. Use a long random password,
  and change it when someone leaves. There are no separate users yet.
- With `ALLOW_ANONYMOUS_REPORTS`, someone who sends many fake reports can use up the limit, so real
  reports are refused until the next minute.
- Anyone who can open the list can also delete replays.
- The container needs outgoing access to Linear, Slack or GitHub.
