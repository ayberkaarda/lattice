import { InteractivityChecker } from '@angular/cdk/a11y';
import { DialogRef } from '@angular/cdk/dialog';
import { Component, inject, Injectable, signal } from '@angular/core';
import { type ComponentFixture } from '@angular/core/testing';
import { fireEvent, render, screen } from '@testing-library/angular';

import { Button } from '../button/button';
import { DialogFrame } from './dialog';
import { DialogActions } from './dialog-actions';
import { DialogDescription } from './dialog-description';
import { type DialogOptions, DialogService } from './dialog.service';

// Spec files share one jsdom and one clock (the runner is not isolated): never inherit a fake
// clock from an earlier file, or Angular's scheduler and whenStable() stall.
beforeEach(() => {
  vi.useRealTimers();
});

/** jsdom has no layout, so every element would count as invisible and untabbable. */
@Injectable()
class LayoutFreeChecker extends InteractivityChecker {
  override isVisible(): boolean {
    return true;
  }
}

@Component({
  imports: [Button, DialogActions, DialogFrame],
  template: `
    <app-dialog title="Rename map" description="Collaborators see the new name.">
      <input aria-label="Name" />
      <div appDialogActions>
        <button appButton (click)="ref.close('cancel')">Cancel</button>
        <button appButton [variant]="'primary'" (click)="ref.close('save')">Save</button>
      </div>
    </app-dialog>
  `,
})
class RenameDialog {
  protected readonly ref = inject<DialogRef<string>>(DialogRef);
}

@Component({
  imports: [DialogFrame],
  template: `<app-dialog title="Focus me"
    ><input aria-label="Initial" cdkFocusInitial
  /></app-dialog>`,
})
class InitialFocusDialog {}

/** A dialog whose work is running, with a description in its body. */
@Component({
  imports: [Button, DialogActions, DialogDescription, DialogFrame],
  template: `
    <app-dialog title="Publish map" [busy]="busy()">
      <p appDialogDescription>Everyone with the link can read it.</p>
      <div appDialogActions>
        <button appButton (click)="ref.close('done')">Done</button>
      </div>
    </app-dialog>
  `,
})
class BusyDialog {
  static readonly busy = signal(true);
  protected readonly busy = BusyDialog.busy;
  protected readonly ref = inject<DialogRef<string>>(DialogRef);
}

@Component({
  template: `
    <button type="button" (click)="open()">Open</button>
    <button type="button" (click)="ask()">Ask</button>
  `,
})
class Host {
  readonly dialogs = inject(DialogService);
  options: DialogOptions<unknown> = {};
  result: unknown = 'pending';
  answer: boolean | null = null;

  open(): void {
    const ref = this.dialogs.open<string>(RenameDialog, this.options);
    ref.closed.subscribe((value) => {
      this.result = value;
    });
  }

  ask(): void {
    void this.dialogs
      .confirm({ title: 'Delete 12 nodes?', message: 'This cannot be undone.', tone: 'danger' })
      .then((answer) => {
        this.answer = answer;
      });
  }
}

async function setup(options: DialogOptions<unknown> = {}) {
  const view = await render(Host, {
    providers: [{ provide: InteractivityChecker, useClass: LayoutFreeChecker }],
  });
  view.fixture.componentInstance.options = options;
  return view;
}

async function openFrom(fixture: ComponentFixture<Host>, name: string): Promise<HTMLElement> {
  const opener = screen.getByRole('button', { name });
  opener.focus();
  fireEvent.click(opener);
  await fixture.whenStable();
  return opener;
}

function escape(): void {
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
  });
}

describe('DialogService', () => {
  it('opens a labelled modal dialog and focuses the first tabbable element', async () => {
    const { fixture } = await setup();
    await openFrom(fixture, 'Open');

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const title = screen.getByRole('heading', { name: 'Rename map' });
    expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
    // The description is the dialog's accessible description.
    expect(dialog.getAttribute('aria-describedby')).toBe(
      screen.getByText('Collaborators see the new name.').id,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close dialog' }));
    expect(dialog.closest('.lt-dialog-pane')?.classList).toContain('lt-dialog-pane--md');
  });

  it('honours cdkFocusInitial', async () => {
    const view = await setup();
    view.fixture.componentInstance.dialogs.open(InitialFocusDialog, { size: 'sm' });
    await view.fixture.whenStable();

    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Initial' }));
  });

  it('traps focus inside the dialog', async () => {
    const { fixture } = await setup();
    await openFrom(fixture, 'Open');

    const dialog = screen.getByRole('dialog');
    const anchors = dialog.parentElement?.querySelectorAll<HTMLElement>('.cdk-focus-trap-anchor');
    expect(anchors?.length).toBe(2);
    const [start, end] = Array.from(anchors ?? []);

    end?.focus();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close dialog' }));
    start?.focus();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save' }));
  });

  it('closes on Escape and restores focus to the opener', async () => {
    const { fixture } = await setup();
    const opener = await openFrom(fixture, 'Open');

    escape();
    await fixture.whenStable();

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(fixture.componentInstance.result).toBeUndefined();
  });

  it('closes from the close button and from its own actions', async () => {
    const { fixture } = await setup();
    await openFrom(fixture, 'Open');
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    await fixture.whenStable();
    expect(screen.queryByRole('dialog')).toBeNull();

    await openFrom(fixture, 'Open');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await fixture.whenStable();
    expect(fixture.componentInstance.result).toBe('save');
  });

  it('keeps a non-dismissible dialog open on Escape and hides the close button', async () => {
    const { fixture } = await setup({ dismissible: false, size: 'lg' });
    await openFrom(fixture, 'Open');

    expect(screen.queryByRole('button', { name: 'Close dialog' })).toBeNull();
    escape();
    await fixture.whenStable();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }));

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await fixture.whenStable();
    expect(fixture.componentInstance.result).toBe('cancel');
  });
});

describe('A busy dialog', () => {
  async function openBusy(options: DialogOptions<unknown> = {}) {
    BusyDialog.busy.set(true);
    const view = await setup();
    const result = { value: 'pending' as unknown };
    view.fixture.componentInstance.dialogs
      .open<string>(BusyDialog, options)
      .closed.subscribe((value) => {
        result.value = value;
      });
    await view.fixture.whenStable();
    return { ...view, result };
  }

  /** Opens the busy dialog from a focused button, as a page would. */
  async function openFromButton(busy: boolean) {
    BusyDialog.busy.set(busy);
    const view = await setup();
    const opener = document.createElement('button');
    opener.textContent = 'Publish';
    document.body.append(opener);
    opener.focus();
    const result = { value: 'pending' as unknown };
    view.fixture.componentInstance.dialogs.open<string>(BusyDialog).closed.subscribe((value) => {
      result.value = value;
    });
    await view.fixture.whenStable();
    return { ...view, opener, result };
  }

  function backdrop(): HTMLElement {
    const element = document.querySelector<HTMLElement>('.lt-dialog-backdrop');
    if (element === null) {
      throw new Error('No dialog backdrop');
    }
    return element;
  }

  it('closes from the backdrop while idle and returns focus to the opener', async () => {
    const { fixture, opener, result } = await openFromButton(false);
    fireEvent.click(backdrop());
    await fixture.whenStable();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(result.value).toBeUndefined();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('ignores the close button, Escape and the backdrop only while busy', async () => {
    const { fixture, opener, result } = await openFromButton(false);
    const close = screen.getByRole<HTMLButtonElement>('button', { name: 'Close dialog' });
    expect(close.disabled).toBe(false);

    BusyDialog.busy.set(true);
    await fixture.whenStable();
    expect(close.disabled).toBe(true);
    fireEvent.click(close);
    escape();
    fireEvent.click(backdrop());
    await fixture.whenStable();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(result.value).toBe('pending');

    BusyDialog.busy.set(false);
    await fixture.whenStable();
    expect(close.disabled).toBe(false);
    fireEvent.click(backdrop());
    await fixture.whenStable();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(result.value).toBeUndefined();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('closes on Escape once the work that started busy has ended', async () => {
    const { fixture, opener, result } = await openFromButton(true);
    escape();
    await fixture.whenStable();
    expect(screen.getByRole('dialog')).toBeTruthy();

    BusyDialog.busy.set(false);
    await fixture.whenStable();
    escape();
    await fixture.whenStable();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(result.value).toBeUndefined();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('stays non-dismissible after the work ends when it was opened that way', async () => {
    const { fixture } = await openBusy({ dismissible: false });
    BusyDialog.busy.set(false);
    await fixture.whenStable();
    escape();
    await fixture.whenStable();
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await fixture.whenStable();
  });

  it('is described by the element marked appDialogDescription', async () => {
    await openBusy();
    const dialog = screen.getByRole('dialog');
    const described = document.getElementById(dialog.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toBe('Everyone with the link can read it.');
  });
});

describe('DialogService.confirm', () => {
  it('starts on the safe choice and resolves false on cancel', async () => {
    const { fixture } = await setup();
    await openFrom(fixture, 'Ask');

    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(document.activeElement).toBe(cancel);
    expect(screen.getByRole('button', { name: 'Confirm' }).dataset['variant']).toBe('danger');
    expect(screen.getByRole('dialog').getAttribute('aria-labelledby')).toBe(
      screen.getByRole('heading', { name: 'Delete 12 nodes?' }).id,
    );

    fireEvent.click(cancel);
    await vi.waitFor(() => {
      expect(fixture.componentInstance.answer).toBe(false);
    });
  });

  it('resolves true on confirm and false when dismissed', async () => {
    const { fixture } = await setup();
    await openFrom(fixture, 'Ask');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await vi.waitFor(() => {
      expect(fixture.componentInstance.answer).toBe(true);
    });

    await openFrom(fixture, 'Ask');
    escape();
    await vi.waitFor(() => {
      expect(fixture.componentInstance.answer).toBe(false);
    });
  });
});

describe('DialogFrame outside the service', () => {
  it('renders a titled frame without a close button', async () => {
    await render(`<app-dialog title="Inline"><p>Body</p></app-dialog>`, {
      imports: [DialogFrame],
    });

    const heading = screen.getByRole('heading', { name: 'Inline' });
    expect(heading.id).toMatch(/^lt-dialog-title-\d+$/u);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Body')).toBeTruthy();
  });
});
