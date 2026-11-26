import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { fireEvent, render, screen } from '@testing-library/angular';

import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { ToastService } from '../../../../shared/ui';
import { FakeToasts, expectCall, fail, workspace } from '../../testing/workspace-testing';
import { WorkspaceCreate } from './workspace-create';

interface Stable {
  whenStable(): Promise<unknown>;
}

async function flush(fixture: Stable): Promise<void> {
  await settle();
  await fixture.whenStable();
  await settle();
}

async function setup() {
  const toasts = new FakeToasts();
  const view = await render(WorkspaceCreate, {
    providers: [
      ...provideApiTesting(),
      provideRouter([]),
      { provide: ToastService, useValue: toasts },
    ],
  });
  await view.fixture.whenStable();
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  return { ...view, backend: TestBed.inject(HttpTestingController), toasts, navigate };
}

function nameInput(): HTMLInputElement {
  return screen.getByLabelText('Name');
}

function submitName(value: string): void {
  fireEvent.input(nameInput(), { target: { value } });
  fireEvent.submit(nameInput().closest('form') ?? document.body);
}

describe('WorkspaceCreate', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('starts in the name field', async () => {
    await setup();
    expect(document.activeElement).toBe(nameInput());
    expect(screen.getByRole('link', { name: 'Cancel' }).getAttribute('href')).toBe('/workspaces');
  });

  it('validates the name on submit and keeps focus there', async () => {
    const { fixture, backend } = await setup();
    submitName('');
    await flush(fixture);
    expect(screen.getByText('Enter a name for the workspace.')).toBeTruthy();
    expect(nameInput().getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(nameInput());

    submitName('x'.repeat(101));
    await flush(fixture);
    expect(screen.getByText('Use at most 100 characters.')).toBeTruthy();
    backend.expectNone(() => true);
  });

  it('creates the workspace and opens it', async () => {
    const { fixture, backend, toasts, navigate } = await setup();
    submitName('  Atlas  ');
    await flush(fixture);
    const request = expectCall(backend, 'POST', '/workspaces/');
    expect(request.request.body).toEqual({ name: 'Atlas' });
    request.flush(workspace({ name: 'Atlas', slug: 'atlas' }), {
      status: 201,
      statusText: 'Created',
    });
    await flush(fixture);
    expect(toasts.messages()).toEqual(['Workspace “Atlas” created.']);
    expect(navigate).toHaveBeenCalledWith(['/workspaces', 'atlas']);
  });

  it('shows a name the server rejects on the field until it is edited', async () => {
    const { fixture, backend } = await setup();
    submitName('Atlas');
    await flush(fixture);
    fail(expectCall(backend, 'POST', '/workspaces/'), 'INVALID_PAYLOAD', 422, {
      errors: { name: ['The name contains unsupported characters.'] },
    });
    await flush(fixture);
    expect(screen.getByText(/contains characters that cannot be used/)).toBeTruthy();
    expect(document.activeElement).toBe(nameInput());

    fireEvent.input(nameInput(), { target: { value: 'Atlas 2' } });
    await flush(fixture);
    expect(screen.queryByText(/contains characters that cannot be used/)).toBeNull();
  });

  it.each([
    ['EMAIL_NOT_VERIFIED', 403, 'Confirm your email address first.'],
    ['INTERNAL_ERROR', 500, 'Something went wrong on our side. Please try again.'],
  ] as const)('shows %s in a focused banner', async (reason, status, message) => {
    const { fixture, backend } = await setup();
    submitName('Atlas');
    await flush(fixture);
    fail(expectCall(backend, 'POST', '/workspaces/'), reason, status);
    await flush(fixture);
    const banner = screen.getByRole('alert');
    expect(banner.textContent).toContain(message);
    expect(document.activeElement).toBe(banner);
  });
});
