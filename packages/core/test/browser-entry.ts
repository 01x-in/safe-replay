import { record } from '@rrweb/record';
import { Replayer } from '@rrweb/replay';
import type { eventWithTime } from '@rrweb/types';
import { type Recorder, startRecorder } from '../src/index';

export interface Harness {
  startRaw(): void;
  readRaw(): string;
  startMasked(): void;
  readMasked(): number[];
  /** Reads at once, as the report button does, without the extra snapshot of `readMasked`. */
  readNow(): number[];
  replay(json: string): Promise<string>;
}

declare global {
  interface Window {
    harness: Harness;
  }
}

const rawEvents: eventWithTime[] = [];
let recorder: Recorder | undefined;

window.harness = {
  startRaw(): void {
    record({ emit: (event: eventWithTime): void => void rawEvents.push(event) });
  },
  // The extra snapshot records the URL again, after the page has navigated.
  readRaw(): string {
    record.takeFullSnapshot(true);
    return JSON.stringify(rawEvents);
  },
  startMasked(): void {
    recorder = startRecorder({
      rules: [{ route: '/patients/*', allow: ['.route-label'], block: ['.secret-panel'] }],
    });
  },
  readMasked(): number[] {
    if (!recorder) throw new Error('recorder not started');
    record.takeFullSnapshot(true);
    return [...recorder.capture().replay];
  },
  readNow(): number[] {
    if (!recorder) throw new Error('recorder not started');
    return [...recorder.capture().replay];
  },
  async replay(json: string): Promise<string> {
    recorder?.stop();
    const root = document.createElement('div');
    document.body.append(root);
    const events: eventWithTime[] = JSON.parse(json);
    // rrweb applies only events strictly before the seek point, so add time after the last one.
    const end = (events.at(-1)?.timestamp ?? 0) + 1_000;
    events.push({ type: 5, data: { tag: 'end', payload: {} }, timestamp: end });
    const replayer = new Replayer(events, { root });
    replayer.pause(replayer.getMetaData().totalTime);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return replayer.iframe.contentDocument?.body.textContent ?? '';
  },
};
