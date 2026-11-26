import { HttpTestingController } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import {
  provideRouter,
  Router,
  RouterOutlet,
  type Routes,
  withComponentInputBinding,
} from '@angular/router';
import { fireEvent, render } from '@testing-library/angular';

import { AuthStore } from '../../../core/auth/auth.store';
import type { Problem, Reason, User } from '../../../core/http/api-schema';
import { problemBody, signIn } from '../../../core/testing/auth-fixtures';
import { provideApiTesting, settle } from '../../../core/testing/http-testing';
import type { FakeChannelHub } from '../../../core/testing/session-fakes';

/** Hosts the router outlet that the page under test is rendered into. */
@Component({
  selector: 'app-test-outlet',
  imports: [RouterOutlet],
  template: '<router-outlet />',
})
class OutletHost {}

/** Placeholder for every page the tested page links or navigates to. */
@Component({
  selector: 'app-test-stub',
  template: '<h1>{{ title }}</h1>',
})
export class StubPage {
  protected readonly title = 'Stub page';
}

export interface PageHarness {
  readonly fixture: ComponentFixture<OutletHost>;
  readonly router: Router;
  readonly store: AuthStore;
  readonly backend: HttpTestingController;
  /** Navigates and waits until the page is rendered. */
  open(url: string): Promise<void>;
  /** Lets pending requests, promises and change detection settle. */
  stable(): Promise<void>;
}

export interface PageOptions {
  /** Signs this user in before the page opens; omit for a signed-out visitor. */
  readonly user?: User;
  /** Simulated other tabs; `hub.inject(message)` delivers a message as if another tab sent it. */
  readonly hub?: FakeChannelHub;
}

/**
 * Renders `routes` (plus a catch-all stub page) with the real API layer over the testing
 * backend, so a page test exercises AuthStore, the interceptors and the router together.
 */
export async function setupPage(routes: Routes, options: PageOptions = {}): Promise<PageHarness> {
  const view = await render(OutletHost, {
    providers: [
      ...provideApiTesting(options.hub === undefined ? {} : { hub: options.hub }),
      provideRouter([...routes, { path: '**', component: StubPage }], withComponentInputBinding()),
    ],
  });
  const router = TestBed.inject(Router);
  const store = TestBed.inject(AuthStore);
  const backend = TestBed.inject(HttpTestingController);
  if (options.user !== undefined) {
    await signIn(store, backend, 'token-1', options.user);
  }
  const stable = async (): Promise<void> => {
    await settle();
    await view.fixture.whenStable();
    await settle();
  };
  return {
    fixture: view.fixture,
    router,
    store,
    backend,
    stable,
    async open(url: string) {
      await router.navigateByUrl(url);
      await stable();
    },
  };
}

/** Types a value into a control and leaves it, as a person would. */
export function typeInto(control: HTMLElement, value: string): void {
  fireEvent.input(control, { target: { value } });
  fireEvent.blur(control);
}

/** Answers the pending request to `url` with a Problem Details error. */
export function failWith(
  backend: HttpTestingController,
  url: string,
  reason: Reason,
  status: number,
  extra: Partial<Problem> = {},
  headers: Record<string, string> = {},
): void {
  backend
    .expectOne(url)
    .flush({ ...problemBody(reason, status), ...extra }, { status, statusText: reason, headers });
}

export { settle };
