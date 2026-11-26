import { HttpTestingController } from '@angular/common/http/testing';
import { Component } from '@angular/core';
import { DeferBlockBehavior, DeferBlockState, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { fireEvent, render, screen } from '@testing-library/angular';

import { App } from './app';
import { AuthStore } from './core/auth/auth.store';
import { signIn } from './core/testing/auth-fixtures';
import { FakeChannelHub } from './core/testing/session-fakes';
import { provideApiTesting, settle } from './core/testing/http-testing';
import { THEME_STORAGE_KEY, ThemeService } from './shared/theme/theme';

@Component({
  selector: 'app-test-page',
  template: '<h1>Routed page</h1><a href="/second">Next</a>',
})
class TestPage {}

@Component({
  selector: 'app-test-second',
  template: '<h1>Second page</h1>',
})
class SecondPage {}

@Component({
  selector: 'app-test-plain',
  template: '<p>No heading here</p>',
})
class PlainPage {}

type PopoverHost = Record<'showPopover' | 'hidePopover', (() => void) | undefined>;

/** jsdom lacks the popover API; the CDK then skips inline placement, which submenus rely on. */
beforeAll(() => {
  const proto = HTMLElement.prototype as unknown as PopoverHost;
  proto.showPopover = () => undefined;
  proto.hidePopover = () => undefined;
});

afterAll(() => {
  const proto = HTMLElement.prototype as unknown as Partial<PopoverHost>;
  delete proto.showPopover;
  delete proto.hidePopover;
});

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  document.querySelector('app-toaster')?.remove();
});

async function renderShell(hub = new FakeChannelHub()) {
  const view = await render(App, {
    deferBlockBehavior: DeferBlockBehavior.Manual,
    providers: [...provideApiTesting({ hub })],
    routes: [
      { path: '', component: TestPage },
      { path: 'second', component: SecondPage },
      { path: 'plain', component: PlainPage },
      { path: 'account', component: SecondPage },
      { path: 'workspaces', component: SecondPage },
      { path: 'auth/login', component: PlainPage },
    ],
  });
  const stable = async (): Promise<void> => {
    await settle();
    await view.fixture.whenStable();
    await settle();
  };
  /** Loads the header menu that replaces the placeholder (the app does this when idle). */
  const loadMenu = async (): Promise<void> => {
    await view.renderDeferBlock(DeferBlockState.Complete, 0);
    await stable();
  };
  return {
    ...view,
    stable,
    loadMenu,
    router: TestBed.inject(Router),
    store: TestBed.inject(AuthStore),
    backend: TestBed.inject(HttpTestingController),
  };
}

describe('App shell', () => {
  it('renders the header brand linking to the root route', async () => {
    await renderShell();

    const brand = screen.getByRole('link', { name: 'Lattice' });
    expect(brand.getAttribute('href')).toBe('/');
    expect(screen.getByRole('banner').contains(brand)).toBe(true);
  });

  it('offers a skip link that moves focus to the main region', async () => {
    await renderShell();

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    const main = screen.getByRole('main');
    expect(skipLink.getAttribute('href')).toBe(`#${main.id}`);
    expect(main.getAttribute('tabindex')).toBe('-1');

    fireEvent.click(skipLink);

    expect(document.activeElement).toBe(main);
  });

  it('renders the routed page inside the main region', async () => {
    const { navigate } = await renderShell();

    await navigate('/');

    const heading = await screen.findByRole('heading', { name: 'Routed page' });
    expect(screen.getByRole('main').contains(heading)).toBe(true);
  });

  it('moves focus to the new page heading after an in-app navigation, not on first load', async () => {
    const { navigate, stable } = await renderShell();
    const before = document.activeElement;

    await navigate('/');
    await stable();
    expect(document.activeElement).toBe(before);

    await navigate('/second');
    await stable();
    const heading = screen.getByRole('heading', { name: 'Second page' });
    expect(document.activeElement).toBe(heading);
    expect(heading.getAttribute('tabindex')).toBe('-1');

    await navigate('/plain');
    await stable();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('leaves focus alone when the new page already placed it inside the main region', async () => {
    const { navigate, stable } = await renderShell();
    await navigate('/');
    await stable();

    const main = screen.getByRole('main');
    const next = screen.getByRole('link', { name: 'Next' });
    next.focus();
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/?tab=2');
    await stable();

    expect(main.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(next);
  });

  it('applies a stored theme at start-up and switches it from the guest theme menu', async () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    const { fixture, stable, loadMenu } = await renderShell();
    await stable();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    await loadMenu();

    const trigger = screen.getByRole('button', { name: 'Theme: Light' });
    fireEvent.click(trigger);
    await fixture.whenStable();
    const options = screen.getAllByRole('menuitemradio');
    expect(options.map((option) => option.textContent.trim())).toEqual([
      'Match system',
      'Light',
      'Dark',
    ]);
    expect(options.map((option) => option.getAttribute('aria-checked'))).toEqual([
      'false',
      'true',
      'false',
    ]);

    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Dark' }));
    await stable();

    expect(TestBed.inject(ThemeService).preference()).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(screen.getByRole('button', { name: 'Theme: Dark' })).toBeTruthy();
  });

  it('shows the account menu for a signed-in user', async () => {
    const { fixture, store, backend, stable, router, loadMenu } = await renderShell();
    await signIn(store, backend);
    await stable();
    await loadMenu();

    expect(screen.queryByRole('button', { name: /^Theme/u })).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeTruthy();
    const trigger = screen.getByRole('button', { name: 'Account menu for Ada' });
    expect(trigger.textContent).toContain('Ada');

    fireEvent.click(trigger);
    await fixture.whenStable();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Account settings' }));
    await stable();
    expect(router.url).toBe('/account');

    fireEvent.click(trigger);
    await fixture.whenStable();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Workspaces' }));
    await stable();
    expect(router.url).toBe('/workspaces');
  });

  it('switches the theme from the account submenu', async () => {
    const { fixture, store, backend, stable, loadMenu } = await renderShell();
    await signIn(store, backend);
    await stable();
    await loadMenu();

    fireEvent.click(screen.getByRole('button', { name: 'Account menu for Ada' }));
    await fixture.whenStable();
    const themeItem = screen.getByRole('menuitem', { name: 'Theme Match system' });
    expect(themeItem.getAttribute('aria-haspopup')).toBe('true');
    themeItem.focus();
    fireEvent.keyDown(themeItem, { key: 'ArrowRight' });
    await fixture.whenStable();
    expect(themeItem.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(
      screen.getByRole('menuitemradio', { name: 'Match system' }),
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Enter' });
    await stable();

    expect(TestBed.inject(ThemeService).preference()).toBe('light');
  });

  it('signs out from the account menu and confirms it', async () => {
    const { fixture, store, backend, stable, loadMenu } = await renderShell();
    await signIn(store, backend);
    await stable();
    await loadMenu();

    fireEvent.click(screen.getByRole('button', { name: 'Account menu for Ada' }));
    await fixture.whenStable();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }));
    await stable();
    backend.expectOne('/api/v1/auth/logout/').flush(null, { status: 503, statusText: 'Down' });
    await stable();

    expect(store.isAuthenticated()).toBe(false);
    expect(await screen.findByText('You are signed out.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Theme: Match system' })).toBeTruthy();
  });

  it('shows a placeholder with the same name until the menu loads, then hands focus over', async () => {
    const { store, backend, stable, loadMenu } = await renderShell();
    await signIn(store, backend);
    await stable();

    const placeholder = screen.getByRole('button', { name: 'Account menu for Ada' });
    expect(placeholder.getAttribute('aria-haspopup')).toBe('menu');
    expect(document.querySelector('app-account-menu')).toBeNull();
    placeholder.focus();
    await stable();
    await loadMenu();

    const trigger = screen.getByRole('button', { name: 'Account menu for Ada' });
    expect(trigger).not.toBe(placeholder);
    expect(trigger.getAttribute('aria-controls')).not.toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('hands focus from the guest placeholder to the theme button', async () => {
    const { stable, loadMenu } = await renderShell();
    await stable();
    const placeholder = screen.getByRole('button', { name: 'Theme: Match system' });
    placeholder.focus();
    await stable();

    await loadMenu();

    const trigger = screen.getByRole('button', { name: 'Theme: Match system' });
    expect(trigger).not.toBe(placeholder);
    expect(document.activeElement).toBe(trigger);
  });

  it('does not take focus when the placeholder never had it', async () => {
    const { stable, loadMenu } = await renderShell();
    await stable();
    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    skipLink.focus();

    await loadMenu();

    expect(document.activeElement).toBe(skipLink);
    expect(screen.getByRole('button', { name: 'Theme: Match system' })).toBeTruthy();
  });

  it.each([
    ['expired', 'Your session has ended. Sign in again to continue.'],
    ['remote', 'You were signed out in another tab.'],
  ] as const)('explains a session that ended (%s)', async (cause, message) => {
    const hub = new FakeChannelHub();
    const { store, backend, stable } = await renderShell(hub);
    await signIn(store, backend);
    await stable();

    if (cause === 'remote') {
      hub.inject({ kind: 'signed-out' });
    } else {
      const refresh = store.refreshAccessToken('token-1');
      await settle();
      backend
        .expectOne('/api/v1/auth/refresh/')
        .flush(null, { status: 401, statusText: 'Unauthorized' });
      await refresh;
    }
    await stable();

    expect(await screen.findByText(message)).toBeTruthy();
  });
});
