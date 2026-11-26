import { AUTH_PATHS } from '../../core/auth/auth-routes';

/** Where `WORKSPACES_ROUTES` is mounted: the signed-in home page. */
export const WORKSPACES_PATH = AUTH_PATHS.home;

/** Sub-pages of one workspace. */
export type WorkspaceSection = 'members' | 'invitations' | 'settings';

/** Router commands for the workspace list, a workspace or one of its sections. */
export function workspaceLink(slug?: string, section?: WorkspaceSection): string[] {
  if (slug === undefined) {
    return [WORKSPACES_PATH];
  }
  return section === undefined ? [WORKSPACES_PATH, slug] : [WORKSPACES_PATH, slug, section];
}

/** Router commands for the create page. */
export function newWorkspaceLink(): string[] {
  return [WORKSPACES_PATH, 'new'];
}

/** Path of the invitation accept page, as in invitation emails (`/invitations/accept#token=…`). */
export const INVITATION_PATH = '/invitations/accept';
