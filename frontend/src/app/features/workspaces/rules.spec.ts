import { LOCALE_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { ApiError } from '../../core/http/api-error';
import { errorMessage, hasFieldError, isAccessChange } from './errors';
import { UNSUPPORTED_NAME, WORKSPACE_NAME_MAX_LENGTH, workspaceNameProblem } from './name-rules';
import { INVITATION_ROLES, ROLES, can, isInvitationRole, isRole } from './roles';
import { RelativeTimePipe } from './ui/relative-time.pipe';
import { newWorkspaceLink, workspaceLink } from './workspace-paths';

function apiError(init: Partial<ConstructorParameters<typeof ApiError>[0]> = {}): ApiError {
  return new ApiError({ status: 400, reason: 'INVALID_PAYLOAD', title: '', detail: '', ...init });
}

describe('role matrix', () => {
  it.each([
    ['owner', ['rename', 'delete', 'manageMembers', 'leave']],
    ['editor', ['leave']],
    ['viewer', ['leave']],
  ] as const)('lets an %s do exactly %j', (role, allowed) => {
    for (const action of ['rename', 'delete', 'manageMembers', 'leave'] as const) {
      expect(can(role, action)).toBe((allowed as readonly string[]).includes(action));
    }
  });

  it('allows nothing without a role', () => {
    expect(can(null, 'leave')).toBe(false);
    expect(can(undefined, 'leave')).toBe(false);
  });

  it('recognises roles', () => {
    expect(ROLES.every(isRole)).toBe(true);
    expect(isRole('admin')).toBe(false);
    expect(INVITATION_ROLES.every(isInvitationRole)).toBe(true);
    expect(isInvitationRole('owner')).toBe(false);
  });
});

describe('workspace names', () => {
  it.each([
    ['Research Lab', null],
    ['  ', 'Enter a name for the workspace.'],
    [
      'x'.repeat(WORKSPACE_NAME_MAX_LENGTH + 1),
      `Use at most ${String(WORKSPACE_NAME_MAX_LENGTH)} characters.`,
    ],
    ['Bad\u0007name', UNSUPPORTED_NAME],
    ['zero​width', UNSUPPORTED_NAME],
  ])('checks %j', (value, problem) => {
    expect(workspaceNameProblem(value)).toBe(problem);
  });
});

describe('error helpers', () => {
  it('adds the wait time to rate-limit messages', () => {
    expect(errorMessage(apiError({ reason: 'RATE_LIMITED', retryAfterSeconds: 30 }))).toBe(
      'Too many attempts. Try again in 30 seconds.',
    );
    expect(errorMessage(apiError({ reason: 'RATE_LIMITED', retryAfterSeconds: 0 }))).toContain(
      'in 1 seconds',
    );
    expect(errorMessage(apiError({ reason: 'RATE_LIMITED' }))).toBe(
      'Too many attempts. Wait a moment and try again.',
    );
  });

  it('finds field errors of validation failures only', () => {
    const invalid = apiError({ fieldErrors: { name: ['Bad.'], email: [] } });
    expect(hasFieldError(invalid, 'name')).toBe(true);
    expect(hasFieldError(invalid, 'email')).toBe(false);
    expect(hasFieldError(invalid, 'role')).toBe(false);
    expect(
      hasFieldError(apiError({ reason: 'FORBIDDEN', fieldErrors: { name: ['x'] } }), 'name'),
    ).toBe(false);
    expect(hasFieldError(null, 'name')).toBe(false);
  });

  it('treats 403 and 404 as a change of access', () => {
    expect(isAccessChange(apiError({ reason: 'FORBIDDEN' }))).toBe(true);
    expect(isAccessChange(apiError({ reason: 'NOT_FOUND' }))).toBe(true);
    expect(isAccessChange(apiError({ reason: 'LAST_OWNER' }))).toBe(false);
  });
});

describe('paths', () => {
  it('builds workspace links', () => {
    expect(workspaceLink()).toEqual(['/workspaces']);
    expect(workspaceLink('lab')).toEqual(['/workspaces', 'lab']);
    expect(workspaceLink('lab', 'members')).toEqual(['/workspaces', 'lab', 'members']);
    expect(newWorkspaceLink()).toEqual(['/workspaces', 'new']);
  });
});

describe('RelativeTimePipe', () => {
  const now = Date.parse('2026-11-26T12:00:00Z');

  function pipe(): RelativeTimePipe {
    TestBed.configureTestingModule({ providers: [{ provide: LOCALE_ID, useValue: 'en' }] });
    return TestBed.runInInjectionContext(() => new RelativeTimePipe());
  }

  it.each([
    ['2026-12-02T12:00:00Z', 'in 6 days'],
    ['2026-11-25T12:00:00Z', 'yesterday'],
    ['2026-11-26T09:00:00Z', '3 hours ago'],
    ['2026-11-26T12:20:00Z', 'in 20 minutes'],
    ['2026-11-26T12:00:10Z', 'this minute'],
  ])('describes %s as %s', (value, expected) => {
    expect(pipe().transform(value, now)).toBe(expected);
  });

  it('measures against the current time by default', () => {
    expect(pipe().transform(new Date(Date.now() + 2 * 86400000).toISOString())).toBe('in 2 days');
  });
});
