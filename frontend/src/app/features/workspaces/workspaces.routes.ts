import type { Routes } from '@angular/router';

/**
 * Workspace pages, mounted at `/workspaces` (the signed-in home) behind the verified-user guard:
 *
 * - `` the caller's workspaces, `new` the create form,
 * - `:slug` one workspace (overview), with `members`, `invitations` and `settings`,
 * - `:slug/maps/:mapId` the editor of one map.
 *
 * The `:slug` page needs router input binding (`withComponentInputBinding`).
 */
export const WORKSPACES_ROUTES: Routes = [
  {
    path: '',
    pathMatch: 'full',
    title: $localize`:@@workspaces.title.list:Workspaces`,
    loadComponent: () =>
      import('./pages/workspace-list/workspace-list').then((m) => m.WorkspaceList),
  },
  {
    path: 'new',
    title: $localize`:@@workspaces.title.new:New workspace`,
    loadComponent: () =>
      import('./pages/workspace-create/workspace-create').then((m) => m.WorkspaceCreate),
  },
  {
    // The editor takes the whole window, so it is not nested in the workspace frame.
    path: ':slug/maps/:mapId',
    title: $localize`:@@workspaces.title.map:Map`,
    loadComponent: () => import('../map-editor/page/map-editor-page').then((m) => m.MapEditorPage),
  },
  {
    path: ':slug',
    loadComponent: () =>
      import('./pages/workspace-shell/workspace-shell').then((m) => m.WorkspaceShell),
    children: [
      {
        path: '',
        pathMatch: 'full',
        title: $localize`:@@workspaces.title.overview:Workspace`,
        loadComponent: () =>
          import('./pages/workspace-overview/workspace-overview').then((m) => m.WorkspaceOverview),
      },
      {
        path: 'members',
        title: $localize`:@@workspaces.title.members:Members`,
        loadComponent: () => import('./pages/members/members-page').then((m) => m.MembersPage),
      },
      {
        path: 'invitations',
        title: $localize`:@@workspaces.title.invitations:Invitations`,
        loadComponent: () =>
          import('./pages/invitations/invitations-page').then((m) => m.InvitationsPage),
      },
      {
        path: 'settings',
        title: $localize`:@@workspaces.title.settings:Workspace settings`,
        loadComponent: () => import('./pages/settings/settings-page').then((m) => m.SettingsPage),
      },
      { path: '**', redirectTo: '' },
    ],
  },
];
