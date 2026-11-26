import type { Routes } from '@angular/router';

/**
 * The invitation accept page, mounted at `/invitations/accept` (the path in invitation emails)
 * without a guard: signed-out visitors are asked to sign in and come back.
 */
export const INVITATION_ROUTES: Routes = [
  {
    path: '',
    pathMatch: 'full',
    title: $localize`:@@invitation.title:Accept invitation`,
    loadComponent: () =>
      import('./pages/invitation-accept/invitation-accept').then((m) => m.InvitationAccept),
  },
];
