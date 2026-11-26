import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { fireEvent, render, screen, within } from '@testing-library/angular';

import type { Workspace } from '../../../../core/http/api-schema';
import { provideApiTesting, settle } from '../../../../core/testing/http-testing';
import { expectCall, fail, page, workspace } from '../../testing/workspace-testing';
import { WorkspaceList } from './workspace-list';

interface Stable {
  whenStable(): Promise<unknown>;
}

async function flush(fixture: Stable): Promise<void> {
  await settle();
  await fixture.whenStable();
  await settle();
}

const LAB = workspace();
const ATLAS = workspace({ id: 'w2', slug: 'atlas', name: 'Atlas', role: 'viewer' });

async function setup(items: Workspace[] = [LAB, ATLAS], next: string | null = null) {
  const view = await render(WorkspaceList, {
    providers: [...provideApiTesting(), provideRouter([])],
  });
  const backend = TestBed.inject(HttpTestingController);
  expect(screen.getByText('Loading workspaces…')).toBeTruthy();
  expectCall(backend, 'GET', '/workspaces/').flush(page(items, next));
  await flush(view.fixture);
  return { ...view, backend };
}

describe('WorkspaceList', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
  });

  it('links each workspace with the caller role', async () => {
    await setup();
    const link = screen.getByRole('link', { name: /Research Lab/ });
    expect(link.getAttribute('href')).toBe('/workspaces/research-lab');
    expect(link.textContent).toContain('Owner');
    expect(screen.getByRole('link', { name: /Atlas/ }).textContent).toContain('Viewer');
    expect(screen.getByRole('link', { name: 'New workspace' }).getAttribute('href')).toBe(
      '/workspaces/new',
    );
    expect(screen.getByText('Showing all 2 workspaces.')).toBeTruthy();
  });

  it('shows the empty state with one way to create a workspace', async () => {
    const { container } = await setup([]);
    expect(screen.getByText('No workspaces yet')).toBeTruthy();
    expect(within(container).getAllByRole('link', { name: /workspace/i })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Create a workspace' }).getAttribute('href')).toBe(
      '/workspaces/new',
    );
    expect(screen.queryByLabelText('Sort by')).toBeNull();
  });

  it('shows an error with a retry', async () => {
    const view = await render(WorkspaceList, {
      providers: [...provideApiTesting(), provideRouter([])],
    });
    const backend = TestBed.inject(HttpTestingController);
    fail(expectCall(backend, 'GET', '/workspaces/'), 'INTERNAL_ERROR', 500);
    await flush(view.fixture);
    expect(screen.getByRole('alert').textContent).toContain('We could not load your workspaces');

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expectCall(backend, 'GET', '/workspaces/').flush(page([LAB]));
    await flush(view.fixture);
    expect(screen.getByRole('link', { name: /Research Lab/ })).toBeTruthy();
  });

  it('sorts through the server', async () => {
    const { fixture, backend } = await setup();
    const select = screen.getByLabelText('Sort by');
    fireEvent.change(select, { target: { value: 'name' } });
    const request = expectCall(backend, 'GET', '/workspaces/');
    expect(request.request.params.get('ordering')).toBe('name');
    request.flush(page([ATLAS, LAB]));
    await flush(fixture);
    const links = screen.getAllByRole('link', { name: /Atlas|Research Lab/ });
    expect(links.map((link) => link.textContent.includes('Atlas'))).toEqual([true, false]);

    fireEvent.change(select, { target: { value: 'bogus' } });
    backend.expectNone(() => true);
  });

  it('loads more and moves focus to the first new workspace', async () => {
    const { fixture, backend } = await setup([LAB], 'c2');
    expect(screen.getByText('Showing the first 1 workspaces.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load more workspaces' }));
    const request = expectCall(backend, 'GET', '/workspaces/');
    expect(request.request.params.get('cursor')).toBe('c2');
    request.flush(page([ATLAS]));
    await flush(fixture);
    expect(document.activeElement).toBe(screen.getByRole('link', { name: /Atlas/ }));
    expect(screen.queryByRole('button', { name: 'Load more workspaces' })).toBeNull();
  });

  it('keeps the list and offers the button again when loading more fails', async () => {
    const { fixture, backend } = await setup([LAB], 'c2');
    fireEvent.click(screen.getByRole('button', { name: 'Load more workspaces' }));
    fail(expectCall(backend, 'GET', '/workspaces/'), 'INTERNAL_ERROR', 500);
    await flush(fixture);
    expect(screen.getByRole('alert').textContent).toContain('Something went wrong');
    expect(screen.getByRole('link', { name: /Research Lab/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Load more workspaces' })).toBeTruthy();
  });

  it('moves focus to the list heading when the last page adds nothing', async () => {
    const { fixture, backend } = await setup([LAB], 'c2');
    fireEvent.click(screen.getByRole('button', { name: 'Load more workspaces' }));
    expectCall(backend, 'GET', '/workspaces/').flush(page([]));
    await flush(fixture);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Your workspaces' }));
  });
});
