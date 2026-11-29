import { TestBed } from '@angular/core/testing';

import { browserScheduler, MAP_SCHEDULER, reasonOf } from './ports';

describe('ports', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('provides the browser scheduler by default', () => {
    expect(TestBed.inject(MAP_SCHEDULER)).toBe(browserScheduler);
  });

  it('runs and cancels timers with the browser clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1234);
    expect(browserScheduler.now()).toBe(1234);
    const ran: string[] = [];
    browserScheduler.setTimeout(() => ran.push('kept'), 10);
    const cancelled = browserScheduler.setTimeout(() => ran.push('cancelled'), 10);
    browserScheduler.clearTimeout(cancelled);
    vi.advanceTimersByTime(10);
    expect(ran).toEqual(['kept']);
  });

  it('reads the reason of thrown errors', () => {
    expect(reasonOf(Object.assign(new Error('x'), { reason: 'STALE_MAP' }))).toBe('STALE_MAP');
    expect(reasonOf({ reason: 42 })).toBeNull();
    expect(reasonOf(new Error('plain'))).toBeNull();
    expect(reasonOf(null)).toBeNull();
    expect(reasonOf('STALE_MAP')).toBeNull();
  });
});
