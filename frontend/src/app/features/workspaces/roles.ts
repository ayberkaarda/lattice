import type { InvitationRole, Role } from '../../core/http/api-schema';

/** Workspace actions the interface offers; mirrors the server's role/action matrix. */
export type WorkspaceAction = 'rename' | 'delete' | 'manageMembers' | 'leave';

const OWNERS: readonly Role[] = ['owner'];
const EVERYONE: readonly Role[] = ['owner', 'editor', 'viewer'];

const ALLOWED: Readonly<Record<WorkspaceAction, readonly Role[]>> = {
  rename: OWNERS,
  delete: OWNERS,
  manageMembers: OWNERS,
  leave: EVERYONE,
};

/**
 * Whether `role` may perform `action`. The interface hides or disables what this denies; the
 * server still decides, so every action also handles 403.
 */
export function can(role: Role | null | undefined, action: WorkspaceAction): boolean {
  return role !== null && role !== undefined && ALLOWED[action].includes(role);
}

/** Roles in descending order of rights. */
export const ROLES: readonly Role[] = ['owner', 'editor', 'viewer'];

/** Roles an invitation can grant; owners are appointed later by changing a member's role. */
export const INVITATION_ROLES: readonly InvitationRole[] = ['editor', 'viewer'];

export const ROLE_LABELS: Readonly<Record<Role, string>> = {
  owner: $localize`:@@workspaces.role.owner:Owner`,
  editor: $localize`:@@workspaces.role.editor:Editor`,
  viewer: $localize`:@@workspaces.role.viewer:Viewer`,
};

export const ROLE_SUMMARIES: Readonly<Record<Role, string>> = {
  owner: $localize`:@@workspaces.role.owner.summary:Full control: renames or deletes the workspace, invites people and changes roles.`,
  editor: $localize`:@@workspaces.role.editor.summary:Edits maps and sees who else is in the workspace.`,
  viewer: $localize`:@@workspaces.role.viewer.summary:Reads maps and sees who else is in the workspace, without editing.`,
};

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

export function isInvitationRole(value: string): value is InvitationRole {
  return (INVITATION_ROLES as readonly string[]).includes(value);
}
