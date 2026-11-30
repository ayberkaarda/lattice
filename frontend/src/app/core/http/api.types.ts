export interface paths {
    readonly "/api/v1/auth/login/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Sets the refresh cookie. Unverified accounts may log in. */
        readonly post: operations["auth_login"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/auth/logout/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Cookie-authenticated; clears the cookie once the CSRF check passes and the session is ended. A busy database (503) keeps the cookie; retry. */
        readonly post: operations["auth_logout"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/auth/me/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description Read the account. */
        readonly get: operations["auth_me_retrieve"];
        readonly put?: never;
        readonly post?: never;
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        /** @description Writes display_name, avatar_url and preferences only. */
        readonly patch: operations["auth_me_update"];
        readonly trace?: never;
    };
    readonly "/api/v1/auth/password-reset/confirm/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Ends every session of the account; the user logs in again. */
        readonly post: operations["auth_password_reset_confirm"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/auth/password-reset/request/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Always answers 202 with the same body, whether or not an account exists. */
        readonly post: operations["auth_password_reset_request"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/auth/password/change/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Ends every session of the account, then starts a new one for the caller: returns a new access token and sets a new refresh cookie. */
        readonly post: operations["auth_password_change"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/auth/refresh/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Cookie-authenticated; requires an allowed Origin and the X-Lattice-CSRF header. Replaying an older refresh token revokes the whole session. Any 401 clears the cookie; a busy database (503) keeps it. */
        readonly post: operations["auth_refresh"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/auth/register/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Always answers 202 with the same body, whether or not the address already has an account. A new account starts unverified and receives a verification email; the owner of an existing account is notified instead. */
        readonly post: operations["auth_register"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/auth/verify-email/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Verify. */
        readonly post: operations["auth_verify_email"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/auth/verify-email/resend/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Resend. */
        readonly post: operations["auth_verify_email_resend"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/invitations/accept/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Verified users whose email address the invitation was sent to. 201 when the membership is created, 200 when the same user retries after success. Every unusable token gets the same INVALID_TOKEN response; an existing member gets ALREADY_MEMBER and keeps their role. */
        readonly post: operations["invitations_accept"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description Read a map. */
        readonly get: operations["maps_retrieve"];
        readonly put?: never;
        readonly post?: never;
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        /** @description Owners and editors. Writes title only; settings change through the map.update_settings operation. MAP_ARCHIVED for an archived map. */
        readonly patch: operations["maps_update"];
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/archive/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Owners only. An archived map rejects operations with MAP_ARCHIVED and loses every member's view state. Archiving an archived map changes nothing. */
        readonly post: operations["maps_archive"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/duplicate/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Owners and editors of the source workspace, who must also be owners or editors of the destination workspace (default: the source's). Reads the source from one consistent snapshot and copies only live nodes and links with new ids and the same sibling keys; the copy starts at version 0 with an empty operation log and no view state. Archived maps may be copied. LIMIT_EXCEEDED (409) for the node, link, depth and maps-per-workspace limits. Throttled per user. */
        readonly post: operations["maps_duplicate"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/export/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description Any member, archived maps included. Built from one consistent snapshot and always the complete live tree (per-user collapse is ignored); streamed as an attachment with an exact Content-Length. LIMIT_EXCEEDED (409) when the map holds more live nodes or links than the configured maximum or the document would exceed MAX_EXPORT_BYTES, decided before any byte is sent. RATE_LIMITED (429) when the per-user rate or the per-user number of exports in progress is exhausted; SERVICE_UNAVAILABLE (503) when the read could not get its locks in time. */
        readonly get: operations["maps_export"];
        readonly put?: never;
        readonly post?: never;
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/operations/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description Any member, archived maps included. ?since=<seq> is the catch-up after a gap or a reconnect; ?before=<seq> pages through the history. */
        readonly get: operations["operations_list"];
        readonly put?: never;
        /** @description Owners and editors. Applies one operation and returns the canonical operation (201). Resubmitting the same client_id and client_seq with the same payload returns the stored operation (200); with a different payload IDEMPOTENCY_MISMATCH. */
        readonly post: operations["operations_create"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/redo/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Owners and editors. expected_target_seq is the seq of the undo operation to redo. A new operation by the caller clears the redo chain. Errors as for undo. */
        readonly post: operations["operations_redo"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/snapshot/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description Version, settings, live nodes and live links read from one consistent database snapshot: version is the seq of the latest operation they reflect. */
        readonly get: operations["maps_snapshot"];
        readonly put?: never;
        readonly post?: never;
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/unarchive/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Owners only. Unarchiving an active map changes nothing. */
        readonly post: operations["maps_unarchive"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/undo/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Owners and editors. expected_target_seq is the seq of the operation to undo. NOTHING_TO_UNDO (404) without a target; UNDO_CONFLICT (409) with the sub-reason in detail: TARGET_CHANGED, FIELD_CHANGED, SUBTREE_CHANGED, PARENT_DELETED, CYCLE, INVALID_ANCHOR or LIMIT_EXCEEDED. */
        readonly post: operations["operations_undo"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/view-state/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description Read my collapsed nodes. */
        readonly get: operations["view_state_retrieve"];
        readonly put?: never;
        readonly post?: never;
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/maps/{map_id}/view-state/nodes/{node_id}/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        /** @description Any member, for themselves. The node must be a live node of the map (NODE_DELETED otherwise); MAP_ARCHIVED for an archived map. */
        readonly put: operations["view_state_node_update"];
        readonly post?: never;
        /** @description Any member, for themselves. MAP_ARCHIVED for an archived map. */
        readonly delete: operations["view_state_node_destroy"];
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/realtime/tickets/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Any member of the map's workspace. Returns an opaque one-time ticket for ws/maps/{map_id}/?ticket=<ticket> or for auth.renew on an open socket of that map. It is bound to the caller, the caller's session and the map, expires after expires_in seconds and is consumed by its first use. MAP_ARCHIVED (409) for an archived map. */
        readonly post: operations["realtime_tickets_create"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/workspaces/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description List my workspaces. */
        readonly get: operations["workspaces_list"];
        readonly put?: never;
        /** @description Verified users only. The slug is generated from the name and never changes. */
        readonly post: operations["workspaces_create"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/workspaces/{slug}/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description Read a workspace. */
        readonly get: operations["workspaces_retrieve"];
        readonly put?: never;
        readonly post?: never;
        /** @description Owners only. Deletes the workspace with its members and invitations. */
        readonly delete: operations["workspaces_destroy"];
        readonly options?: never;
        readonly head?: never;
        /** @description Owners only. Writes name only; the slug is immutable. */
        readonly patch: operations["workspaces_update"];
        readonly trace?: never;
    };
    readonly "/api/v1/workspaces/{slug}/invitations/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description List pending invitations. */
        readonly get: operations["invitations_list"];
        readonly put?: never;
        /** @description Owners only. Emails a link valid for 7 days. The response is the same whether or not the address has an account. Inviting an address again replaces its open invitation; current members are rejected with ALREADY_MEMBER. */
        readonly post: operations["invitations_create"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/workspaces/{slug}/invitations/{invitation_id}/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        readonly post?: never;
        /** @description Owners only. Revokes a pending invitation; its link stops working. */
        readonly delete: operations["invitations_destroy"];
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/workspaces/{slug}/maps/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description List the maps of a workspace. */
        readonly get: operations["maps_list"];
        readonly put?: never;
        /** @description Owners and editors. Creates the map and its root node atomically; the map starts at version 0. LIMIT_EXCEEDED (409) when the workspace has reached its map limit. */
        readonly post: operations["maps_create"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/workspaces/{slug}/members/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        /** @description List members. */
        readonly get: operations["members_list"];
        readonly put?: never;
        readonly post?: never;
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
    readonly "/api/v1/workspaces/{slug}/members/{user_id}/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        readonly post?: never;
        /** @description Owners remove any member; every member may remove themselves (leave). The last owner can neither be removed nor leave. */
        readonly delete: operations["members_destroy"];
        readonly options?: never;
        readonly head?: never;
        /** @description Owners only. Writes role only; the last owner cannot be demoted. */
        readonly patch: operations["members_update"];
        readonly trace?: never;
    };
    readonly "/api/v1/workspaces/{slug}/ownership-transfer/": {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly get?: never;
        readonly put?: never;
        /** @description Owners only. Makes another member an owner and changes the caller's role to own_role (editor by default, or viewer) in one transaction; the caller stays a member. A recipient who already owns the workspace is accepted. Refused with INVALID_PAYLOAD for the caller themselves, NOT_FOUND for a non-member and INACTIVE_USER for a deactivated account. */
        readonly post: operations["members_transfer_ownership"];
        readonly delete?: never;
        readonly options?: never;
        readonly head?: never;
        readonly patch?: never;
        readonly trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        /** @description A short-lived bearer token; the refresh token travels in the cookie. */
        readonly AccessToken: {
            readonly access: string;
            /** Format: date-time */
            readonly access_expires_at: string;
        };
        /**
         * CanonicalOperationBody
         * @description An accepted operation with its server-generated result.
         */
        readonly CanonicalOperationBody: components["schemas"]["NodeCreateOperation"] | components["schemas"]["NodeUpdateTextOperation"] | components["schemas"]["NodeUpdateStyleOperation"] | components["schemas"]["NodeMoveOperation"] | components["schemas"]["NodeDeleteOperation"] | components["schemas"]["NodeRestoreOperation"] | components["schemas"]["LinkCreateOperation"] | components["schemas"]["LinkUpdateOperation"] | components["schemas"]["LinkDeleteOperation"] | components["schemas"]["LinkRestoreOperation"] | components["schemas"]["MapUpdateSettingsOperation"];
        /** @description Plain acknowledgement with a human-readable message. */
        readonly Detail: {
            readonly detail: string;
        };
        /** @description An email address. */
        readonly EmailRequest: {
            /** Format: email */
            readonly email: string;
        };
        /** @enum {string} */
        readonly IconEnum: "star" | "flag" | "check" | "alert" | "question" | "idea" | "heart" | "bookmark" | "clock" | "user" | "link" | "lock";
        /** @description A pending invitation (the token is never returned). */
        readonly Invitation: {
            /** Format: date-time */
            readonly created_at: string;
            /** Format: email */
            readonly email: string;
            /** Format: date-time */
            readonly expires_at: string;
            /** Format: uuid */
            readonly id: string;
            /** Format: uuid */
            readonly invited_by: string;
            readonly role: components["schemas"]["InvitationRole"];
        };
        /** @description The token from the invitation link. */
        readonly InvitationAcceptRequest: {
            readonly token: string;
        };
        /** @description Who to invite and with which role. */
        readonly InvitationCreateRequest: {
            /** Format: email */
            readonly email: string;
            readonly role: components["schemas"]["InvitationRole"];
        };
        /**
         * @description * `editor` - Editor
         *     * `viewer` - Viewer
         * @enum {string}
         */
        readonly InvitationRole: "editor" | "viewer";
        /**
         * IssuedTicket
         * @description A one-time ticket for ``ws/maps/{map_id}/?ticket=<ticket>`` or ``auth.renew``.
         */
        readonly IssuedTicket: {
            /**
             * Expires In
             * @description Seconds until the ticket expires unused.
             */
            readonly expires_in: number;
            /** Ticket */
            readonly ticket: string;
        };
        /** @description A map exported as JSON: the snapshot format plus export metadata. */
        readonly JsonExport: {
            /**
             * Format: date-time
             * @description When the export was built (UTC).
             */
            readonly exported_at: string;
            readonly links: readonly components["schemas"]["SnapshotLink"][];
            /** Format: uuid */
            readonly map_id: string;
            readonly nodes: readonly components["schemas"]["SnapshotNode"][];
            /**
             * @description Format version of this document.
             *
             *     * `1` - 1
             */
            readonly schema_version: components["schemas"]["SchemaVersionEnum"];
            readonly settings: {
                readonly [key: string]: unknown;
            };
            readonly title: string;
            /** @description Seq of the latest operation reflected. */
            readonly version: number;
        };
        /** @enum {string} */
        readonly LayoutEnum: "radial" | "horizontal";
        /**
         * LinkCreateOperation
         * @description Canonical ``link.create``.
         */
        readonly LinkCreateOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "link.create";
            readonly payload: components["schemas"]["LinkCreatePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["LinkCreateResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * LinkCreatePayload
         * @description Create a cross-link between two live nodes of the map.
         */
        readonly LinkCreatePayload: {
            /** Label */
            readonly label: string | null;
            /** Link Id */
            readonly link_id: string;
            /** Source Id */
            readonly source_id: string;
            /** Target Id */
            readonly target_id: string;
        };
        /**
         * LinkCreateResult
         * @description The created link.
         */
        readonly LinkCreateResult: {
            readonly link: components["schemas"]["LinkState"];
        };
        /**
         * LinkCreateSubmission
         * @description Client submission of ``link.create``.
         */
        readonly LinkCreateSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "link.create";
            readonly payload: components["schemas"]["LinkCreatePayload"];
        };
        /**
         * LinkDeleteOperation
         * @description Canonical ``link.delete``.
         */
        readonly LinkDeleteOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "link.delete";
            readonly payload: components["schemas"]["LinkDeletePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["LinkDeleteResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * LinkDeletePayload
         * @description Delete a link.
         */
        readonly LinkDeletePayload: {
            /** Link Id */
            readonly link_id: string;
        };
        /**
         * LinkDeleteResult
         * @description A link deletion has no further outcome.
         */
        readonly LinkDeleteResult: Record<string, never>;
        /**
         * LinkDeleteSubmission
         * @description Client submission of ``link.delete``.
         */
        readonly LinkDeleteSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "link.delete";
            readonly payload: components["schemas"]["LinkDeletePayload"];
        };
        /**
         * LinkRestoreOperation
         * @description Canonical ``link.restore`` (undo and redo only).
         */
        readonly LinkRestoreOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "link.restore";
            readonly payload: components["schemas"]["LinkRestorePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["LinkRestoreResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * LinkRestorePayload
         * @description Revive a link deleted by operation ``deleted_by_seq`` (undo and redo only).
         */
        readonly LinkRestorePayload: {
            /** Deleted By Seq */
            readonly deleted_by_seq: number;
            /** Link Id */
            readonly link_id: string;
        };
        /**
         * LinkRestoreResult
         * @description The revived link.
         */
        readonly LinkRestoreResult: {
            readonly link: components["schemas"]["LinkState"];
        };
        /**
         * LinkState
         * @description Server state of a live link, as in the snapshot and in conflict rejections.
         */
        readonly LinkState: {
            /** Id */
            readonly id: string;
            /** Label */
            readonly label: string | null;
            /** Source Id */
            readonly source_id: string;
            /** Target Id */
            readonly target_id: string;
            /** Version */
            readonly version: number;
        };
        /**
         * LinkUpdateInversePayload
         * @description Inverse of a label update: restore the previous label (no version precondition).
         */
        readonly LinkUpdateInversePayload: {
            /** Label */
            readonly label: string | null;
            /** Link Id */
            readonly link_id: string;
        };
        /**
         * LinkUpdateOperation
         * @description Canonical ``link.update``; undo and redo carry the inverse payload.
         */
        readonly LinkUpdateOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "link.update";
            /** Payload */
            readonly payload: components["schemas"]["LinkUpdatePayload"] | components["schemas"]["LinkUpdateInversePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["LinkUpdateResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * LinkUpdatePayload
         * @description Replace the label of a link that is still at ``prev_version``.
         */
        readonly LinkUpdatePayload: {
            /** Label */
            readonly label: string | null;
            /** Link Id */
            readonly link_id: string;
            /** Prev Version */
            readonly prev_version: number;
        };
        /**
         * LinkUpdateResult
         * @description New version of the link.
         */
        readonly LinkUpdateResult: {
            /** Version */
            readonly version: number;
        };
        /**
         * LinkUpdateSubmission
         * @description Client submission of ``link.update``.
         */
        readonly LinkUpdateSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "link.update";
            readonly payload: components["schemas"]["LinkUpdatePayload"];
        };
        /** @description Credentials. */
        readonly LoginRequest: {
            /** Format: email */
            readonly email: string;
            readonly password: string;
        };
        /** @description Login result: access token and the account. */
        readonly LoginResponse: {
            readonly access: string;
            /** Format: date-time */
            readonly access_expires_at: string;
            readonly user: components["schemas"]["User"];
        };
        /** @description A map as seen by a member of its workspace. */
        readonly Map: {
            /** Format: date-time */
            readonly archived_at: string | null;
            /** Format: date-time */
            readonly created_at: string;
            /** Format: uuid */
            readonly created_by: string;
            /** Format: uuid */
            readonly id: string;
            /** @description Live links. */
            readonly link_count: number;
            /** @description Live nodes. */
            readonly node_count: number;
            /** @description Layout and theme settings. */
            readonly settings: {
                readonly [key: string]: unknown;
            };
            readonly title: string;
            /** Format: date-time */
            readonly updated_at: string;
            readonly version: number;
            readonly workspace: string;
        };
        /** @description Writable fields of a duplicate request: an optional title and destination. */
        readonly MapDuplicateRequest: {
            /** @description Title of the copy; defaults to the source title plus " (copy)". */
            readonly title?: string;
            /** @description Slug of the destination workspace; defaults to the source's workspace. */
            readonly workspace?: string;
        };
        /**
         * MapUpdateSettingsOperation
         * @description Canonical ``map.update_settings``.
         */
        readonly MapUpdateSettingsOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "map.update_settings";
            readonly payload: components["schemas"]["MapUpdateSettingsPayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["MapUpdateSettingsResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * MapUpdateSettingsPayload
         * @description Merge ``settings_patch`` into the map settings (last writer wins per key).
         */
        readonly MapUpdateSettingsPayload: {
            readonly settings_patch: components["schemas"]["SettingsPatch"];
        };
        /**
         * MapUpdateSettingsResult
         * @description The merged map settings.
         */
        readonly MapUpdateSettingsResult: {
            readonly settings: components["schemas"]["Settings"];
        };
        /**
         * MapUpdateSettingsSubmission
         * @description Client submission of ``map.update_settings``.
         */
        readonly MapUpdateSettingsSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "map.update_settings";
            readonly payload: components["schemas"]["MapUpdateSettingsPayload"];
        };
        /** @description Writable map fields: ``title`` only. */
        readonly MapWriteRequest: {
            readonly title: string;
        };
        /** @description A member of a workspace. */
        readonly Member: {
            readonly avatar_url: string | null;
            readonly display_name: string;
            /** Format: email */
            readonly email: string;
            /** Format: uuid */
            readonly invited_by: string | null;
            /** Format: date-time */
            readonly joined_at: string;
            readonly role: components["schemas"]["Role"];
            /** Format: uuid */
            readonly user_id: string;
        };
        /**
         * NodeCreateOperation
         * @description Canonical ``node.create``.
         */
        readonly NodeCreateOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.create";
            readonly payload: components["schemas"]["NodeCreatePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["NodeCreateResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * NodeCreatePayload
         * @description Create a node under ``parent_id``, after the sibling ``after_id`` (``null``: first).
         */
        readonly NodeCreatePayload: {
            /** After Id */
            readonly after_id: string | null;
            /** Node Id */
            readonly node_id: string;
            /** Parent Id */
            readonly parent_id: string;
            readonly style: components["schemas"]["Style"];
            /** Text */
            readonly text: string;
        };
        /**
         * NodeCreateResult
         * @description The created node and the siblings rebalanced to make room for it.
         */
        readonly NodeCreateResult: {
            readonly node: components["schemas"]["NodeState"];
            /** Rebalanced */
            readonly rebalanced: readonly components["schemas"]["NodePlacement"][];
        };
        /**
         * NodeCreateSubmission
         * @description Client submission of ``node.create``.
         */
        readonly NodeCreateSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.create";
            readonly payload: components["schemas"]["NodeCreatePayload"];
        };
        /**
         * NodeDeleteOperation
         * @description Canonical ``node.delete``.
         */
        readonly NodeDeleteOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.delete";
            readonly payload: components["schemas"]["NodeDeletePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["NodeDeleteResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * NodeDeletePayload
         * @description Delete the subtree of a node unless it changed after map version ``base_seq``.
         *
         *     ``base_seq`` is the map version the client saw: ``0`` for a map without
         *     operations, never above the current version.
         */
        readonly NodeDeletePayload: {
            /** Base Seq */
            readonly base_seq: number;
            /** Node Id */
            readonly node_id: string;
        };
        /**
         * NodeDeleteResult
         * @description Rows this operation marked deleted (rows deleted earlier keep their marker).
         */
        readonly NodeDeleteResult: {
            /** Link Ids */
            readonly link_ids: readonly string[];
            /** Node Ids */
            readonly node_ids: readonly string[];
        };
        /**
         * NodeDeleteSubmission
         * @description Client submission of ``node.delete``.
         */
        readonly NodeDeleteSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.delete";
            readonly payload: components["schemas"]["NodeDeletePayload"];
        };
        /**
         * NodeMoveOperation
         * @description Canonical ``node.move``.
         */
        readonly NodeMoveOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.move";
            readonly payload: components["schemas"]["NodeMovePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["NodeMoveResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * NodeMovePayload
         * @description Move a node under ``parent_id``, after the sibling ``after_id`` (``null``: first).
         */
        readonly NodeMovePayload: {
            /** After Id */
            readonly after_id: string | null;
            /** Node Id */
            readonly node_id: string;
            /** Parent Id */
            readonly parent_id: string;
        };
        /**
         * NodeMoveResult
         * @description New key and version of the moved node and the siblings rebalanced for it.
         */
        readonly NodeMoveResult: {
            /** Position */
            readonly position: string;
            /** Rebalanced */
            readonly rebalanced: readonly components["schemas"]["NodePlacement"][];
            /** Version */
            readonly version: number;
        };
        /**
         * NodeMoveSubmission
         * @description Client submission of ``node.move``.
         */
        readonly NodeMoveSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.move";
            readonly payload: components["schemas"]["NodeMovePayload"];
        };
        /**
         * NodePlacement
         * @description New sibling key and version of a node whose position the server rewrote.
         */
        readonly NodePlacement: {
            /** Node Id */
            readonly node_id: string;
            /** Position */
            readonly position: string;
            /** Version */
            readonly version: number;
        };
        /**
         * NodeRestoreOperation
         * @description Canonical ``node.restore`` (undo and redo only).
         */
        readonly NodeRestoreOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.restore";
            readonly payload: components["schemas"]["NodeRestorePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["NodeRestoreResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * NodeRestorePayload
         * @description Revive the rows deleted by operation ``deleted_by_seq`` (undo and redo only).
         */
        readonly NodeRestorePayload: {
            /** Deleted By Seq */
            readonly deleted_by_seq: number;
            /** Node Id */
            readonly node_id: string;
        };
        /**
         * NodeRestoreResult
         * @description Revived rows, links that stayed deleted, and siblings rebalanced for the subtree root.
         */
        readonly NodeRestoreResult: {
            /** Links */
            readonly links: readonly components["schemas"]["LinkState"][];
            /** Nodes */
            readonly nodes: readonly components["schemas"]["NodeState"][];
            /** Rebalanced */
            readonly rebalanced: readonly components["schemas"]["NodePlacement"][];
            /** Skipped Links */
            readonly skipped_links: readonly string[];
        };
        /**
         * NodeState
         * @description Server state of a live node, as in the snapshot and in conflict rejections.
         */
        readonly NodeState: {
            /** Id */
            readonly id: string;
            /** Parent Id */
            readonly parent_id: string | null;
            /** Position */
            readonly position: string;
            readonly style: components["schemas"]["Style"];
            /** Text */
            readonly text: string;
            /** Version */
            readonly version: number;
        };
        /**
         * NodeUpdateStyleOperation
         * @description Canonical ``node.update_style``.
         */
        readonly NodeUpdateStyleOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.update_style";
            readonly payload: components["schemas"]["NodeUpdateStylePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["NodeUpdateStyleResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * NodeUpdateStylePayload
         * @description Merge ``style_patch`` into the style of a node (last writer wins per key).
         */
        readonly NodeUpdateStylePayload: {
            /** Node Id */
            readonly node_id: string;
            readonly style_patch: components["schemas"]["StylePatch"];
        };
        /**
         * NodeUpdateStyleResult
         * @description The merged style and the new version of the node.
         */
        readonly NodeUpdateStyleResult: {
            readonly style: components["schemas"]["Style"];
            /** Version */
            readonly version: number;
        };
        /**
         * NodeUpdateStyleSubmission
         * @description Client submission of ``node.update_style``.
         */
        readonly NodeUpdateStyleSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.update_style";
            readonly payload: components["schemas"]["NodeUpdateStylePayload"];
        };
        /**
         * NodeUpdateTextInversePayload
         * @description Inverse of a text update: restore the previous text (no version precondition).
         */
        readonly NodeUpdateTextInversePayload: {
            /** Node Id */
            readonly node_id: string;
            /** Text */
            readonly text: string;
        };
        /**
         * NodeUpdateTextOperation
         * @description Canonical ``node.update_text``; undo and redo carry the inverse payload.
         */
        readonly NodeUpdateTextOperation: {
            /** Actor Id */
            readonly actor_id: string;
            /** Client Id */
            readonly client_id: string | null;
            /** Client Seq */
            readonly client_seq: number | null;
            /** Created At */
            readonly created_at: string;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.update_text";
            /** Payload */
            readonly payload: components["schemas"]["NodeUpdateTextPayload"] | components["schemas"]["NodeUpdateTextInversePayload"];
            /** Redo Of Seq */
            readonly redo_of_seq: number | null;
            readonly result: components["schemas"]["NodeUpdateTextResult"];
            /** Seq */
            readonly seq: number;
            /** Undo Of Seq */
            readonly undo_of_seq: number | null;
        };
        /**
         * NodeUpdateTextPayload
         * @description Replace the text of a node that is still at ``prev_version``.
         */
        readonly NodeUpdateTextPayload: {
            /** Node Id */
            readonly node_id: string;
            /** Prev Version */
            readonly prev_version: number;
            /** Text */
            readonly text: string;
        };
        /**
         * NodeUpdateTextResult
         * @description New version of the node.
         */
        readonly NodeUpdateTextResult: {
            /** Version */
            readonly version: number;
        };
        /**
         * NodeUpdateTextSubmission
         * @description Client submission of ``node.update_text``.
         */
        readonly NodeUpdateTextSubmission: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /**
             * @description discriminator enum property added by openapi-typescript
             * @enum {string}
             */
            readonly kind: "node.update_text";
            readonly payload: components["schemas"]["NodeUpdateTextPayload"];
        };
        /** @description The caller's view state of one node. */
        readonly NodeViewState: {
            readonly collapsed: boolean;
            /** Format: uuid */
            readonly node_id: string;
        };
        /** @description Writable view-state field of one node. */
        readonly NodeViewStateWriteRequest: {
            readonly collapsed: boolean;
        };
        /**
         * OperationPage
         * @description One page of the operation log.
         *
         *     ``next`` continues in the same direction (``since`` ascending, ``before``
         *     newest first) and is ``null`` on the last page.
         */
        readonly OperationPage: {
            /**
             * Next
             * @description URL of the next page, or null.
             */
            readonly next: string | null;
            /** Results */
            readonly results: readonly (components["schemas"]["NodeCreateOperation"] | components["schemas"]["NodeUpdateTextOperation"] | components["schemas"]["NodeUpdateStyleOperation"] | components["schemas"]["NodeMoveOperation"] | components["schemas"]["NodeDeleteOperation"] | components["schemas"]["NodeRestoreOperation"] | components["schemas"]["LinkCreateOperation"] | components["schemas"]["LinkUpdateOperation"] | components["schemas"]["LinkDeleteOperation"] | components["schemas"]["LinkRestoreOperation"] | components["schemas"]["MapUpdateSettingsOperation"])[];
        };
        /**
         * OperationSubmissionBody
         * @description ``{client_id, client_seq, kind, payload}``: one operation submitted over REST.
         */
        readonly OperationSubmissionBodyRequest: components["schemas"]["NodeCreateSubmission"] | components["schemas"]["NodeUpdateTextSubmission"] | components["schemas"]["NodeUpdateStyleSubmission"] | components["schemas"]["NodeMoveSubmission"] | components["schemas"]["NodeDeleteSubmission"] | components["schemas"]["LinkCreateSubmission"] | components["schemas"]["LinkUpdateSubmission"] | components["schemas"]["LinkDeleteSubmission"] | components["schemas"]["MapUpdateSettingsSubmission"];
        /** @description Who becomes an owner, and the role the caller keeps: editor or viewer, never owner. */
        readonly OwnershipTransferRequest: {
            /**
             * @description The caller's role after the transfer.
             *
             *     * `editor` - Editor
             *     * `viewer` - Viewer
             * @default editor
             */
            readonly own_role: components["schemas"]["InvitationRole"];
            /**
             * Format: uuid
             * @description The member who becomes an owner.
             */
            readonly user_id: string;
        };
        /** @description Both memberships after an ownership transfer. */
        readonly OwnershipTransferResult: {
            readonly owner: components["schemas"]["Member"];
            readonly previous_owner: components["schemas"]["Member"];
        };
        readonly PaginatedInvitationList: {
            /** Format: uri */
            readonly next: string | null;
            /** Format: uri */
            readonly previous: string | null;
            readonly results: readonly components["schemas"]["Invitation"][];
        };
        readonly PaginatedMapList: {
            /** Format: uri */
            readonly next: string | null;
            /** Format: uri */
            readonly previous: string | null;
            readonly results: readonly components["schemas"]["Map"][];
        };
        readonly PaginatedMemberList: {
            /** Format: uri */
            readonly next: string | null;
            /** Format: uri */
            readonly previous: string | null;
            readonly results: readonly components["schemas"]["Member"][];
        };
        readonly PaginatedWorkspaceList: {
            /** Format: uri */
            readonly next: string | null;
            /** Format: uri */
            readonly previous: string | null;
            readonly results: readonly components["schemas"]["Workspace"][];
        };
        /** @description Current and new password. */
        readonly PasswordChangeRequest: {
            readonly current_password: string;
            readonly new_password: string;
        };
        /** @description Reset token and the new password. */
        readonly PasswordResetConfirmRequest: {
            readonly new_password: string;
            readonly token: string;
        };
        /** @description Writable map fields: ``title`` only. */
        readonly PatchedMapWriteRequest: {
            readonly title?: string;
        };
        /** @description Writable member field: ``role`` only. */
        readonly PatchedMemberRoleRequest: {
            readonly role?: components["schemas"]["Role"];
        };
        /** @description The caller's own account; only profile fields are writable. */
        readonly PatchedUserRequest: {
            /**
             * Format: uri
             * @description https URL of the avatar image, or null.
             */
            readonly avatar_url?: string | null;
            readonly display_name?: string;
            /** @description Client preferences, at most 8 kB of JSON. */
            readonly preferences?: {
                readonly [key: string]: unknown;
            };
        };
        /** @description Writable workspace fields: ``name`` only (the slug is generated and immutable). */
        readonly PatchedWorkspaceWriteRequest: {
            readonly name?: string;
        };
        /**
         * @description * `free` - Free
         *     * `team` - Team
         * @enum {string}
         */
        readonly PlanEnum: "free" | "team";
        /** @description RFC 9457 Problem Details document returned by every error response. */
        readonly Problem: {
            readonly detail: string;
            /** @description Per-field messages; nested fields use dotted paths. */
            readonly errors?: {
                readonly [key: string]: readonly string[];
            };
            readonly instance?: string;
            readonly reason: components["schemas"]["Reason"];
            readonly status: number;
            readonly title: string;
            readonly type: string;
        };
        /**
         * @description * `VERSION_CONFLICT` - VERSION_CONFLICT
         *     * `SUBTREE_CHANGED` - SUBTREE_CHANGED
         *     * `UNDO_CONFLICT` - UNDO_CONFLICT
         *     * `IDEMPOTENCY_MISMATCH` - IDEMPOTENCY_MISMATCH
         *     * `LAST_OWNER` - LAST_OWNER
         *     * `ALREADY_MEMBER` - ALREADY_MEMBER
         *     * `INACTIVE_USER` - INACTIVE_USER
         *     * `NOT_FOUND` - NOT_FOUND
         *     * `NOTHING_TO_UNDO` - NOTHING_TO_UNDO
         *     * `NODE_DELETED` - NODE_DELETED
         *     * `PARENT_DELETED` - PARENT_DELETED
         *     * `CYCLE` - CYCLE
         *     * `INVALID_ANCHOR` - INVALID_ANCHOR
         *     * `ROOT_IMMUTABLE` - ROOT_IMMUTABLE
         *     * `INVALID_PAYLOAD` - INVALID_PAYLOAD
         *     * `LIMIT_EXCEEDED` - LIMIT_EXCEEDED
         *     * `FORBIDDEN` - FORBIDDEN
         *     * `MAP_ARCHIVED` - MAP_ARCHIVED
         *     * `RATE_LIMITED` - RATE_LIMITED
         *     * `STALE_MAP` - STALE_MAP
         *     * `MALFORMED_REQUEST` - MALFORMED_REQUEST
         *     * `NOT_AUTHENTICATED` - NOT_AUTHENTICATED
         *     * `AUTHENTICATION_FAILED` - AUTHENTICATION_FAILED
         *     * `INVALID_CREDENTIALS` - INVALID_CREDENTIALS
         *     * `INVALID_TOKEN` - INVALID_TOKEN
         *     * `CSRF_FAILED` - CSRF_FAILED
         *     * `EMAIL_NOT_VERIFIED` - EMAIL_NOT_VERIFIED
         *     * `METHOD_NOT_ALLOWED` - METHOD_NOT_ALLOWED
         *     * `NOT_ACCEPTABLE` - NOT_ACCEPTABLE
         *     * `UNSUPPORTED_MEDIA_TYPE` - UNSUPPORTED_MEDIA_TYPE
         *     * `INTERNAL_ERROR` - INTERNAL_ERROR
         *     * `SERVICE_UNAVAILABLE` - SERVICE_UNAVAILABLE
         * @enum {string}
         */
        readonly Reason: "VERSION_CONFLICT" | "SUBTREE_CHANGED" | "UNDO_CONFLICT" | "IDEMPOTENCY_MISMATCH" | "LAST_OWNER" | "ALREADY_MEMBER" | "INACTIVE_USER" | "NOT_FOUND" | "NOTHING_TO_UNDO" | "NODE_DELETED" | "PARENT_DELETED" | "CYCLE" | "INVALID_ANCHOR" | "ROOT_IMMUTABLE" | "INVALID_PAYLOAD" | "LIMIT_EXCEEDED" | "FORBIDDEN" | "MAP_ARCHIVED" | "RATE_LIMITED" | "STALE_MAP" | "MALFORMED_REQUEST" | "NOT_AUTHENTICATED" | "AUTHENTICATION_FAILED" | "INVALID_CREDENTIALS" | "INVALID_TOKEN" | "CSRF_FAILED" | "EMAIL_NOT_VERIFIED" | "METHOD_NOT_ALLOWED" | "NOT_ACCEPTABLE" | "UNSUPPORTED_MEDIA_TYPE" | "INTERNAL_ERROR" | "SERVICE_UNAVAILABLE";
        /** @description New account: address, display name and password. */
        readonly RegisterRequest: {
            readonly display_name: string;
            /** Format: email */
            readonly email: string;
            readonly password: string;
        };
        /**
         * @description * `owner` - Owner
         *     * `editor` - Editor
         *     * `viewer` - Viewer
         * @enum {string}
         */
        readonly Role: "owner" | "editor" | "viewer";
        /**
         * @description * `1` - 1
         * @enum {integer}
         */
        readonly SchemaVersionEnum: 1;
        /**
         * Settings
         * @description Map settings. Keys are optional and never ``null``.
         */
        readonly Settings: {
            /** Layout */
            readonly layout?: components["schemas"]["LayoutEnum"];
            /** Theme */
            readonly theme?: components["schemas"]["ThemeEnum"];
        };
        /**
         * SettingsPatch
         * @description RFC 7396 merge patch of map settings: ``null`` removes the key.
         */
        readonly SettingsPatch: {
            /** Layout */
            readonly layout?: ("radial" | "horizontal") | null;
            /** Theme */
            readonly theme?: ("clay" | "ochre" | "moss" | "fern" | "lagoon" | "cobalt" | "iris" | "orchid") | null;
        };
        /** @description Everything needed to load a map, read from one database snapshot. */
        readonly Snapshot: {
            readonly links: readonly components["schemas"]["SnapshotLink"][];
            /** Format: uuid */
            readonly map_id: string;
            readonly nodes: readonly components["schemas"]["SnapshotNode"][];
            readonly settings: {
                readonly [key: string]: unknown;
            };
            /** @description Seq of the latest operation reflected. */
            readonly version: number;
        };
        /** @description A live link in a snapshot. */
        readonly SnapshotLink: {
            /** Format: uuid */
            readonly id: string;
            readonly label: string | null;
            /** Format: uuid */
            readonly source_id: string;
            /** Format: uuid */
            readonly target_id: string;
            readonly version: number;
        };
        /** @description A live node in a snapshot. */
        readonly SnapshotNode: {
            /** Format: uuid */
            readonly id: string;
            /**
             * Format: uuid
             * @description null for the root.
             */
            readonly parent_id: string | null;
            /** @description Sibling order key; compare byte-wise (base-62, COLLATE "C"). */
            readonly position: string;
            readonly style: {
                readonly [key: string]: unknown;
            };
            readonly text: string;
            readonly version: number;
        };
        /**
         * Style
         * @description Visual style of a node. Keys are optional and never ``null``.
         */
        readonly Style: {
            /** Color */
            readonly color?: string;
            /** Icon */
            readonly icon?: components["schemas"]["IconEnum"];
        };
        /**
         * StylePatch
         * @description RFC 7396 merge patch of a node style: ``null`` removes the key.
         */
        readonly StylePatch: {
            /** Color */
            readonly color?: string | null;
            /** Icon */
            readonly icon?: ("star" | "flag" | "check" | "alert" | "question" | "idea" | "heart" | "bookmark" | "clock" | "user" | "link" | "lock") | null;
        };
        /** @enum {string} */
        readonly ThemeEnum: "clay" | "ochre" | "moss" | "fern" | "lagoon" | "cobalt" | "iris" | "orchid";
        /**
         * TicketCreate
         * @description Body of ``POST realtime/tickets/``: the map the socket will open.
         */
        readonly TicketCreateRequest: {
            /** Map Id */
            readonly map_id: string;
        };
        /** @description A one-time token from an email link. */
        readonly TokenRequest: {
            readonly token: string;
        };
        /**
         * UndoRedoRequest
         * @description Body of ``undo/`` and ``redo/``: idempotent like a submission, bound to the target.
         */
        readonly UndoRedoRequestRequest: {
            /** Client Id */
            readonly client_id: string;
            /** Client Seq */
            readonly client_seq: number;
            /** Expected Target Seq */
            readonly expected_target_seq: number;
        };
        /** @description The caller's own account; only profile fields are writable. */
        readonly User: {
            /**
             * Format: uri
             * @description https URL of the avatar image, or null.
             */
            readonly avatar_url?: string | null;
            /** Format: date-time */
            readonly created_at: string;
            readonly display_name: string;
            /** Format: email */
            readonly email: string;
            /** Format: uuid */
            readonly id: string;
            readonly is_email_verified: boolean;
            /** @description Client preferences, at most 8 kB of JSON. */
            readonly preferences?: {
                readonly [key: string]: unknown;
            };
        };
        /** @description The caller's view state of a map. */
        readonly ViewState: {
            /** @description Ids of the live nodes the caller collapsed. */
            readonly collapsed: readonly string[];
        };
        /** @description A workspace as seen by one of its members. */
        readonly Workspace: {
            /** Format: date-time */
            readonly created_at: string;
            /** Format: uuid */
            readonly created_by: string;
            /** Format: uuid */
            readonly id: string;
            readonly name: string;
            readonly plan: components["schemas"]["PlanEnum"];
            /**
             * @description The caller's role in this workspace.
             *
             *     * `owner` - Owner
             *     * `editor` - Editor
             *     * `viewer` - Viewer
             */
            readonly role: components["schemas"]["Role"];
            readonly slug: string;
        };
        /** @description Writable workspace fields: ``name`` only (the slug is generated and immutable). */
        readonly WorkspaceWriteRequest: {
            readonly name: string;
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    readonly auth_login: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["LoginRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["LoginResponse"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_logout: {
        readonly parameters: {
            readonly query?: never;
            readonly header: {
                /** @description Must be 1. The Origin header must also be an allowed origin. */
                readonly "X-Lattice-CSRF": "1";
            };
            readonly path?: never;
            readonly cookie?: {
                /** @description Refresh token (host-only, Path=/) set by login, refresh and password change. */
                readonly "__Host-lattice_rt"?: string;
            };
        };
        readonly requestBody?: never;
        readonly responses: {
            /** @description No response body */
            readonly 204: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content?: never;
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_me_retrieve: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["User"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_me_update: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody?: {
            readonly content: {
                readonly "application/json": components["schemas"]["PatchedUserRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["User"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_password_reset_confirm: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["PasswordResetConfirmRequest"];
            };
        };
        readonly responses: {
            /** @description No response body */
            readonly 204: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content?: never;
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_password_reset_request: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["EmailRequest"];
            };
        };
        readonly responses: {
            readonly 202: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Detail"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_password_change: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["PasswordChangeRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["AccessToken"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_refresh: {
        readonly parameters: {
            readonly query?: never;
            readonly header: {
                /** @description Must be 1. The Origin header must also be an allowed origin. */
                readonly "X-Lattice-CSRF": "1";
            };
            readonly path?: never;
            readonly cookie?: {
                /** @description Refresh token (host-only, Path=/) set by login, refresh and password change. */
                readonly "__Host-lattice_rt"?: string;
            };
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["AccessToken"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_register: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["RegisterRequest"];
            };
        };
        readonly responses: {
            readonly 202: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Detail"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_verify_email: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["TokenRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["User"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly auth_verify_email_resend: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 202: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Detail"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly invitations_accept: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["InvitationAcceptRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Workspace"];
                };
            };
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Workspace"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_retrieve: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Map"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_update: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: {
            readonly content: {
                readonly "application/json": components["schemas"]["PatchedMapWriteRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Map"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_archive: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Map"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_duplicate: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: {
            readonly content: {
                readonly "application/json": components["schemas"]["MapDuplicateRequest"];
            };
        };
        readonly responses: {
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Map"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_export: {
        readonly parameters: {
            readonly query: {
                /** @description markdown: nested bullet list; json: the snapshot plus export metadata. */
                readonly kind: "json" | "markdown";
            };
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["JsonExport"];
                    readonly "text/markdown": string;
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly operations_list: {
        readonly parameters: {
            readonly query?: {
                /** @description History: operations with seq < before (1 to 2^53-1), newest first. */
                readonly before?: number;
                /** @description Operations per page, 1 to 500 (default 500). */
                readonly page_size?: number;
                /** @description Catch-up: operations with seq > since, ascending; since is a map version (0 to the current version, 422 otherwise). STALE_MAP (410) when the map is more than 2000 operations ahead. Exactly one of since and before is required. */
                readonly since?: number;
            };
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["OperationPage"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 410: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly operations_create: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: {
            readonly content: {
                readonly "application/json": components["schemas"]["OperationSubmissionBodyRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["CanonicalOperationBody"];
                };
            };
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["CanonicalOperationBody"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly operations_redo: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["UndoRedoRequestRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["CanonicalOperationBody"];
                };
            };
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["CanonicalOperationBody"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_snapshot: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Snapshot"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_unarchive: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Map"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly operations_undo: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["UndoRedoRequestRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["CanonicalOperationBody"];
                };
            };
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["CanonicalOperationBody"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly view_state_retrieve: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["ViewState"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly view_state_node_update: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
                /** @description Node id. */
                readonly node_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["NodeViewStateWriteRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["NodeViewState"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly view_state_node_destroy: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Map id. */
                readonly map_id: string;
                /** @description Node id. */
                readonly node_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            /** @description No response body */
            readonly 204: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content?: never;
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly realtime_tickets_create: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["TicketCreateRequest"];
            };
        };
        readonly responses: {
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["IssuedTicket"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly workspaces_list: {
        readonly parameters: {
            readonly query?: {
                /** @description Opaque position from a previous response's next/previous link. */
                readonly cursor?: string;
                /** @description Sort field; prefix with '-' for descending order. */
                readonly ordering?: "created_at" | "-created_at" | "name" | "-name";
                /** @description Results per page (default 50); larger values than 500 are capped at 500. */
                readonly page_size?: number;
            };
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["PaginatedWorkspaceList"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly workspaces_create: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path?: never;
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["WorkspaceWriteRequest"];
            };
        };
        readonly responses: {
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Workspace"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly workspaces_retrieve: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Workspace"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly workspaces_destroy: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            /** @description No response body */
            readonly 204: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content?: never;
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly workspaces_update: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: {
            readonly content: {
                readonly "application/json": components["schemas"]["PatchedWorkspaceWriteRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Workspace"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly invitations_list: {
        readonly parameters: {
            readonly query?: {
                /** @description Opaque position from a previous response's next/previous link. */
                readonly cursor?: string;
                /** @description Sort field; prefix with '-' for descending order. */
                readonly ordering?: "created_at" | "-created_at" | "expires_at" | "-expires_at";
                /** @description Results per page (default 50); larger values than 500 are capped at 500. */
                readonly page_size?: number;
            };
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["PaginatedInvitationList"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly invitations_create: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["InvitationCreateRequest"];
            };
        };
        readonly responses: {
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Invitation"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 429: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly invitations_destroy: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Invitation id. */
                readonly invitation_id: string;
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            /** @description No response body */
            readonly 204: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content?: never;
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_list: {
        readonly parameters: {
            readonly query?: {
                /** @description true: only archived maps; false: only active maps; absent: both. */
                readonly archived?: boolean;
                /** @description Opaque position from a previous response's next/previous link. */
                readonly cursor?: string;
                /** @description Sort field; prefix with '-' for descending order. */
                readonly ordering?: "updated_at" | "-updated_at" | "created_at" | "-created_at" | "title" | "-title";
                /** @description Results per page (default 50); larger values than 500 are capped at 500. */
                readonly page_size?: number;
                /** @description Case-insensitive substring of the title. */
                readonly search?: string;
            };
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["PaginatedMapList"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly maps_create: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["MapWriteRequest"];
            };
        };
        readonly responses: {
            readonly 201: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Map"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly members_list: {
        readonly parameters: {
            readonly query?: {
                /** @description Opaque position from a previous response's next/previous link. */
                readonly cursor?: string;
                /** @description Sort field; prefix with '-' for descending order. */
                readonly ordering?: "joined_at" | "-joined_at";
                /** @description Results per page (default 50); larger values than 500 are capped at 500. */
                readonly page_size?: number;
            };
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["PaginatedMemberList"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly members_destroy: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
                /** @description Member's user id. */
                readonly user_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: never;
        readonly responses: {
            /** @description No response body */
            readonly 204: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content?: never;
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly members_update: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
                /** @description Member's user id. */
                readonly user_id: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody?: {
            readonly content: {
                readonly "application/json": components["schemas"]["PatchedMemberRoleRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["Member"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    readonly members_transfer_ownership: {
        readonly parameters: {
            readonly query?: never;
            readonly header?: never;
            readonly path: {
                /** @description Workspace slug. */
                readonly slug: string;
            };
            readonly cookie?: never;
        };
        readonly requestBody: {
            readonly content: {
                readonly "application/json": components["schemas"]["OwnershipTransferRequest"];
            };
        };
        readonly responses: {
            readonly 200: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/json": components["schemas"]["OwnershipTransferResult"];
                };
            };
            readonly 400: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 401: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 403: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 404: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 409: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 415: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 422: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
            readonly 503: {
                headers: {
                    readonly [name: string]: unknown;
                };
                content: {
                    readonly "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
}
