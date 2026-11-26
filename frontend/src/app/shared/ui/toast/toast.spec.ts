import { ApplicationRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { fireEvent, screen, within } from '@testing-library/dom';

import { MAX_TOASTS, ToastService } from './toast.service';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

function setup(): { service: ToastService; flush: () => Promise<void> } {
  TestBed.configureTestingModule({});
  const service = TestBed.inject(ToastService);
  const appRef = TestBed.inject(ApplicationRef);
  return {
    service,
    flush: async () => {
      appRef.tick();
      await appRef.whenStable();
    },
  };
}

function region(): HTMLElement {
  const host = document.querySelector<HTMLElement>('app-toaster');
  if (!host) {
    throw new Error('toaster missing');
  }
  return host;
}

describe('ToastService', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('creates one polite live region on first use and renders toasts', async () => {
    const { service, flush } = setup();
    expect(document.querySelector('app-toaster')).toBeNull();

    service.show({ message: 'Map shared.', tone: 'success' });
    service.show({ message: 'Saved.' });
    await flush();

    expect(document.querySelectorAll('app-toaster')).toHaveLength(1);
    expect(region().getAttribute('aria-live')).toBe('polite');
    expect(within(region()).getByText('Map shared.')).toBeTruthy();
    expect(service.toasts().map((toast) => toast.tone)).toEqual(['success', 'info']);
  });

  it('announces errors assertively and keeps them until dismissed', async () => {
    vi.useFakeTimers();
    const { service, flush } = setup();

    const id = service.show({ message: 'Connection lost.', tone: 'error' });
    await flush();
    expect(within(region()).getByRole('alert').textContent).toContain('Connection lost.');

    vi.advanceTimersByTime(60_000);
    expect(service.toasts()).toHaveLength(1);

    fireEvent.click(within(region()).getByRole('button', { name: 'Dismiss notification' }));
    expect(service.toasts().find((toast) => toast.id === id)).toBeUndefined();
  });

  it('dismisses itself after its duration', () => {
    vi.useFakeTimers();
    const { service } = setup();

    service.show({ message: 'Saved.' });
    service.show({ message: 'Moved.', duration: 1000 });
    service.show({ message: 'Deleted.', action: () => undefined, actionLabel: 'Undo' });

    vi.advanceTimersByTime(1000);
    expect(service.toasts().map((toast) => toast.message)).toEqual(['Saved.', 'Deleted.']);
    vi.advanceTimersByTime(4000);
    expect(service.toasts().map((toast) => toast.message)).toEqual(['Deleted.']);
    vi.advanceTimersByTime(3000);
    expect(service.toasts()).toEqual([]);
  });

  it('runs the action once and dismisses the toast', async () => {
    const { service, flush } = setup();
    const undo = vi.fn();

    service.show({ message: 'Node deleted.', actionLabel: 'Undo', action: undo });
    service.show({ message: 'No action label.', action: undo });
    await flush();
    fireEvent.click(within(region()).getByRole('button', { name: 'Undo' }));

    expect(undo).toHaveBeenCalledTimes(1);
    expect(service.toasts().map((toast) => toast.message)).toEqual(['No action label.']);
    expect(service.toasts()[0]?.actionLabel).toBeNull();
  });

  it('keeps at most a few toasts, dropping the oldest', () => {
    const { service } = setup();

    for (let index = 0; index < MAX_TOASTS + 2; index += 1) {
      service.show({ message: `Toast ${String(index)}`, duration: null });
    }

    expect(service.toasts().map((toast) => toast.message)).toEqual([
      'Toast 2',
      'Toast 3',
      'Toast 4',
    ]);
  });

  it('pauses while hovered or focused and resumes with the remaining time', async () => {
    vi.useFakeTimers();
    const { service, flush } = setup();
    service.show({ message: 'Saved.', duration: 1000 });
    await flush();
    const host = region();

    vi.advanceTimersByTime(600);
    fireEvent.mouseEnter(host);
    vi.advanceTimersByTime(5000);
    expect(service.toasts()).toHaveLength(1);

    const dismiss = within(host).getByRole('button', { name: 'Dismiss notification' });
    fireEvent.focusIn(dismiss);
    fireEvent.mouseLeave(host);
    vi.advanceTimersByTime(5000);
    expect(service.toasts()).toHaveLength(1);

    fireEvent.focusOut(dismiss, { relatedTarget: document.body });
    vi.advanceTimersByTime(399);
    expect(service.toasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(service.toasts()).toEqual([]);
  });

  it('starts paused toasts only after resuming', () => {
    vi.useFakeTimers();
    const { service } = setup();
    service.pause();
    service.pause();

    service.show({ message: 'Later.', duration: 500 });
    vi.advanceTimersByTime(1000);
    expect(service.toasts()).toHaveLength(1);

    service.resume();
    service.resume();
    vi.advanceTimersByTime(500);
    expect(service.toasts()).toEqual([]);
  });

  it('removes its region when the application is torn down', async () => {
    const { service, flush } = setup();
    service.show({ message: 'Bye.', duration: 1000 });
    await flush();
    expect(document.querySelector('app-toaster')).not.toBeNull();

    TestBed.resetTestingModule();

    expect(document.querySelector('app-toaster')).toBeNull();
    expect(screen.queryByText('Bye.')).toBeNull();
  });
});
