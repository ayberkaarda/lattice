import { HttpClient, type HttpResourceRef, httpResource } from '@angular/common/http';
import { Injectable, type Injector, inject } from '@angular/core';
import { type Observable, map } from 'rxjs';

import { CSRF_HEADER, bearerWithoutRefresh, withoutBearer } from './api-context';
import type {
  AccessToken,
  Detail,
  EmailRequest,
  LoginRequest,
  LoginResponse,
  PasswordChangeRequest,
  PasswordResetConfirmRequest,
  RegisterRequest,
  TokenRequest,
  User,
  UserUpdateRequest,
} from './api-schema';
import { ApiUrl } from './api-url';
import {
  isAccessToken,
  isDetail,
  isLoginResponse,
  isUser,
  parseWith,
  validated,
} from './response-guards';

/**
 * Typed calls to `/auth/`. Most callers should use `AuthStore`, which keeps the session state
 * consistent; this client only moves data.
 */
@Injectable({ providedIn: 'root' })
export class AuthApi {
  private readonly http = inject(HttpClient);
  private readonly url = inject(ApiUrl);

  login(body: LoginRequest): Observable<LoginResponse> {
    return this.http
      .post<unknown>(this.url.to('/auth/login/'), body, {
        context: withoutBearer(),
      })
      .pipe(validated(isLoginResponse, 'login'));
  }

  /** Rotates the refresh cookie and returns a new access token. */
  refresh(): Observable<AccessToken> {
    return this.http
      .post<unknown>(this.url.to('/auth/refresh/'), null, {
        context: withoutBearer(),
        headers: { [CSRF_HEADER]: '1' },
      })
      .pipe(validated(isAccessToken, 'access token'));
  }

  /** Ends the session server-side and clears the refresh cookie. */
  logout(): Observable<void> {
    return this.http
      .post(this.url.to('/auth/logout/'), null, {
        context: withoutBearer(),
        headers: { [CSRF_HEADER]: '1' },
      })
      .pipe(map(() => undefined));
  }

  register(body: RegisterRequest): Observable<Detail> {
    return this.http
      .post<unknown>(this.url.to('/auth/register/'), body, {
        context: withoutBearer(),
      })
      .pipe(validated(isDetail, 'acknowledgement'));
  }

  verifyEmail(body: TokenRequest): Observable<User> {
    return this.http
      .post<unknown>(this.url.to('/auth/verify-email/'), body, {
        context: withoutBearer(),
      })
      .pipe(validated(isUser, 'user'));
  }

  /** Sends a new verification email to the signed-in user. */
  resendVerification(): Observable<Detail> {
    return this.http
      .post<unknown>(this.url.to('/auth/verify-email/resend/'), null)
      .pipe(validated(isDetail, 'acknowledgement'));
  }

  me(): Observable<User> {
    return this.http.get<unknown>(this.url.to('/auth/me/')).pipe(validated(isUser, 'user'));
  }

  /** The signed-in user as a resource; call it from an injection context or pass `injector`. */
  meResource(injector?: Injector): HttpResourceRef<User | undefined> {
    const url = this.url.to('/auth/me/');
    const parse = parseWith(isUser, 'user');
    return httpResource<User>(() => url, injector === undefined ? { parse } : { parse, injector });
  }

  updateMe(body: UserUpdateRequest): Observable<User> {
    return this.http.patch<unknown>(this.url.to('/auth/me/'), body).pipe(validated(isUser, 'user'));
  }

  requestPasswordReset(body: EmailRequest): Observable<Detail> {
    return this.http
      .post<unknown>(this.url.to('/auth/password-reset/request/'), body, {
        context: withoutBearer(),
      })
      .pipe(validated(isDetail, 'acknowledgement'));
  }

  confirmPasswordReset(body: PasswordResetConfirmRequest): Observable<void> {
    return this.http
      .post(this.url.to('/auth/password-reset/confirm/'), body, { context: withoutBearer() })
      .pipe(map(() => undefined));
  }

  /**
   * Changes the password; the server starts a new session and returns its access token. Sent
   * under the session lock, so a 401 is not refreshed.
   */
  changePassword(body: PasswordChangeRequest): Observable<AccessToken> {
    return this.http
      .post<unknown>(this.url.to('/auth/password/change/'), body, {
        context: bearerWithoutRefresh(),
      })
      .pipe(validated(isAccessToken, 'access token'));
  }
}
