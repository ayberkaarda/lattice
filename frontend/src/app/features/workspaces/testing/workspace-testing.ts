import type { HttpTestingController, TestRequest } from '@angular/common/http/testing';
import { type Observable, of } from 'rxjs';

import type {
  Invitation,
  Member,
  Problem,
  Reason,
  Role,
  Workspace,
} from '../../../core/http/api-schema';
import { ApiError } from '../../../core/http/api-error';
import { TEST_USER, problemBody } from '../../../core/testing/auth-fixtures';
import type { ConfirmDialogData, ToastOptions } from '../../../shared/ui';

export const API = '/api/v1';

export function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: '018f2f4e-0000-7000-8000-0000000000a1',
    slug: 'research-lab',
    name: 'Research Lab',
    plan: 'free',
    role: 'owner',
    created_by: TEST_USER.id,
    created_at: '2026-11-20T09:00:00Z',
    ...overrides,
  };
}

export function member(overrides: Partial<Member> = {}): Member {
  return {
    user_id: TEST_USER.id,
    display_name: TEST_USER.display_name,
    email: TEST_USER.email,
    role: 'owner',
    joined_at: '2026-11-20T09:00:00Z',
    avatar_url: null,
    invited_by: null,
    ...overrides,
  };
}

/** The signed-in test user plus three others: an owner, an editor and a viewer. */
export function team(selfRole: Role = 'owner'): Member[] {
  return [
    member({ role: selfRole }),
    member({ user_id: 'u-grace', display_name: 'Grace Hopper', email: 'grace@example.com' }),
    member({
      user_id: 'u-alan',
      display_name: 'Alan Turing',
      email: 'alan@example.com',
      role: 'editor',
    }),
    member({
      user_id: 'u-edsger',
      display_name: 'Edsger Dijkstra',
      email: 'edsger@example.com',
      role: 'viewer',
    }),
  ];
}

export function invitation(overrides: Partial<Invitation> = {}): Invitation {
  return {
    id: 'inv-1',
    email: 'shannon@example.com',
    role: 'editor',
    created_at: '2026-11-25T09:00:00Z',
    expires_at: '2026-12-02T09:00:00Z',
    invited_by: TEST_USER.id,
    ...overrides,
  };
}

export interface Page<T> {
  readonly next: string | null;
  readonly previous: null;
  readonly results: readonly T[];
}

export function page<T>(results: readonly T[], nextCursor: string | null = null): Page<T> {
  return {
    next: nextCursor === null ? null : `http://testserver${API}/x/?cursor=${nextCursor}`,
    previous: null,
    results,
  };
}

/** The error core reports for an answer that arrived after the session changed. */
export function superseded(): ApiError {
  return new ApiError({ status: 0, reason: 'SESSION_CHANGED', title: '', detail: '' });
}

/** Answers a request with a Problem Details error. */
export function fail(
  request: TestRequest,
  reason: Reason,
  status: number,
  extra: Partial<Problem> = {},
  headers: Record<string, string> = {},
): void {
  request.flush(
    { ...problemBody(reason, status), ...extra },
    { status, statusText: reason, headers },
  );
}

/** The pending request to `path` (relative to the API base) with the given method. */
export function expectCall(
  backend: HttpTestingController,
  method: string,
  path: string,
): TestRequest {
  return backend.expectOne((request) => request.method === method && request.url === API + path);
}

/** Records confirmations and answers them from a queue (true when the queue is empty). */
export class FakeDialogs {
  readonly confirms: ConfirmDialogData[] = [];
  readonly answers: boolean[] = [];
  readonly opened: { readonly component: unknown; readonly data: unknown }[] = [];
  openResult: unknown = true;
  /** When set, opened dialogs close only when this emits (to act while a dialog is open). */
  closeWith: Observable<unknown> | null = null;

  confirm(data: ConfirmDialogData): Promise<boolean> {
    this.confirms.push(data);
    return Promise.resolve(this.answers.shift() ?? true);
  }

  open(component: unknown, options: { readonly data?: unknown } = {}): { closed: unknown } {
    this.opened.push({ component, data: options.data });
    return { closed: this.closeWith ?? of(this.openResult) };
  }
}

/** Records toasts instead of rendering them. */
export class FakeToasts {
  readonly shown: ToastOptions[] = [];

  show(options: ToastOptions): number {
    this.shown.push(options);
    return this.shown.length;
  }

  dismiss(): void {
    // Nothing is rendered, so there is nothing to remove.
  }

  messages(): string[] {
    return this.shown.map((toast) => toast.message);
  }
}

/**
 * Stubs the popover API that menu overlays use (jsdom may lack it). Returns a function that puts
 * back exactly what was there before, so later spec files see the original prototype.
 */
export function stubPopover(): () => void {
  const proto = HTMLElement.prototype;
  const names = ['showPopover', 'hidePopover'] as const;
  const saved = names.map((name) => Object.getOwnPropertyDescriptor(proto, name));
  for (const name of names) {
    Object.defineProperty(proto, name, {
      configurable: true,
      writable: true,
      value: () => undefined,
    });
  }
  return () => {
    names.forEach((name, index) => {
      const descriptor = saved[index];
      if (descriptor === undefined) {
        Reflect.deleteProperty(proto, name);
      } else {
        Object.defineProperty(proto, name, descriptor);
      }
    });
  };
}
