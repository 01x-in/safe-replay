import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  type Attachment,
  type Destination,
  createReportHandler,
  github,
  linear,
  linearViewer,
  slack,
} from '@safe-replay/server';
import { replayToHtml } from '@safe-replay/viewer';
import { build } from 'esbuild';

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export interface Demo {
  url: string;
  server: Server;
}

async function toRequest(incoming: IncomingMessage, origin: string): Promise<Request> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of incoming) chunks.push(chunk);
  return new Request(origin + (incoming.url ?? '/'), {
    method: incoming.method ?? 'GET',
    headers: { 'content-type': incoming.headers['content-type'] ?? '' },
    ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
  });
}

export async function startDemo(
  destination: Destination,
  port = 0,
  view?: (request: Request) => Promise<Response>,
): Promise<Demo> {
  const bundle = await build({
    entryPoints: [here('./client.ts')],
    bundle: true,
    format: 'esm',
    write: false,
  });
  const client = bundle.outputFiles[0]?.text ?? '';
  const handle = createReportHandler({
    destinations: [destination],
    authorize: () => true, // Demo only: the origin check below keeps other websites out.
    renderReplay: replayToHtml,
    onError: (name, error) => console.error(name, error),
  });

  let origin = '';
  const origins = new Set<string>();
  const server = createServer(async (incoming, outgoing) => {
    if (incoming.url === '/api/report') {
      // Any website can reach a local server, and this one may hold real Linear or Slack keys.
      if (!origins.has(incoming.headers.origin ?? '')) {
        const problem = {
          type: 'about:blank',
          title: 'Forbidden',
          status: 403,
          detail: 'Send reports from the demo page.',
        };
        outgoing.writeHead(403, { 'content-type': 'application/problem+json' });
        outgoing.end(JSON.stringify(problem));
        return;
      }
      const response = await handle(await toRequest(incoming, origin));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(await response.text());
    } else if (view && incoming.url?.startsWith('/view?')) {
      const response = await view(await toRequest(incoming, origin));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(await response.text());
    } else if (incoming.url === '/client.js') {
      outgoing.writeHead(200, { 'content-type': 'text/javascript' }).end(client);
    } else {
      outgoing.writeHead(200, { 'content-type': 'text/html' });
      outgoing.end(await readFile(here('./index.html')));
    }
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  origins.add(origin).add(origin.replace('127.0.0.1', 'localhost'));
  return { url: origin, server };
}

/** Reads settings that only make sense together: all of them, or none. */
function readSettings<K extends string>(...names: K[]): Record<K, string> | null {
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length === names.length) return null;
  if (missing.length > 0) throw new Error(`Also set ${missing.join(' and ')}.`);
  return Object.fromEntries(names.map((name) => [name, process.env[name]])) as Record<K, string>;
}

/** The services whose settings are present in the environment. */
export function configuredDestinations(viewerUrl?: string): Destination[] {
  const found: Destination[] = [];
  const { LINEAR_API_KEY: apiKey, LINEAR_TEAM: team } = process.env;
  if (apiKey) {
    found.push(
      linear({ apiKey, ...(team ? { team } : {}), ...(viewerUrl ? { viewerUrl } : {}) }),
    );
  }
  const forSlack = readSettings('SLACK_BOT_TOKEN', 'SLACK_CHANNEL_ID');
  if (forSlack) {
    found.push(slack({ token: forSlack.SLACK_BOT_TOKEN, channelId: forSlack.SLACK_CHANNEL_ID }));
  }
  const forGitHub = readSettings('GITHUB_REPLAY_TOKEN', 'GITHUB_ISSUE_REPO', 'GITHUB_REPLAY_REPO');
  if (forGitHub) {
    found.push(
      github({
        token: forGitHub.GITHUB_REPLAY_TOKEN,
        repo: forGitHub.GITHUB_ISSUE_REPO,
        replayRepo: forGitHub.GITHUB_REPLAY_REPO,
      }),
    );
  }
  return found;
}

function logDelivery(destination: Destination): Destination {
  return {
    name: destination.name,
    async deliver(report, replay) {
      const result = await destination.deliver(report, replay);
      console.log(`Report sent to ${destination.name}${result.url ? `: ${result.url}` : ''}`);
      return result;
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const saveToDisk: Destination = {
    name: 'disk',
    async deliver(_report, replay: Attachment) {
      const file = here(`./reports/${Date.now()}-${replay.filename}`);
      await mkdir(here('./reports'), { recursive: true });
      await writeFile(file, replay.bytes);
      console.log(`Report saved. Open it in a browser: ${file}`);
      return {};
    },
  };
  const port = 4173;
  const [configured, another] = configuredDestinations(`http://127.0.0.1:${port}/view`);
  if (another) throw new Error('The demo sends to one place. Set up only one service.');
  const destination = configured ? logDelivery(configured) : saveToDisk;
  const apiKey = process.env['LINEAR_API_KEY'];
  const view = apiKey
    ? linearViewer({
        apiKey,
        authorizeViewer: () => true, // Demo only: this server answers only on this computer.
        onError: (error) => console.error('viewer', error),
      })
    : undefined;
  const { url } = await startDemo(destination, port, view);
  console.log(`Demo running at ${url} (reports go to: ${destination.name})`);
}
