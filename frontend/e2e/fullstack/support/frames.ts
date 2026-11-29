import { type CDPSession, type Page } from '@playwright/test';

/**
 * Frame timing from a Chromium performance trace (CDP `Tracing`).
 *
 * The page marks the start of every animation frame with `performance.mark` from a
 * `requestAnimationFrame` loop; the marks land in the trace (`blink.user_timing`) on the
 * renderer main thread, next to that thread's top-level tasks. The frame time of frame N is
 * the main-thread time spent between mark N and mark N + 1: input handling, the canvas's
 * rAF flush, change detection, style, layout, paint and anything else that has to finish
 * before the next frame can start. A frame that needs more than 16 ms of main-thread work
 * cannot make 60 Hz.
 *
 * rAF intervals alone are not used as the frame time: in a vsync-paced browser they are
 * quantised to the 16.7 ms refresh period (a frame that is on time measures 16.7 ms, a
 * dropped one 33.3 ms), so they say whether frames were dropped but not how much of the
 * budget each frame used. Both are reported.
 *
 * Main-thread work does not show a bottleneck after the main thread (raster, compositing,
 * presentation). Frame delivery covers that: the compositor's `PipelineReporter` records, per
 * vsync, whether a frame was presented, dropped, or not needed (nothing changed). This is the
 * source of Chromium's own dropped-frame metric. From it come the dropped-frame ratio among
 * frames that had an update to show, and the delivered interval: for each such frame, one
 * refresh period plus one per dropped frame just before it (an on-time frame is one period,
 * a 30 fps pattern alternates one and two periods). The refresh period is measured as the
 * median interval of the compositor's `BeginFrame` ticks.
 */

const MARK = 'lattice-frame';
const CATEGORIES = [
  'blink.user_timing',
  'toplevel',
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
];

interface TraceEvent {
  name: string;
  cat: string;
  ph: string;
  ts: number;
  dur?: number;
  pid: number;
  tid: number;
  args?: {
    frame_reporter?: FrameReporterArgs;
    chrome_frame_reporter?: FrameReporterArgs;
  };
}

interface FrameReporterArgs {
  state?: string;
  affects_smoothness?: boolean;
}

export interface Distribution {
  count: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

export interface FrameReport {
  /** Main-thread work per frame, in ms. */
  work: Distribution;
  /** Time between consecutive frame starts, in ms. */
  interval: Distribution;
  /** Intervals longer than 1.5 refresh periods (at least one frame dropped). */
  droppedIntervals: number;
  /** Frames whose main-thread work exceeded 16 ms. */
  overBudget: number;
  durationMs: number;
  /** Frame delivery from the compositor (presented or dropped per vsync). */
  delivery: Delivery;
}

export interface Delivery {
  /** Measured refresh period (median compositor BeginFrame interval), ms. */
  refreshMs: number;
  /** Vsync frames that had an update to show. */
  frames: number;
  presented: number;
  /** Dropped, or presented without the main thread's part where that hurt smoothness. */
  dropped: number;
  droppedRatio: number;
  /** Delivered interval per frame with an update, ms. */
  interval: Distribution;
}

interface FrameState {
  running: boolean;
  minDrawn: number;
  maxDrawn: number;
  lodFrames: number;
}

/** What the canvas drew during the measurement, sampled once per frame. */
export interface SceneSamples {
  minDrawn: number;
  maxDrawn: number;
  /** Frames drawn with level of detail (text replaced by bars, below 0.35x). */
  lodFrames: number;
}

export class FrameTrace {
  private readonly events: TraceEvent[] = [];
  private session: CDPSession | null = null;

  constructor(private readonly page: Page) {}

  async start(): Promise<void> {
    const session = await this.page.context().newCDPSession(this.page);
    this.session = session;
    session.on('Tracing.dataCollected', ({ value }) => {
      this.events.push(...(value as unknown as TraceEvent[]));
    });
    await session.send('Tracing.start', {
      transferMode: 'ReportEvents',
      traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories: CATEGORIES },
    });
    // The frame marks: one per animation frame, until `stop`. Each frame also counts the drawn
    // nodes and level-of-detail bars (two selector queries, well under 0.1 ms; they are part of
    // the measured work, so they can only make the result worse).
    await this.page.evaluate((mark) => {
      const state = window as unknown as { __latticeFrames?: FrameState };
      const frames: FrameState = { running: true, minDrawn: Infinity, maxDrawn: 0, lodFrames: 0 };
      state.__latticeFrames = frames;
      const tick = (): void => {
        if (frames.running) {
          performance.mark(mark);
          const drawn = document.querySelectorAll('g.node[data-node-id]').length;
          frames.minDrawn = Math.min(frames.minDrawn, drawn);
          frames.maxDrawn = Math.max(frames.maxDrawn, drawn);
          if (document.querySelector('rect.lod') !== null) {
            frames.lodFrames += 1;
          }
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    }, MARK);
  }

  /** Stops marking and tracing; returns every collected trace event and the scene samples. */
  async stop(): Promise<{ events: TraceEvent[]; scene: SceneSamples }> {
    const session = this.session;
    if (session === null) {
      throw new Error('The trace was not started');
    }
    const scene = await this.page.evaluate(() => {
      const state = window as unknown as { __latticeFrames?: FrameState };
      const frames = state.__latticeFrames;
      if (!frames) {
        throw new Error('The frame marks were not started');
      }
      frames.running = false;
      return { minDrawn: frames.minDrawn, maxDrawn: frames.maxDrawn, lodFrames: frames.lodFrames };
    });
    const complete = new Promise<void>((resolve) => {
      session.once('Tracing.tracingComplete', () => {
        resolve();
      });
    });
    await session.send('Tracing.end');
    await complete;
    await session.detach();
    this.session = null;
    return { events: this.events, scene };
  }
}

function distribution(values: readonly number[]): Distribution {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (quantile: number): number =>
    sorted[Math.min(sorted.length - 1, Math.ceil(quantile * sorted.length) - 1)] ?? Number.NaN;
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count: sorted.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted.at(-1) ?? Number.NaN),
    mean: round(sorted.length === 0 ? Number.NaN : sum / sorted.length),
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Merges possibly nested or overlapping [start, end) intervals into disjoint ones. */
function union(intervals: [number, number][]): [number, number][] {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** Per-frame main-thread work and frame intervals from the trace events (times in ms). */
export function analyseFrames(events: readonly TraceEvent[]): FrameReport {
  const marks = events.filter((event) => event.name === MARK && event.cat.includes('user_timing'));
  const first = marks[0];
  if (first === undefined || marks.length < 3) {
    throw new Error(`Only ${String(marks.length)} frame marks in the trace`);
  }
  const { pid, tid } = first;
  const starts = marks
    .filter((event) => event.pid === pid && event.tid === tid)
    .map((event) => event.ts)
    .sort((a, b) => a - b);
  // Top-level tasks of the renderer main thread (either name, depending on the build).
  const tasks = union(
    events
      .filter(
        (event) =>
          event.pid === pid &&
          event.tid === tid &&
          event.ph === 'X' &&
          (event.name === 'ThreadControllerImpl::RunTask' || event.name === 'RunTask') &&
          event.dur !== undefined,
      )
      .map((event): [number, number] => [event.ts, event.ts + (event.dur ?? 0)]),
  );
  if (tasks.length === 0) {
    throw new Error('No main-thread tasks in the trace');
  }
  const delivery = analyseDelivery(events, pid, starts[0] ?? 0, starts.at(-1) ?? 0);
  const refreshMs = delivery.refreshMs;
  const work: number[] = [];
  const intervals: number[] = [];
  let cursor = 0;
  for (let index = 0; index + 1 < starts.length; index += 1) {
    const from = starts[index] ?? 0;
    const to = starts[index + 1] ?? 0;
    intervals.push((to - from) / 1000);
    while (cursor < tasks.length && (tasks[cursor]?.[1] ?? 0) <= from) {
      cursor += 1;
    }
    let busy = 0;
    for (let scan = cursor; scan < tasks.length; scan += 1) {
      const [start, end] = tasks[scan] ?? [0, 0];
      if (start >= to) {
        break;
      }
      busy += Math.min(end, to) - Math.max(start, from);
    }
    work.push(busy / 1000);
  }
  return {
    work: distribution(work),
    interval: distribution(intervals),
    droppedIntervals: intervals.filter((value) => value > refreshMs * 1.5).length,
    overBudget: work.filter((value) => value > 16).length,
    durationMs: round(((starts.at(-1) ?? 0) - (starts[0] ?? 0)) / 1000),
    delivery,
  };
}

/** Frame delivery of the renderer `pid` between `from` and `to` (trace microseconds). */
function analyseDelivery(
  events: readonly TraceEvent[],
  pid: number,
  from: number,
  to: number,
): Delivery {
  const inWindow = (event: TraceEvent): boolean =>
    event.pid === pid && event.ts >= from && event.ts <= to;
  const ticks = events
    .filter((event) => event.name === 'BeginFrame' && inWindow(event))
    .map((event) => event.ts)
    .sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let index = 1; index < ticks.length; index += 1) {
    gaps.push(((ticks[index] ?? 0) - (ticks[index - 1] ?? 0)) / 1000);
  }
  gaps.sort((a, b) => a - b);
  const refreshMs = gaps[Math.floor(gaps.length / 2)];
  if (refreshMs === undefined) {
    throw new Error('No compositor BeginFrame ticks in the trace');
  }
  const states = events
    .filter((event) => event.name === 'PipelineReporter' && event.ph === 'b' && inWindow(event))
    .sort((a, b) => a.ts - b.ts)
    .map((event) => event.args?.frame_reporter ?? event.args?.chrome_frame_reporter ?? {});
  if (states.length < 100 || states.some((state) => state.state === undefined)) {
    throw new Error(
      `The trace has ${String(states.length)} PipelineReporter frames, some without a state; ` +
        'frame delivery cannot be measured with this browser build',
    );
  }
  let presented = 0;
  let dropped = 0;
  let missedBefore = 0;
  const delivered: number[] = [];
  for (const { state, affects_smoothness: smoothness } of states) {
    if (state === 'STATE_NO_UPDATE_DESIRED') {
      missedBefore = 0;
    } else if (
      state === 'STATE_DROPPED' ||
      (state === 'STATE_PRESENTED_PARTIAL' && smoothness === true)
    ) {
      dropped += 1;
      missedBefore += 1;
    } else {
      presented += 1;
      delivered.push(refreshMs * (1 + missedBefore));
      missedBefore = 0;
    }
  }
  const frames = presented + dropped;
  return {
    refreshMs: round(refreshMs),
    frames,
    presented,
    dropped,
    droppedRatio: round(frames === 0 ? 1 : dropped / frames),
    interval: distribution(delivered),
  };
}
