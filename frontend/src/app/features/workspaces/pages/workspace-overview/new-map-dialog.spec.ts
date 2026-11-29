import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { fireEvent, render, screen } from '@testing-library/angular';

import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { DIALOG_CONTEXT } from '../../../../shared/ui';
import { mapSummary } from '../../../map-editor/testing/editor-fixtures';
import { API, fail } from '../../testing/workspace-testing';
import { MAP_TITLE_MAX, mapTitleProblem, NewMapDialog } from './new-map-dialog';

async function setup() {
  const close = vi.fn();
  const view = await render(NewMapDialog, {
    providers: [
      ...provideApiTesting(),
      { provide: DIALOG_DATA, useValue: { slug: 'research-lab' } },
      { provide: DialogRef, useValue: { close } },
      { provide: DIALOG_CONTEXT, useValue: { titleId: 'title-1', dismissible: true } },
    ],
  });
  return { ...view, close, backend: TestBed.inject(HttpTestingController) };
}

function type(value: string): void {
  fireEvent.input(screen.getByRole('textbox', { name: 'Title' }), { target: { value } });
}

async function submit(fixture: { whenStable(): Promise<unknown> }): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: 'Create map' }));
  await settle();
  await fixture.whenStable();
}

describe('mapTitleProblem', () => {
  it('requires a title within the server limit', () => {
    expect(mapTitleProblem('  ')).toBe('Give the map a title.');
    expect(mapTitleProblem('x'.repeat(MAP_TITLE_MAX + 1))).toBe('Use at most 200 characters.');
    expect(mapTitleProblem(' Roadmap ')).toBeNull();
  });
});

describe('NewMapDialog', () => {
  it('checks the title before sending', async () => {
    const { fixture, backend, close } = await setup();
    await submit(fixture);
    expect(screen.getByText('Give the map a title.')).toBeTruthy();
    backend.verify();
    expect(close).not.toHaveBeenCalled();
  });

  it('creates the map and closes with it', async () => {
    const { fixture, backend, close } = await setup();
    type('  Roadmap  ');
    await submit(fixture);
    const request = backend.expectOne(`${API}/workspaces/research-lab/maps/`);
    expect(request.request.body).toEqual({ title: 'Roadmap' });
    request.flush(mapSummary());
    await settle();
    expect(close).toHaveBeenCalledWith(mapSummary());
  });

  it('shows field and form errors from the server', async () => {
    const { fixture, backend, close } = await setup();
    type('Roadmap');
    await submit(fixture);
    fail(backend.expectOne(`${API}/workspaces/research-lab/maps/`), 'INVALID_PAYLOAD', 400, {
      errors: { title: ['Not allowed.'] },
    });
    await settle();
    await fixture.whenStable();
    expect(screen.getByText('This title cannot be used.')).toBeTruthy();

    type('Roadmap 2');
    await submit(fixture);
    fail(backend.expectOne(`${API}/workspaces/research-lab/maps/`), 'FORBIDDEN', 403);
    await settle();
    await fixture.whenStable();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(close).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(close).toHaveBeenCalledWith();
  });
});
