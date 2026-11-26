import { execFileSync } from 'node:child_process';

import { COMPOSE_FILE } from './env';

/**
 * Deletes the rate-limit counters of the test stack's Redis.
 *
 * Every browser in the suite reaches the backend from one address, so the
 * per-address limits (10 registrations per hour, 10 sign-in attempts per
 * 15 minutes, ...) would make repeated runs fail. Production settings are left
 * untouched and the limiter stays active during each test; only its stored
 * counters (keys `lattice:throttle_*`) are cleared between tests. Celery's
 * queues in the same Redis are not touched. The script lives in the test stack
 * only, and nothing in a deployment calls it.
 */
export function resetRateLimits(): void {
  execFileSync(
    'docker',
    [
      'compose',
      '-f',
      COMPOSE_FILE,
      'exec',
      '-T',
      'redis',
      'sh',
      '-c',
      "redis-cli --scan --pattern 'lattice:throttle_*' | xargs -r redis-cli del > /dev/null",
    ],
    { stdio: 'pipe' },
  );
}
