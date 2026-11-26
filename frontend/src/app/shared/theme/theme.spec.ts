import { TestBed } from '@angular/core/testing';

import { THEME_STORAGE_KEY, ThemeService } from './theme';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

type Listener = (event: MediaQueryListEvent) => void;

function fakeMatchMedia(initiallyDark: boolean) {
  const listeners = new Set<Listener>();
  const query = {
    matches: initiallyDark,
    addEventListener: (_: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
  };
  return {
    matchMedia: vi.fn(() => query),
    change(dark: boolean): void {
      for (const listener of listeners) {
        listener({ matches: dark } as MediaQueryListEvent);
      }
    },
    listeners,
  };
}

function create(): ThemeService {
  const service = TestBed.inject(ThemeService);
  TestBed.tick();
  return service;
}

describe('ThemeService', () => {
  const root = document.documentElement;

  afterEach(() => {
    localStorage.clear();
    root.removeAttribute('data-theme');
    vi.unstubAllGlobals();
  });

  it('follows the system scheme by default', () => {
    const media = fakeMatchMedia(true);
    vi.stubGlobal('matchMedia', media.matchMedia);

    const service = create();

    expect(service.preference()).toBe('system');
    expect(service.resolved()).toBe('dark');
    expect(root.hasAttribute('data-theme')).toBe(false);

    media.change(false);
    expect(service.resolved()).toBe('light');
  });

  it('pins and persists a chosen scheme', () => {
    vi.stubGlobal('matchMedia', fakeMatchMedia(false).matchMedia);
    const service = create();

    service.setPreference('dark');
    TestBed.tick();
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(service.resolved()).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    service.setPreference('system');
    TestBed.tick();
    expect(root.hasAttribute('data-theme')).toBe(false);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
  });

  it('restores a stored choice and ignores unknown values', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    expect(create().preference()).toBe('light');
    expect(root.getAttribute('data-theme')).toBe('light');

    TestBed.resetTestingModule();
    localStorage.setItem(THEME_STORAGE_KEY, 'sepia');
    expect(create().preference()).toBe('system');
  });

  it('works without matchMedia or storage', () => {
    vi.stubGlobal('matchMedia', undefined);
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });

    const service = create();
    expect(service.preference()).toBe('system');
    expect(service.resolved()).toBe('light');
    service.setPreference('dark');
    expect(service.preference()).toBe('dark');

    getItem.mockRestore();
    setItem.mockRestore();
  });

  it('stops listening to the system scheme when destroyed', () => {
    const media = fakeMatchMedia(false);
    vi.stubGlobal('matchMedia', media.matchMedia);
    create();
    expect(media.listeners.size).toBe(1);

    TestBed.resetTestingModule();

    expect(media.listeners.size).toBe(0);
  });
});
