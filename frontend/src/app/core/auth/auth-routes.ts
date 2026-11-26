/**
 * App URLs the auth layer redirects to. Feature pages are registered under these paths in
 * `app.routes.ts`.
 */
export const AUTH_PATHS = {
  /** Sign-in page; receives `?returnUrl=` with the page the user wanted to open. */
  login: '/login',
  /** Landing page for a signed-in user. */
  home: '/workspaces',
  /** Page that asks an unverified user to confirm their email address. */
  verifyEmail: '/verify-email',
} as const;

/** Query parameter that carries the page to return to after signing in. */
export const RETURN_URL_PARAM = 'returnUrl';

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) < 0x20) {
      return true;
    }
  }
  return false;
}

/**
 * Returns `value` if it is a path inside this app, otherwise the home path. Rejects absolute,
 * protocol-relative (`//host`), backslash and control-character URLs, so a crafted
 * `returnUrl` cannot redirect the user to another site.
 */
export function safeReturnUrl(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    hasControlCharacter(value)
  ) {
    return AUTH_PATHS.home;
  }
  return value;
}
