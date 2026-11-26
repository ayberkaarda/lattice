import { InteractivityChecker } from '@angular/cdk/a11y';
import { DialogRef } from '@angular/cdk/dialog';
import { Component, inject, Injectable } from '@angular/core';
import { type ComponentFixture } from '@angular/core/testing';
import { fireEvent, render, screen } from '@testing-library/angular';

import { Button } from '../button/button';
import { DialogFrame } from './dialog';
import { DialogActions } from './dialog-actions';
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
    expect(screen.getByText('Collaborators see the new name.')).toBeTruthy();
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
