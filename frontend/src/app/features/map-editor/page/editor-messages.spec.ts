import {
  bannerFor,
  type ConnectionView,
  SYNC_LABELS,
  syncStatusFor,
  toastFor,
} from './editor-messages';

function view(overrides: Partial<ConnectionView> = {}): ConnectionView {
  return { state: 'open', closeCode: null, online: true, pending: 0, ...overrides };
}

describe('connection banner', () => {
  it('is quiet while the connection is healthy', () => {
    expect(bannerFor(view())).toBeNull();
    expect(bannerFor(view({ state: 'connecting' }))).toBeNull();
  });

  it('explains closes by their code', () => {
    expect(bannerFor(view({ state: 'closed', closeCode: 4410 }))?.kind).toBe('archived');
    expect(bannerFor(view({ state: 'closed', closeCode: 4403 }))?.kind).toBe('forbidden');
    expect(bannerFor(view({ state: 'closed', closeCode: 4401 }))?.kind).toBe('signed-out');
    expect(bannerFor(view({ state: 'closed', closeCode: 1011 }))).toMatchObject({
      kind: 'closed',
      tone: 'danger',
    });
  });

  it('says offline before reconnecting and counts the changes kept', () => {
    expect(bannerFor(view({ online: false, state: 'reconnecting' }))?.message).toBe(
      'You are offline.',
    );
    expect(bannerFor(view({ online: false, pending: 1 }))?.message).toBe(
      'You are offline. 1 change is kept and will sync.',
    );
    expect(bannerFor(view({ state: 'reconnecting', pending: 3 }))).toEqual({
      kind: 'reconnecting',
      tone: 'warning',
      message: 'Reconnecting… 3 changes are kept and will sync.',
    });
  });
});

describe('sync status', () => {
  it('follows pending changes, the connection and the role', () => {
    expect(syncStatusFor(view(), true)).toBe('saved');
    expect(syncStatusFor(view({ pending: 2 }), true)).toBe('saving');
    expect(syncStatusFor(view({ pending: 2, state: 'reconnecting' }), true)).toBe('waiting');
    expect(syncStatusFor(view({ pending: 2, online: false }), true)).toBe('waiting');
    expect(syncStatusFor(view(), false)).toBe('view-only');
    expect(syncStatusFor(view({ pending: 1 }), false)).toBe('saving');
    expect(SYNC_LABELS.saved).toBe('All changes saved');
  });
});

describe('store event toasts', () => {
  const intent = {
    kind: 'node.delete',
    payload: { node_id: 'n' },
  } as const;

  it('maps each event to a toast, or to nothing', () => {
    const retry = vi.fn();
    expect(
      toastFor(
        { type: 'dropped', clientSeq: 1, intent: intent as never, reason: 'NODE_MISSING' },
        retry,
      )?.tone,
    ).toBe('info');
    const rejected = (reason: string) =>
      toastFor(
        {
          type: 'rejected',
          clientSeq: 1,
          intent: intent as never,
          reason: reason as never,
          detail: '',
          current: null,
          limit: null,
          maximum: null,
        },
        retry,
      );
    expect(rejected('LIMIT_EXCEEDED')?.message).toContain('size limit');
    expect(rejected('CYCLE')?.message).toBe(
      'A change could not be saved. The map shows the latest version.',
    );
    expect(toastFor({ type: 'resync', cause: 'STALE_MAP' }, retry)?.tone).toBe('info');
    expect(toastFor({ type: 'writes-blocked', reason: 'FORBIDDEN' }, retry)).toBeNull();

    const failed = toastFor({ type: 'catch-up-failed', error: null }, retry);
    expect(failed?.tone).toBe('error');
    failed?.action?.();
    expect(retry).toHaveBeenCalledTimes(1);
    expect(toastFor({ type: 'snapshot-failed', error: null }, retry)?.actionLabel).toBe(
      'Try again',
    );
  });
});
