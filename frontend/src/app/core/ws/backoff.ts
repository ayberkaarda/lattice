/**
 * Reconnect delay before attempt `attempt` (0-based): doubles from `baseMs` up to `maxMs`, with
 * ±20 % jitter so clients that dropped together do not reconnect together. The result never
 * leaves `[baseMs, maxMs]`. `random` returns a number in `[0, 1)`.
 */
export function backoffDelay(
  attempt: number,
  random: number,
  baseMs: number,
  maxMs: number,
): number {
  const capped = Math.min(maxMs, baseMs * 2 ** Math.min(Math.max(attempt, 0), 30));
  const jittered = capped * (0.8 + 0.4 * random);
  return Math.round(Math.min(maxMs, Math.max(baseMs, jittered)));
}

/** Reads the `retry in <seconds> s` delay of a rate-limit detail, in milliseconds. */
export function retryDelayFromDetail(detail: string): number | null {
  const match = /retry in (\d+(?:\.\d+)?) s/.exec(detail);
  return match?.[1] === undefined ? null : Math.ceil(Number(match[1]) * 1000);
}
