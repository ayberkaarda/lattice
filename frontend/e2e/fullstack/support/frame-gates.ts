import { type Delivery } from './frames';

/**
 * How the frame delivery checks of editor-frame-time.spec.ts are applied.
 *
 * Main-thread work per frame measures the editor's own code and is a hard gate everywhere.
 * Frame delivery (dropped frames, delivered interval) also depends on the compositor and raster
 * threads, which on a shared, software-rendered GitHub-hosted runner compete with other tenants:
 * the same commit measured 3 %, 10 % and 24 % dropped frames on three hosted runs (see
 * docs/performance.md, "Frame delivery on hosted runners"). There the checks are reported, not
 * enforced; everywhere else (local machines, self-hosted runners) they fail the test.
 *
 * `E2E_FRAME_DELIVERY=enforce|report` overrides the choice.
 */
export type DeliveryMode = 'enforce' | 'report';

/** At most this share of the frames with an update may be dropped. */
export const MAX_DROPPED_RATIO = 0.2;
/** The p95 delivered interval may be at most this many refresh periods. */
export const MAX_DELIVERED_P95_PERIODS = 1.5;

export function deliveryMode(env: Readonly<Record<string, string | undefined>>): DeliveryMode {
  const forced = env['E2E_FRAME_DELIVERY'];
  if (forced !== undefined && forced !== '') {
    if (forced !== 'enforce' && forced !== 'report') {
      throw new Error(`E2E_FRAME_DELIVERY must be "enforce" or "report", not "${forced}"`);
    }
    return forced;
  }
  return env['RUNNER_ENVIRONMENT'] === 'github-hosted' ? 'report' : 'enforce';
}

export interface DeliveryCheck {
  metric: string;
  value: number;
  limit: number;
  passed: boolean;
}

/** Both delivery metrics of one layout against their limits. */
export function deliveryChecks(
  delivery: Pick<Delivery, 'droppedRatio' | 'refreshMs'> & {
    interval: Pick<Delivery['interval'], 'p95'>;
  },
): DeliveryCheck[] {
  const intervalLimit = Math.round(delivery.refreshMs * MAX_DELIVERED_P95_PERIODS * 100) / 100;
  return [
    {
      metric: 'dropped-frame ratio',
      value: delivery.droppedRatio,
      limit: MAX_DROPPED_RATIO,
      passed: delivery.droppedRatio <= MAX_DROPPED_RATIO,
    },
    {
      metric: 'p95 delivered interval (ms)',
      value: delivery.interval.p95,
      limit: intervalLimit,
      passed: delivery.interval.p95 <= intervalLimit,
    },
  ];
}
