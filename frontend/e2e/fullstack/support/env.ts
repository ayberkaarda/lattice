import { resolve } from 'node:path';

/** Origin of the nginx edge of the test stack (self-signed certificate). */
export const BASE_URL = process.env['E2E_BASE_URL'] ?? 'https://localhost:58443';
/** Mailpit HTTP API of the test stack. */
export const MAILPIT_URL = process.env['E2E_MAILPIT_URL'] ?? 'http://127.0.0.1:58025';
/** Compose file of the test stack, used only to reset rate-limit counters (tests run from frontend/). */
export const COMPOSE_FILE =
  process.env['E2E_COMPOSE_FILE'] ?? resolve(process.cwd(), '..', 'compose.test.yaml');

export const PASSWORD = 'correct-horse-battery-staple-91';
export const NEW_PASSWORD = 'another-long-passphrase-47-xyz';
