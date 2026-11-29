import type { ToastOptions } from '../../../shared/ui';
import type { QueueEvent } from '../store/ops-queue';
import type { ConnectionState } from '../store/ports';

/** User-facing text for the editor's connection and sync states. */

export type BannerTone = 'note' | 'warning' | 'danger';

export interface Banner {
  readonly kind: 'offline' | 'reconnecting' | 'archived' | 'forbidden' | 'signed-out' | 'closed';
  readonly tone: BannerTone;
  readonly message: string;
}

export interface ConnectionView {
  readonly state: ConnectionState;
  readonly closeCode: number | null;
  readonly online: boolean;
  readonly pending: number;
}

function waiting(pending: number): string {
  if (pending === 0) {
    return '';
  }
  return pending === 1
    ? $localize`:@@mapEditor.banner.waitingOne: 1 change is kept and will sync.`
    : $localize`:@@mapEditor.banner.waitingMany: ${pending}:count: changes are kept and will sync.`;
}

/** The banner shown under the editor header for a connection problem, or null when healthy. */
export function bannerFor(view: ConnectionView): Banner | null {
  if (view.state === 'closed') {
    switch (view.closeCode) {
      case 4410:
        return {
          kind: 'archived',
          tone: 'note',
          message: $localize`:@@mapEditor.banner.archived:This map was archived. It is read-only now.`,
        };
      case 4403:
        return {
          kind: 'forbidden',
          tone: 'danger',
          message: $localize`:@@mapEditor.banner.forbidden:You no longer have access to this map.`,
        };
      case 4401:
        return {
          kind: 'signed-out',
          tone: 'danger',
          message: $localize`:@@mapEditor.banner.signedOut:Your session ended. Sign in again to keep editing.`,
        };
      default:
        return {
          kind: 'closed',
          tone: 'danger',
          message: $localize`:@@mapEditor.banner.closed:The live connection closed. Reload the page to continue.`,
        };
    }
  }
  if (!view.online) {
    return {
      kind: 'offline',
      tone: 'warning',
      message: $localize`:@@mapEditor.banner.offline:You are offline.` + waiting(view.pending),
    };
  }
  if (view.state === 'reconnecting') {
    return {
      kind: 'reconnecting',
      tone: 'warning',
      message: $localize`:@@mapEditor.banner.reconnecting:Reconnecting…` + waiting(view.pending),
    };
  }
  return null;
}

/** Short sync status next to the map title. */
export type SyncStatus = 'saved' | 'saving' | 'waiting' | 'view-only';

export function syncStatusFor(view: ConnectionView, canEdit: boolean): SyncStatus {
  if (!canEdit && view.pending === 0) {
    return 'view-only';
  }
  if (view.pending === 0) {
    return 'saved';
  }
  return view.state === 'open' && view.online ? 'saving' : 'waiting';
}

export const SYNC_LABELS: Readonly<Record<SyncStatus, string>> = {
  saved: $localize`:@@mapEditor.sync.saved:All changes saved`,
  saving: $localize`:@@mapEditor.sync.saving:Saving…`,
  waiting: $localize`:@@mapEditor.sync.waiting:Changes waiting to sync`,
  'view-only': $localize`:@@mapEditor.sync.viewOnly:View only`,
};

const REJECTIONS: Readonly<Partial<Record<string, string>>> = {
  LIMIT_EXCEEDED: $localize`:@@mapEditor.toast.limit:This map has reached a size limit, so the change was not saved.`,
  FORBIDDEN: $localize`:@@mapEditor.toast.forbidden:You can no longer edit this map.`,
  MAP_ARCHIVED: $localize`:@@mapEditor.toast.archived:This map was archived, so the change was not saved.`,
  RATE_LIMITED: $localize`:@@mapEditor.toast.rateLimited:Too many changes at once. Slow down a little.`,
  SUBTREE_CHANGED: $localize`:@@mapEditor.toast.subtreeChanged:Someone changed that branch meanwhile, so it was not deleted. Check it and delete again.`,
};

/**
 * The toast for a store event, or null for events shown elsewhere (writes-blocked has a banner).
 * `retry` reloads the map for failures the user can retry.
 */
export function toastFor(event: QueueEvent, retry: () => void): ToastOptions | null {
  switch (event.type) {
    case 'dropped':
      return {
        tone: 'info',
        message: $localize`:@@mapEditor.toast.dropped:A change was discarded because someone else changed that part of the map first.`,
      };
    case 'rejected':
      return {
        tone: 'error',
        message:
          REJECTIONS[event.reason] ??
          $localize`:@@mapEditor.toast.rejected:A change could not be saved. The map shows the latest version.`,
      };
    case 'resync':
      return {
        tone: 'info',
        message: $localize`:@@mapEditor.toast.resync:The map was reloaded to catch up with recent changes.`,
      };
    case 'catch-up-failed':
    case 'snapshot-failed':
      return {
        tone: 'error',
        message: $localize`:@@mapEditor.toast.loadFailed:The latest changes could not be loaded.`,
        actionLabel: $localize`:@@mapEditor.toast.retry:Try again`,
        action: retry,
      };
    case 'writes-blocked':
      return null;
  }
}

/** Toast for an undo or redo whose outcome stayed unknown (the store retries it next time). */
export function undoUnresolvedToast(action: 'undo' | 'redo'): ToastOptions {
  return {
    tone: 'error',
    message:
      action === 'undo'
        ? $localize`:@@mapEditor.toast.undoUnresolved:Your undo could not be confirmed. It will be tried again the next time you undo or redo.`
        : $localize`:@@mapEditor.toast.redoUnresolved:Your redo could not be confirmed. It will be tried again the next time you undo or redo.`,
  };
}
