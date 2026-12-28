import { record } from '@rrweb/record';
import type { eventWithTime } from '@rrweb/types';
import { gzipSync, strToU8 } from 'fflate';
import { ReplayBuffer } from './buffer';
import { createPolicy } from './policy';
import { maskText, redactPatterns } from './redact';
import { createSanitizer, isSensitiveInput } from './sanitize';
import { type RecorderConfig, RecorderConfigSchema, type Report } from './schema';

export type { RecorderConfig, Report, RouteRule } from './schema';
export { redactPatterns } from './redact';

export interface MaskedBundle {
  /** Gzipped JSON array of rrweb events. */
  replay: Uint8Array;
  context: Pick<Report, 'route' | 'capturedAt' | 'replayFrom' | 'userAgent'>;
}

export interface Recorder {
  /** Packages the last `windowMs`. Recording continues. */
  capture(): MaskedBundle;
  stop(): void;
}

/** Starts recording now. Throws if the config or a selector is invalid. */
export function startRecorder(config: RecorderConfig = {}): Recorder {
  const resolved = RecorderConfigSchema.parse(config);
  const policy = createPolicy(resolved);
  const buffer = new ReplayBuffer(resolved.windowMs);
  const sanitize = createSanitizer(policy, (id) => record.mirror.getNode(id));

  const stop = record({
    emit: (event: eventWithTime): void => {
      const safe = sanitize(event);
      if (safe) buffer.push(safe);
    },
    checkoutEveryNms: resolved.windowMs / 2,
    blockSelector: policy.blockSelector,
    maskTextSelector: '*',
    maskTextFn: (text: string, element: HTMLElement | null): string =>
      policy.isAllowed(element) ? redactPatterns(text) : maskText(text),
    maskAllInputs: true,
    maskInputFn: (text: string, element: HTMLElement): string =>
      policy.isAllowed(element) && !isSensitiveInput(element)
        ? redactPatterns(text)
        : maskText(text),
    slimDOMOptions: 'all',
    recordCanvas: false,
    recordCrossOriginIframes: false,
    collectFonts: false,
    inlineImages: false,
  });

  return {
    capture(): MaskedBundle {
      const capturedAt = Date.now();
      const events = buffer.read(capturedAt);
      return {
        replay: gzipSync(strToU8(JSON.stringify(events))),
        context: {
          route: policy.currentRoute(),
          capturedAt,
          replayFrom: Math.max(
            capturedAt - resolved.windowMs,
            events[0]?.timestamp ?? capturedAt,
          ),
          userAgent: navigator.userAgent,
        },
      };
    },
    stop: (): void => stop?.(),
  };
}

export interface SubmitOptions {
  endpoint: string;
  bundle: MaskedBundle;
  title: string;
  description?: string;
  headers?: Record<string, string>;
}

/** Sends the report to your own backend, where `createReportHandler` receives it. */
export async function submitReport(options: SubmitOptions): Promise<void> {
  const report: Report = {
    ...options.bundle.context,
    title: redactPatterns(options.title),
    description: redactPatterns(options.description ?? ''),
  };
  const body = new FormData();
  body.set('report', JSON.stringify(report));
  body.set(
    'replay',
    new Blob([new Uint8Array(options.bundle.replay)], { type: 'application/gzip' }),
    'replay.json.gz',
  );
  const response = await fetch(options.endpoint, {
    method: 'POST',
    body,
    headers: options.headers ?? {},
  });
  if (!response.ok) throw new Error(`Report was not accepted (HTTP ${response.status})`);
}
