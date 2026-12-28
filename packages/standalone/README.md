# Run safe-replay on your own server

For teams whose backend is not JavaScript, such as FastAPI, Django, Rails or Go. You run one small
container next to your backend. It receives reports, sends them to your Linear, Slack or GitHub, and
can show replays from a **Watch replay** link in Linear. It stores nothing, and nothing is sent to
the makers of safe-replay.

If your backend is JavaScript, you do not need this. Use `@safe-replay/server` in your own routes.

## 1. Let your backend decide who may report

The container does not know your users, so it asks your backend. It passes on the user's
`Authorization` and `Cookie` headers. Any 2xx answer allows the report. Everything else refuses it.

With FastAPI, reuse your normal login check:

```python
@app.get("/safe-replay/can-report", status_code=204)
def can_report(user: User = Depends(current_user)) -> None: ...
```

## 2. Write the settings

Save this as `safe-replay.env`. Keep it out of git.

```bash
ALLOWED_ORIGINS=https://app.example.com
REPORT_AUTH_URL=http://api:8000/safe-replay/can-report
LINEAR_API_KEY=
LINEAR_TEAM=ENG

# Optional: the "Watch replay" link
PUBLIC_URL=https://replays.example.com
VIEWER_PASSWORD=
```

| Setting | Meaning |
|---|---|
| `ALLOWED_ORIGINS` | Addresses of your app, separated by commas. Other websites are refused |
| `REPORT_AUTH_URL` | The route from step 1, as the container reaches it |
| `LINEAR_API_KEY`, `LINEAR_TEAM` | Where issues go. `LINEAR_TEAM` is needed only if you are in several teams |
| `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` | Send to Slack too, or instead |
| `GITHUB_REPLAY_TOKEN`, `GITHUB_ISSUE_REPO`, `GITHUB_REPLAY_REPO` | Send to GitHub Issues too, or instead |
| `PUBLIC_URL` | Address of this container, as your team's browsers reach it. Turns on Watch replay, for Linear only |
| `VIEWER_PASSWORD` | One password for your team, at least 16 characters. The browser asks for it |
| `VIEWER_AUTH_URL` | Instead of a password: a route like step 1 that allows only people who may watch |
| `LINK_SECRET` | Signs the links instead of the Linear key, so they survive a key change. At least 32 characters |
| `PORT` | Default 8080 |

The container stops at startup and lists every problem if the settings are incomplete.

## 3. Start it

There is no published image yet, so build it from this repository:

```bash
docker build -t safe-replay .
```

```bash
docker run -d --restart unless-stopped --env-file safe-replay.env -p 8080:8080 safe-replay
```

With Docker Compose, next to your API:

```yaml
services:
  safe-replay:
    image: safe-replay
    restart: unless-stopped
    env_file: safe-replay.env
    ports: ['8080:8080']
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

## Limits

- `VIEWER_PASSWORD` is shared by everyone, and wrong guesses are not limited. Use a long random one.
- A watcher also needs the signed link from the issue. The password alone opens nothing.
- The container needs outgoing access to Linear, Slack or GitHub.
