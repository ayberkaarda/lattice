import { InteractivityChecker } from '@angular/cdk/a11y';
import { Injectable } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { fireEvent, render, screen } from '@testing-library/angular';
import { firstValueFrom } from 'rxjs';

import { DialogService } from '../../../../shared/ui';
import { DeleteWorkspaceDialog, type DeleteWorkspaceDialogData } from './delete-workspace-dialog';

/** jsdom has no layout, so every element would count as invisible and untabbable. */
@Injectable()
class LayoutFreeChecker extends InteractivityChecker {
  override isVisible(): boolean {
    return true;
  }
}

async function open(name = 'Research Lab') {
  await render('', {
    providers: [{ provide: InteractivityChecker, useClass: LayoutFreeChecker }],
  });
  const ref = TestBed.inject(DialogService).open<
    boolean,
    DeleteWorkspaceDialogData,
    DeleteWorkspaceDialog
  >(DeleteWorkspaceDialog, { data: { name }, size: 'sm' });
  const closed = firstValueFrom(ref.closed);
  await new Promise((resolve) => setTimeout(resolve));
  return { ref, closed };
}

function confirmButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: 'Delete workspace' });
}

describe('DeleteWorkspaceDialog', () => {
  it('starts in the name box with the delete button disabled', async () => {
    await open();
    expect(screen.getByRole('dialog', { name: 'Delete Research Lab?' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText('Workspace name'));
    expect(confirmButton().disabled).toBe(true);
  });

  it('enables deleting only for the exact name and closes with true', async () => {
    const { closed } = await open();
    const input = screen.getByLabelText('Workspace name');
    fireEvent.input(input, { target: { value: 'research lab' } });
    await new Promise((resolve) => setTimeout(resolve));
    expect(confirmButton().disabled).toBe(true);
    // Submitting with Enter does nothing until the name matches.
    fireEvent.submit(input.closest('form') ?? document.body);

    fireEvent.input(input, { target: { value: ' Research Lab ' } });
    await new Promise((resolve) => setTimeout(resolve));
    expect(confirmButton().disabled).toBe(false);
    fireEvent.submit(input.closest('form') ?? document.body);
    expect(await closed).toBe(true);
  });

  it('closes with false from Cancel', async () => {
    const { closed } = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await closed).toBe(false);
  });
});
