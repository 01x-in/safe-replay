import { createApp } from './app';
import { folderStore } from './files';
import { createHttpServer } from './http';
import { type Settings, readSettings } from './settings';

const DAY_MS = 24 * 60 * 60 * 1000;

function log(message: string, error?: unknown): void {
  console.error(message, ...(error === undefined ? [] : [error]));
}

async function start(settings: Settings): Promise<void> {
  const { files } = settings;
  const store = files ? await folderStore(files.folder, settings.maxStorageBytes, log) : undefined;
  if (store && files && files.keepDays > 0) {
    const clean = (): void => {
      store.removeOlderThan(Date.now() - files.keepDays * DAY_MS).then(
        (count) => count > 0 && console.log(`Deleted ${count} replays older than the limit`),
        (error: unknown) => log('Old replays could not be deleted', error),
      );
    };
    clean();
    setInterval(clean, 60 * 60 * 1000).unref();
  }
  const app = createApp(settings, { fetch, log, ...(store ? { store } : {}) });
  const server = createHttpServer(app, log);
  server.listen(settings.port, () => {
    console.log(`safe-replay is listening on port ${settings.port}`);
    if (!settings.viewer) console.log('No PUBLIC_URL, so tickets get no "Watch replay" link');
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close(() => process.exit(0));
      server.closeIdleConnections();
    });
  }
}

try {
  await start(readSettings(process.env));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
