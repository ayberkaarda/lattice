import { RETURN_URL_PARAM, safeReturnUrl } from '../../core/auth/auth-routes';

/**
 * URLs of the auth screens. They match the links in the account emails, which point at
 * `/auth/verify-email`, `/auth/reset-password`, `/auth/login` and `/auth/forgot-password`.
 */
export const AUTH_SCREENS = {
  login: '/auth/login',
  register: '/auth/register',
  checkEmail: '/auth/check-email',
  verifyEmail: '/auth/verify-email',
  forgotPassword: '/auth/forgot-password',
  resetPassword: '/auth/reset-password',
  account: '/account',
} as const;

/** Query parameters that carry a validated return URL on to the next auth screen. */
export function returnUrlQuery(returnUrl: string | null | undefined): Record<string, string> {
  if (returnUrl === null || returnUrl === undefined) {
    return {};
  }
  const safe = safeReturnUrl(returnUrl);
  return safe === returnUrl ? { [RETURN_URL_PARAM]: safe } : {};
}
