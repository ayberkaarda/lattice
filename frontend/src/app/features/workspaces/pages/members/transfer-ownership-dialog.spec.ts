import { InteractivityChecker } from '@angular/cdk/a11y';
import { Component, Injectable, inject } from '@angular/core';
import { type ComponentFixture } from '@angular/core/testing';
import { fireEvent, render, screen } from '@testing-library/angular';

import { ApiError } from '../../../../core/http/api-error';
import type { Reason, Role } from '../../../../core/http/api-schema';
import { DialogService } from '../../../../shared/ui';
import type { TransferOutcome } from '../../data/members.store';
import { member, superseded } from '../../testing/workspace-testing';
import {
  TransferOwnershipDialog,
  type TransferOwnershipDialogData,
} from './transfer-ownership-dialog';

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

type Transfer = TransferOwnershipDialogData['transfer'];

@Component({
  template: `<button type="button" (click)="open()">Transfer</button>`,
})
class Host {
  private readonly dialogs = inject(DialogService);
  transfer: Transfer = () => Promise.resolve(done());
  result: unknown = 'pending';

  open(): void {
    this.result = 'pending';
    const ref = this.dialogs.open<Role, TransferOwnershipDialogData, TransferOwnershipDialog>(
      TransferOwnershipDialog,
      {
        data: {
          member: member({ user_id: 'u-alan', display_name: 'Alan Turing', role: 'editor' }),
          workspaceName: 'Research Lab',
          transfer: (role) => this.transfer(role),
        },
        size: 'sm',
      },
    );
    ref.closed.subscribe((value) => {
      this.result = value;
    });
  }
}

async function tick(fixture: ComponentFixture<Host>): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve));
  await fixture.whenStable();
}

async function setup(transfer?: Transfer) {
  const view = await render(Host, {
    providers: [{ provide: InteractivityChecker, useClass: LayoutFreeChecker }],
  });
  const host = view.fixture.componentInstance;
  if (transfer !== undefined) {
    host.transfer = transfer;
  }
  const opener = screen.getByRole('button', { name: 'Transfer' });
  opener.focus();
  fireEvent.click(opener);
  await tick(view.fixture);
  return { ...view, host, opener };
}

function confirmButton(): HTMLElement {
  return screen.getByRole('button', { name: 'Transfer ownership' });
}

function closeButton(): HTMLButtonElement {
  return screen.getByRole<HTMLButtonElement>('button', { name: 'Close dialog' });
}

function escape(): void {
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
  });
}

function problem(reason: Reason, status: number, retryAfterSeconds: number | null = null) {
  return failed(new ApiError({ status, reason, title: reason, detail: '', retryAfterSeconds }));
}

function failed(error: ApiError): TransferOutcome {
  return { status: 'failed', error };
}

/** The server's answer: the recipient is an owner, the caller has `role`. */
function done(role: Role = 'editor'): TransferOutcome {
  return {
    status: 'done',
    owner: member({ user_id: 'u-alan', display_name: 'Alan Turing', role: 'owner' }),
    previousOwner: member({ role }),
  };
}

/** A transfer the test answers by hand. */
function pending(): { transfer: Transfer; answer: (outcome: TransferOutcome) => void } {
  let answer: (outcome: TransferOutcome) => void = () => undefined;
  const transfer = vi.fn(
    () =>
      new Promise<TransferOutcome>((resolve) => {
        answer = resolve;
      }),
  );
  return {
    transfer,
    answer: (outcome) => {
      answer(outcome);
    },
  };
}

describe('TransferOwnershipDialog', () => {
  it('names the recipient, explains the outcome and starts on the default role', async () => {
    await setup();
    const dialog = screen.getByRole('dialog', { name: 'Transfer ownership to Alan Turing?' });
    expect(dialog.textContent).toContain('Alan Turing becomes an owner of Research Lab');
    expect(dialog.textContent).toContain('You become an editor');
    // The consequence is the dialog's accessible description.
    const described = document.getElementById(dialog.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toContain('Alan Turing becomes an owner of Research Lab.');
    expect(described?.textContent).toContain('You become an editor');

    const group = screen.getByRole('group', { name: 'Your role after the transfer' });
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(2);
    expect(group.contains(radios[0] ?? null)).toBe(true);
    const editor = screen.getByRole<HTMLInputElement>('radio', { name: 'Editor' });
    expect(editor.checked).toBe(true);
    expect(document.activeElement).toBe(editor);
    expect(editor.getAttribute('aria-describedby')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(confirmButton().dataset['variant']).toBe('danger');
  });

  it('sends the chosen role and closes with the role the server confirmed', async () => {
    const transfer = vi.fn<Transfer>(() => Promise.resolve(done('viewer')));
    const { fixture, host } = await setup(transfer);
    fireEvent.click(screen.getByRole('radio', { name: 'Viewer' }));
    await tick(fixture);
    expect(screen.getByRole('dialog').textContent).toContain('You become a viewer');

    fireEvent.click(confirmButton());
    await tick(fixture);
    expect(transfer).toHaveBeenCalledWith('viewer');
    expect(host.result).toBe('viewer');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('closes without a result from Cancel and Escape and returns focus to the trigger', async () => {
    const transfer = vi.fn<Transfer>(() => Promise.resolve(done()));
    const { fixture, host, opener } = await setup(transfer);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await tick(fixture);
    expect(host.result).toBeUndefined();
    expect(document.activeElement).toBe(opener);

    fireEvent.click(opener);
    await tick(fixture);
    escape();
    await tick(fixture);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(host.result).toBeUndefined();
    expect(document.activeElement).toBe(opener);
    expect(transfer).not.toHaveBeenCalled();
  });

  it('announces progress, blocks a second submit and cannot be dismissed while busy', async () => {
    const { transfer, answer } = pending();
    const { fixture, host } = await setup(transfer);
    fireEvent.click(confirmButton());
    await tick(fixture);

    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
    expect(confirmButton().getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status').textContent).toContain('Transferring ownership');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);
    // The radios are disabled through their fieldset.
    expect(screen.getByRole('radio', { name: 'Viewer' }).matches(':disabled')).toBe(true);
    expect(closeButton().disabled).toBe(true);
    fireEvent.click(confirmButton());
    fireEvent.click(closeButton());
    escape();
    await tick(fixture);
    expect(transfer).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBeTruthy();

    answer(done());
    await tick(fixture);
    expect(host.result).toBe('editor');
  });

  it('shows a late failure in the dialog the close button could not close', async () => {
    const { transfer, answer } = pending();
    const { fixture, host } = await setup(transfer);
    fireEvent.click(confirmButton());
    await tick(fixture);
    fireEvent.click(closeButton());
    escape();
    await tick(fixture);

    answer(problem('SERVICE_UNAVAILABLE', 503));
    await tick(fixture);
    expect(screen.getByRole('alert').textContent).toContain('temporarily unavailable');
    expect(host.result).toBe('pending');
    // Once the request is over the dialog can be closed again.
    expect(closeButton().disabled).toBe(false);
    fireEvent.click(closeButton());
    await tick(fixture);
    expect(host.result).toBeUndefined();
  });

  it('explains a transfer that was not sent because another change is running', async () => {
    const transfer = vi
      .fn<Transfer>()
      .mockResolvedValueOnce({ status: 'busy' })
      .mockResolvedValueOnce(done());
    const { fixture, host } = await setup(transfer);
    fireEvent.click(confirmButton());
    await tick(fixture);
    expect(screen.getByRole('alert').textContent).toContain('still being saved');
    expect(host.result).toBe('pending');

    fireEvent.click(confirmButton());
    await tick(fixture);
    expect(host.result).toBe('editor');
  });

  it.each([
    ['FORBIDDEN', 403, 'You do not have permission to do this.'],
    ['NOT_FOUND', 404, 'We could not find what you were looking for.'],
    ['INACTIVE_USER', 409, 'This account has been deactivated'],
    ['INVALID_PAYLOAD', 422, 'Some of the values are not valid'],
    ['RATE_LIMITED', 429, 'Too many attempts. Wait a moment'],
    ['SERVICE_UNAVAILABLE', 503, 'Lattice is temporarily unavailable'],
  ] as const)(
    'shows %s in the dialog and lets the owner try again',
    async (reason, status, text) => {
      const transfer = vi
        .fn<Transfer>()
        .mockResolvedValueOnce(problem(reason, status))
        .mockResolvedValueOnce(done());
      const { fixture, host } = await setup(transfer);
      fireEvent.click(confirmButton());
      await tick(fixture);

      expect(screen.getByRole('alert').textContent).toContain(text);
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(host.result).toBe('pending');
      expect(confirmButton().getAttribute('aria-disabled')).toBeNull();

      fireEvent.click(confirmButton());
      await tick(fixture);
      expect(host.result).toBe('editor');
    },
  );

  it('says how long to wait when the server sent Retry-After', async () => {
    const { fixture } = await setup(() => Promise.resolve(problem('RATE_LIMITED', 429, 30)));
    fireEvent.click(confirmButton());
    await tick(fixture);
    expect(screen.getByRole('alert').textContent).toContain('Try again in 30 seconds.');
  });

  it('clears the error when another role is chosen', async () => {
    const { fixture } = await setup(() => Promise.resolve(problem('FORBIDDEN', 403)));
    fireEvent.click(confirmButton());
    await tick(fixture);
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Viewer' }));
    await tick(fixture);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('closes quietly when the session changed meanwhile', async () => {
    const { fixture, host } = await setup(() => Promise.resolve(failed(superseded())));
    fireEvent.click(confirmButton());
    await tick(fixture);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(host.result).toBeUndefined();
  });
});
