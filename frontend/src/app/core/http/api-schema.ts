import type { components, operations, paths } from './api.types';

/** Every schema from the OpenAPI contract, keyed by its component name. */
export type Schemas = components['schemas'];

export type AccessToken = Schemas['AccessToken'];
export type Detail = Schemas['Detail'];
export type EmailRequest = Schemas['EmailRequest'];
export type Invitation = Schemas['Invitation'];
export type InvitationAcceptRequest = Schemas['InvitationAcceptRequest'];
export type InvitationCreateRequest = Schemas['InvitationCreateRequest'];
export type InvitationRole = Schemas['InvitationRole'];
export type LoginRequest = Schemas['LoginRequest'];
export type LoginResponse = Schemas['LoginResponse'];
export type Member = Schemas['Member'];
export type MemberRoleRequest = Schemas['PatchedMemberRoleRequest'];
export type PasswordChangeRequest = Schemas['PasswordChangeRequest'];
export type PasswordResetConfirmRequest = Schemas['PasswordResetConfirmRequest'];
export type Problem = Schemas['Problem'];
export type Reason = Schemas['Reason'];
export type RegisterRequest = Schemas['RegisterRequest'];
export type Role = Schemas['Role'];
export type TokenRequest = Schemas['TokenRequest'];
export type User = Schemas['User'];
export type UserUpdateRequest = Schemas['PatchedUserRequest'];
export type Workspace = Schemas['Workspace'];
export type WorkspaceUpdateRequest = Schemas['PatchedWorkspaceWriteRequest'];
export type WorkspaceWriteRequest = Schemas['WorkspaceWriteRequest'];

/** Name of an operation in the contract, e.g. `workspaces_list`. */
export type OperationId = keyof operations;

/** JSON request body of an operation. */
export type JsonRequest<O extends OperationId> = operations[O] extends {
  readonly requestBody?: { readonly content: { readonly 'application/json': infer B } };
}
  ? B
  : never;

/** JSON response body of an operation for one status code. */
export type JsonResponse<
  O extends OperationId,
  S extends keyof operations[O]['responses'],
> = operations[O]['responses'][S] extends { content: { readonly 'application/json': infer R } }
  ? R
  : never;

/** Query parameters of an operation (`never` when it takes none). */
export type QueryOf<O extends OperationId> = NonNullable<operations[O]['parameters']['query']>;

export type WorkspaceListQuery = QueryOf<'workspaces_list'>;
export type MemberListQuery = QueryOf<'members_list'>;
export type InvitationListQuery = QueryOf<'invitations_list'>;

/** API path relative to the configured base URL, e.g. `/workspaces/{slug}/`. */
export type ApiPath = keyof paths extends infer K
  ? K extends `/api/v1${infer Rest}`
    ? Rest
    : never
  : never;

type ParamNames<P extends string> = P extends `${string}{${infer Name}}${infer Rest}`
  ? Name | ParamNames<Rest>
  : never;

/** Path parameters a templated {@link ApiPath} requires, as a rest tuple. */
export type PathArgs<P extends string> = [ParamNames<P>] extends [never]
  ? []
  : [params: Readonly<Record<ParamNames<P>, string>>];
