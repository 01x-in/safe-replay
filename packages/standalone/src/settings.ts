import * as z from 'zod/mini';

const LOCAL = /^(localhost|127\.0\.0\.1)$/;

/** Empty settings count as missing, because env files often list every name. */
const text = z.pipe(
  z.optional(z.string()),
  z.transform((value) => value?.trim() || undefined),
);

function isAddress(value: string | undefined): boolean {
  return !value || (URL.canParse(value) && /^https?:$/.test(new URL(value).protocol));
}
const address = text.check(z.refine(isAddress, 'must be a full http:// or https:// address'));

const flag = text.check(
  z.refine((value) => !value || /^(true|false)$/.test(value), 'must be true or false'),
);

const EnvSchema = z.object({
  PORT: text.check(z.refine((value) => !value || /^\d{1,5}$/.test(value), 'must be a number')),
  ALLOWED_ORIGINS: text,
  REPORT_AUTH_URL: address,
  REPORTS_PER_MINUTE: text.check(
    z.refine((value) => !value || /^[1-9]\d{0,4}$/.test(value), 'must be a number from 1'),
  ),
  PUBLIC_URL: address,
  VIEWER_AUTH_URL: address,
  VIEWER_USER: text.check(z.refine((value) => !value?.includes(':'), 'cannot contain a colon')),
  VIEWER_PASSWORD: text.check(
    z.refine((value) => !value || value.length >= 16, 'must have at least 16 characters'),
  ),
  DATA_DIR: text,
  RETENTION_DAYS: text.check(
    z.refine((value) => !value || /^\d{1,5}$/.test(value), 'must be a number of days'),
  ),
  MAX_STORAGE_MB: text.check(
    z.refine((value) => !value || /^\d{1,8}$/.test(value), 'must be a number of megabytes'),
  ),
  LINK_ONLY: flag,
  LINEAR_API_KEY: text,
  LINEAR_TEAM: text,
  SLACK_BOT_TOKEN: text,
  SLACK_CHANNEL_ID: text,
  GITHUB_REPLAY_TOKEN: text,
  GITHUB_ISSUE_REPO: text,
  GITHUB_REPLAY_REPO: text,
});

/** `user` is missing when any user name may be typed. */
export type ViewerAccess = { authUrl: string } | { password: string; user?: string };

export interface Settings {
  port: number;
  /** Websites whose pages may send reports. */
  origins: string[];
  /** Who may report: everyone, up to a limit, or whoever the team's own backend allows. */
  reports: { authUrl: string } | { perMinute: number };
  linear?: { apiKey: string; team?: string };
  slack?: { token: string; channelId: string };
  github?: { token: string; repo: string; replayRepo?: string };
  /** Trackers get a link to this server, never the replay itself. */
  linkOnly: boolean;
  /** Present when replays are kept here. `keepDays: 0` keeps them until someone deletes them. */
  files?: { folder: string; keepDays: number };
  /** New replays are refused when the database would grow past this. */
  maxStorageBytes: number;
  /** Present when the team can watch replays on this server. */
  viewer?: { publicUrl: string; access: ViewerAccess };
}

/** The password travels to this address, so plain HTTP is only accepted on this computer. */
function isSecure(value: string): boolean {
  const { protocol, hostname } = new URL(value);
  return protocol === 'https:' || LOCAL.test(hostname);
}

/** Special characters are encoded, because links and redirects do not accept them as typed. */
function readPublicUrl(value: string): string {
  const { origin, pathname } = new URL(value);
  return (origin + pathname).replace(/\/+$/, '');
}

function readOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const { origin, protocol, hostname, pathname, search } = new URL(value);
  const secure = protocol === 'https:' || (protocol === 'http:' && LOCAL.test(hostname));
  return secure && pathname === '/' && !search ? origin : null;
}

/** Throws one error that lists every problem. Names settings, but never prints their values. */
export function readSettings(source: Record<string, string | undefined>): Settings {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`);
    throw new Error(`Settings:\n- ${issues.join('\n- ')}`);
  }
  const env = parsed.data;
  const problems: string[] = [];

  /** Settings that only make sense together: all of them, or none. */
  const together = (names: (keyof typeof env)[]): boolean => {
    const missing = names.filter((name) => !env[name]);
    if (missing.length === names.length) return false;
    if (missing.length > 0) problems.push(`also set ${missing.join(' and ')}`);
    return true;
  };
  const slack = together(['SLACK_BOT_TOKEN', 'SLACK_CHANNEL_ID']);
  const linkOnly = env.LINK_ONLY === 'true';
  // GitHub needs a second repository only for the files.
  const github = together([
    'GITHUB_REPLAY_TOKEN',
    'GITHUB_ISSUE_REPO',
    ...(linkOnly ? [] : (['GITHUB_REPLAY_REPO'] as const)),
  ]);
  if (linkOnly && !env.DATA_DIR) {
    problems.push('LINK_ONLY needs DATA_DIR, because the replay is then kept only on this server');
  }
  if (!env.LINEAR_API_KEY && !slack && !github && !env.DATA_DIR) {
    problems.push(
      'set LINEAR_API_KEY, the Slack or GitHub settings, or DATA_DIR, to say where reports go',
    );
  }

  const origins = (env.ALLOWED_ORIGINS?.split(',') ?? [])
    .map((value) => value.trim())
    .filter(Boolean)
    .map(readOrigin);
  if (origins.length === 0 || origins.includes(null)) {
    problems.push('ALLOWED_ORIGINS must list your app, such as https://app.example.com');
  }
  // Listed but empty is usually a template without its value. It must not switch protection off.
  for (const name of ['REPORT_AUTH_URL', 'LINK_ONLY'] as const) {
    if (source[name] !== undefined && !env[name]) {
      problems.push(`${name} is empty. Give it a value, or remove the line`);
    }
  }
  if (env.REPORT_AUTH_URL && env.REPORTS_PER_MINUTE) {
    problems.push('REPORTS_PER_MINUTE has no effect with REPORT_AUTH_URL. Remove one of them');
  }

  const { VIEWER_AUTH_URL: authUrl, VIEWER_USER: user, VIEWER_PASSWORD: password } = env;
  if (authUrl && password) problems.push('set only one of VIEWER_PASSWORD and VIEWER_AUTH_URL');
  if (user && !password) problems.push('VIEWER_USER needs VIEWER_PASSWORD');
  if (env.PUBLIC_URL && !authUrl && !password) {
    problems.push('PUBLIC_URL needs VIEWER_PASSWORD or VIEWER_AUTH_URL, to say who may watch');
  }
  if (!env.PUBLIC_URL && (authUrl || password || env.DATA_DIR)) {
    problems.push('PUBLIC_URL is missing. It is the address where your team opens this server');
  }
  if (env.PUBLIC_URL && !isSecure(env.PUBLIC_URL)) {
    problems.push('PUBLIC_URL must start with https://, or the password could be read on the way');
  }
  if (env.PUBLIC_URL && !env.DATA_DIR) {
    problems.push('PUBLIC_URL needs DATA_DIR, to have replays to show');
  }
  if (problems.length > 0) throw new Error(`Settings:\n- ${problems.join('\n- ')}`);

  const access: ViewerAccess = authUrl
    ? { authUrl }
    : { password: password ?? '', ...(user ? { user } : {}) };
  const maxStorageMb = Number(env.MAX_STORAGE_MB ?? 1024);
  return {
    port: Number(env.PORT ?? 8080),
    origins: origins.filter((origin) => origin !== null),
    reports: env.REPORT_AUTH_URL
      ? { authUrl: env.REPORT_AUTH_URL }
      : { perMinute: Number(env.REPORTS_PER_MINUTE ?? 30) },
    linkOnly,
    maxStorageBytes: maxStorageMb > 0 ? maxStorageMb * 1024 * 1024 : Infinity,
    ...(env.LINEAR_API_KEY
      ? {
          linear: {
            apiKey: env.LINEAR_API_KEY,
            ...(env.LINEAR_TEAM ? { team: env.LINEAR_TEAM } : {}),
          },
        }
      : {}),
    ...(slack
      ? { slack: { token: env.SLACK_BOT_TOKEN ?? '', channelId: env.SLACK_CHANNEL_ID ?? '' } }
      : {}),
    ...(github
      ? {
          github: {
            token: env.GITHUB_REPLAY_TOKEN ?? '',
            repo: env.GITHUB_ISSUE_REPO ?? '',
            ...(env.GITHUB_REPLAY_REPO ? { replayRepo: env.GITHUB_REPLAY_REPO } : {}),
          },
        }
      : {}),
    ...(env.PUBLIC_URL ? { viewer: { publicUrl: readPublicUrl(env.PUBLIC_URL), access } } : {}),
    ...(env.DATA_DIR
      ? { files: { folder: env.DATA_DIR, keepDays: Number(env.RETENTION_DAYS ?? 30) } }
      : {}),
  };
}
