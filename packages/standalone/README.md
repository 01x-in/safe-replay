# Run safe-replay on your own server

For teams whose backend is not JavaScript, such as FastAPI, Django, Rails or Go. You run one small
container next to your backend. It receives reports, keeps the replays in one SQLite file, and
gives your team a page to list, watch and delete them. It can also create issues in Linear, Slack or
GitHub with a **Watch replay** link. Nothing is sent to the makers of safe-replay.

You do not need to change your backend. If it is JavaScript, you can use `@safe-replay/server` in your
own routes instead of this container.

## 1. Write the settings

Save this as `safe-replay.env`. Keep it out of git.

```bash
ALLOWED_ORIGINS=https://app.example.com
DATA_DIR=/data
PUBLIC_URL=https://replays.example.com

# The login your team shares to watch replays. At least 16 characters
VIEWER_USER=admin
VIEWER_PASSWORD=

# Optional: also create Linear issues
LINEAR_API_KEY=
LINEAR_TEAM=ENG
LINK_ONLY=true
```

| Setting | Meaning |
|---|---|
| `ALLOWED_ORIGINS` | Addresses of your app, separated by commas. Other websites are refused |
| `REPORTS_PER_MINUTE` | Limit for all visitors together. Default 30. Leave it out with `REPORT_AUTH_URL`, which has no such limit |
| `REPORT_AUTH_URL` | Optional. See [Only logged-in users](#only-logged-in-users) |
| `DATA_DIR` | Folder for the database, `replays.db`. Use `/data` and mount a volume there |
| `RETENTION_DAYS` | Replays older than this are deleted. Default 30. `0` keeps them until you delete them |
| `MAX_STORAGE_MB` | The database never grows past this. When it is full, new replays are not saved. Old ones are never deleted to make room. Default 1024. `0` means no limit |
| `LINK_ONLY` | `true` sends Linear, Slack and GitHub only the text and the link. The replay stays on this server |
| `LINEAR_API_KEY`, `LINEAR_TEAM` | Create Linear issues. `LINEAR_TEAM` is needed only if you are in several teams |
| `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` | Send to Slack. The bot needs `files:write`, or `chat:write` with `LINK_ONLY` |
| `GITHUB_REPLAY_TOKEN`, `GITHUB_ISSUE_REPO`, `GITHUB_REPLAY_REPO` | Create GitHub issues. `GITHUB_REPLAY_REPO` is not needed with `LINK_ONLY` |
| `PUBLIC_URL` | Address of this container, as your team's browsers reach it. Must be `https://`, except on `localhost`. Open it to see the list |
| `VIEWER_USER`, `VIEWER_PASSWORD` | One login that your team shares. The password needs at least 16 characters. Without `VIEWER_USER`, any user name works |
| `VIEWER_AUTH_URL` | Instead of a password: a route in your backend that answers 2xx only for people who may watch |
| `PORT` | Default 8080 |

The container stops at startup and lists every problem if the settings are incomplete.

## 2. Start it

There is no published image yet, so build it from this repository:

```bash
docker build -t safe-replay .
```

```bash
docker run -d --restart unless-stopped --env-file safe-replay.env -p 127.0.0.1:8080:8080 -v replays:/data safe-replay
```

With Docker Compose, next to your API:

```yaml
services:
  safe-replay:
    image: safe-replay
    restart: unless-stopped
    env_file: safe-replay.env
    ports: ['127.0.0.1:8080:8080']
    volumes: ['replays:/data']
volumes:
  replays:
```

Put it behind the proxy that already gives your backend HTTPS. The examples open the port only on the
same computer, so nobody can go around the proxy. If your proxy runs in Docker too, remove `ports`
and put both on the same Docker network. If you use a path instead of its own
address, such as `https://app.example.com/safe-replay`, the proxy must remove `/safe-replay` before
passing requests on.

## 3. Point the button at it

```ts
mountReportButton({ endpoint: 'https://replays.example.com/report' });
```

## 4. Watch

Open `PUBLIC_URL` to see every saved report, newest first. Click a title to play it. Issues in
Linear, Slack and GitHub link straight to the same player.

You do not need a tracker: with `DATA_DIR` alone, reports only appear in this list.

## Only logged-in users

By default anyone who can reach the container can send a report, also with a script. That can fill
your list or tracker with fake reports, up to the limits above. To accept reports only from logged-in
users, set `REPORT_AUTH_URL` to a route you already have that refuses everyone else, such as
`http://api:8000/api/me`. The container calls it with the user's `Authorization` and `Cookie` headers,
and accepts the report if the answer is 2xx. The container must be able to reach that address: put it
in the same Compose file as your backend, or add `--network <your network>` to `docker run`.

- **Login by token:** pass it to the button.

  ```ts
  mountReportButton({
    endpoint: 'https://replays.example.com/report',
    headers: () => ({ authorization: `Bearer ${getToken()}` }),
  });
  ```

- **Login by cookie:** serve the container on the same address as your app, such as
  `/safe-replay/report`, because browsers send the cookie only there.

`VIEWER_AUTH_URL` does the same for watching, instead of the shared login. It works only with cookies.

## Without storage

Leave out `DATA_DIR` and `PUBLIC_URL` to keep nothing on this server. Reports then go only to your
tracker, with the replay as a file to download. There is no list and no **Watch replay** link.

## Limits

- Everything is in one SQLite file, `replays.db`. Keep it on a disk of the same computer. SQLite can
  damage its file on many network drives. S3 and similar storage are not supported yet.
- Without `LINK_ONLY=true`, the tracker gets its own copy of `replay.html`. Deleting a replay here does
  not remove that copy, and neither does `RETENTION_DAYS`.
- With `LINK_ONLY=true`, the title and details that the user typed still go to the tracker. If the
  replay cannot be saved here, nothing is sent and the user is asked to try again.
- Replays are masked but not encrypted on disk. Use an encrypted volume if your rules need it.
- A deleted replay is overwritten in the database, and the file gets smaller. Your backups, and disks
  or volumes that keep older versions of files, can still hold it.
- Deleting needs some free disk space for a moment, about the size of the replay.
- The player loads nothing from the web, so a fake replay cannot act for the person watching. Images,
  fonts and stylesheets that your app loads from another address are therefore missing there.
- To back up or restore, stop the container and copy `replays.db`. A copy made while it runs can be
  damaged. A restored file must belong to user 1000, which the container runs as.
- Run one container per database.
- The login is shared by the whole team, and wrong guesses are not limited. Use a long random password,
  and change it when someone leaves. There are no separate users yet.
- Anyone who can open the list can also delete replays.
- The container needs outgoing access to Linear, Slack or GitHub.
