# Security checklist (specification section 9)

Status of every section 9 item, verified again in Phase 6 against the code and updated for the release in Phase 7. Section 9 belongs to the unpublished engineering specification; this document reproduces its items, and [ADR 0018](adr/0018-release-decisions-and-accepted-deviations.md) records where the code departs from their wording.

- **verified**: an automated test or CI step proves the item. Where no test is practical, an explicit reviewed reference is given and marked *(reviewed)*.
- **gap**: something is missing or differs from the item. Each gap has an id (`P6-SEC-nn`) and is described under [Gaps](#gaps).

Test paths are relative to `backend/` unless they start with `frontend/` or `deploy/`. `tests/security/` holds the Phase 6 cross-cutting checks; it runs in the ordinary `backend-test` CI job (`uv run pytest`). Several of its checks read repository files outside `backend/` (workflow, nginx configuration, `.env.example`, frontend sources), so they need a full checkout, which CI has.

## Summary

| # | Item | Status |
| - | ---- | ------ |
| 1 | `SECURE_*`, HSTS, CSRF trusted origins, `check --deploy` clean | verified |
| 2 | Same-origin, no CORS middleware, cross-origin not granted | verified |
| 3 | SPA CSP from nginx with nonce; Django CSP on API and admin | verified |
| 4 | `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` | verified |
| 5 | Refresh token in `__Host-lattice_rt`; access token never persisted | verified |
| 6 | CSRF on refresh and logout (Origin allowlist + custom header) | verified |
| 7 | Serialized refresh rotation, grace window, family revocation | verified |
| 8 | Account tokens; Argon2; password policy on every path | verified |
| 9 | Invitation tokens hashed, expiring, single use, bound, out of URLs | verified |
| 10 | Email enumeration prevented (register, reset, invitation) | verified |
| 11 | WebSocket tickets, Origin allowlist, recheck and renew, redaction | verified |
| 12 | Revocation on REST, catch-up, tickets, inbound and outbound | verified |
| 13 | Role/action matrix, object level, tenant filtering, writable allowlists | verified |
| 14 | Limits from 2.3 on REST and WS alike | verified |
| 15 | Rate limits on every listed surface | verified |
| 16 | Style allowlist, https avatars, same-origin bearer, no `innerHTML`, escaped Markdown, validated SVG | verified |
| 17 | No raw SQL except the reviewed CTE and constraint DDL; ordering allowlisted | verified (ADR 0018) |
| 18 | Exports from one snapshot, bounded by the map size limit | verified |
| 19 | Exact pins, frozen lockfiles, audits on every PR and nightly | verified |
| 20 | Actions pinned by SHA, read-only token, no `pull_request_target`, no secrets for forks | verified |
| 21 | Secrets only via env; `.env` ignored; `.env.example` complete | verified |
| 22 | Migrations from a clean database, `makemigrations --check`, expand/contract | verified |
| 23 | Backup and restore tested in CI; documented rollback | verified |

## Transport and browser

### 1. `SECURE_*` settings, HSTS, CSRF trusted origins for prod; `check --deploy` clean — verified

- `config/settings/prod.py`: `SECURE_SSL_REDIRECT` (probes exempt), HSTS 63 072 000 s with subdomains, secure session and CSRF cookies. `SECURE_PROXY_SSL_HEADER` is deliberately unset: the request scheme comes only from Uvicorn's proxy-header handling, which trusts the edge's fixed address alone (ADR 0018), so a client reaching the backend directly cannot claim HTTPS (`tests/test_settings.py::test_production_takes_the_scheme_from_the_trusted_proxy_only`, `tests/security/test_transport.py::test_the_backend_trusts_forwarded_headers_from_the_edge_address_only`, `tests/security/test_prod_compose.py::test_only_the_edge_address_is_trusted_for_forwarded_headers`; live: `deploy/nginx/check_edge.py --backend`, a forged `X-Forwarded-Proto: https` sent straight to the backend gets the HTTPS redirect). Only `security.W021` (HSTS preload) is silenced, on purpose (ADR 0009).
- `config/settings/base.py:23`: `CSRF_TRUSTED_ORIGINS` is `LATTICE_ALLOWED_ORIGINS`; `config/env.py` `require_production_safe` refuses `http://` origins, `DEBUG`, `*` hosts, weak secrets and a console mailer in production.
- Tests: `tests/test_settings.py::test_production_settings_are_hardened`, `tests/test_env.py::test_production_rejects_unsafe_configuration`, `tests/security/test_transport.py::test_check_deploy_is_clean_under_the_production_settings` (runs `manage.py check --deploy --fail-level WARNING` under `config.settings.prod`), `::test_production_settings_refuse_plain_http_origins`, `::test_csrf_trusted_origins_are_the_allowed_origins`.
- CI: `backend-test` step "Django deployment checks" (`.github/workflows/ci.yml`), asserted by `tests/security/test_supply_chain.py::test_backend_test_job_checks_migrations_and_deploy_settings`.
- The edge adds HSTS to the responses it serves itself (`deploy/nginx/snippets/security-headers.conf`); `deploy/nginx/check_edge.py` checks it on the live edge, `tests/security/test_edge_config.py::test_the_security_headers_snippet` checks the configuration.

### 2. Same-origin everywhere; no CORS middleware; cross-origin requests not granted — verified

- Dev: `frontend/proxy.conf.json` proxies `/api`, `/ws`, `/healthz`, `/readyz` with `changeOrigin: false` *(reviewed)*. Test and prod: the nginx edge serves the app and proxies the API on one origin (ADR 0009).
- Tests: `tests/security/test_transport.py::test_no_cors_package_or_middleware_is_installed`, `::test_a_cross_origin_preflight_is_not_granted`, `::test_a_cross_origin_api_response_grants_nothing`, `::test_refresh_from_a_foreign_origin_is_refused`; `apps/realtime/tests/test_handshake.py::test_origins_outside_the_allowlist_are_refused_before_anything_else`.

### 3. CSP for the SPA from nginx; Django's CSP on API and admin — verified

- `deploy/nginx/snippets/csp.conf`: `default-src 'self'; script-src 'self'; style-src 'self' 'nonce-$request_id'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests`. The `font-src`, `manifest-src`, `form-action` and `upgrade-insecure-requests` directives are stricter additions. No `'unsafe-inline'` fallback is used, so no ADR is needed for it.
- The nonce is `$request_id`, stamped into `<app-root ngCspNonce>` and `<style>` with `sub_filter` in `location = /index.html` (`deploy/nginx/templates/default.conf.template`); client routes fall back to that location through `try_files`. `deploy/nginx/harden-index.mjs` removes Angular's one inline script at image build.
- Static tests: `tests/security/test_edge_config.py::test_the_spa_policy_is_exactly_the_specified_one`, `::test_the_spa_policy_allows_no_inline_scripts_or_eval`, `::test_the_document_gets_the_policy_and_a_per_request_nonce`, `::test_client_routes_fall_back_to_the_document_location`, `::test_every_location_that_adds_headers_repeats_the_security_headers` (nginx drops inherited `add_header` in a block with its own), `::test_proxied_locations_pass_the_backend_headers_through_untouched`, `::test_the_proxy_snippet_neither_adds_nor_hides_headers`.
- Live edge (CI job `edge`): `deploy/nginx/check_edge.py` (directives, no `unsafe`, nonce stamped and different per response, no inline `<script>`), `deploy/nginx/check-csp.mjs` (headless Chromium renders the app with no CSP violation). The fullstack Playwright suite runs through the same edge.
- Django: `config/settings/base.py:317-326` (`SECURE_CSP` `default-src 'none'`, `base-uri`, `form-action`, `frame-ancestors 'none'`) through `ContentSecurityPolicyMiddleware`, plus `common/security.py` for responses produced outside the middleware stack. Tests: `tests/test_security_headers.py` (API, health, 404, disallowed host, 413 from the ASGI body limit). The admin is not installed; `tests/security/test_transport.py::test_the_admin_site_is_not_installed` and `::test_admin_and_schema_paths_are_not_served_and_keep_the_strict_policy` cover `/admin/` (404 with the API policy).

### 4. `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` — verified

- Django: `config/settings/base.py:323-324`; tests `tests/test_security_headers.py::test_every_django_response_carries_the_strict_policy`, `tests/security/test_transport.py::test_django_owns_referrer_policy_and_nosniff`.
- Edge: `deploy/nginx/snippets/security-headers.conf`; `tests/security/test_edge_config.py::test_the_security_headers_snippet`, live in `deploy/nginx/check_edge.py` (`index Referrer-Policy`, `index X-Content-Type-Options`).

## Authentication and sessions

### 5. Refresh token in the host-only `__Host-lattice_rt` HttpOnly cookie; access token never persisted — verified

- `apps/accounts/cookies.py`; `config/settings/base.py:30-31`, `prod.py` (`LATTICE_REFRESH_COOKIE_*`) (dev may switch to a separate non-Secure name only outside production).
- Tests: `apps/accounts/tests/test_cookie_contract.py::test_login_sets_a_host_only_cookie`, `::test_refresh_and_logout_set_and_clear_with_identical_attributes`, `::test_domain_cookie_names_a_sibling_could_inject_are_ignored`; `apps/accounts/tests/test_sessions.py::test_login_sets_hardened_refresh_cookie`; `tests/test_settings.py::test_production_pins_the_host_cookie`; `tests/security/test_auth_settings.py::test_the_refresh_cookie_is_the_host_only_secure_one`; live: `deploy/nginx/check_edge.py` ("refresh cookie is __Host- HttpOnly Secure SameSite=Strict Path=/", no `Domain`).
- Access token in memory only: `frontend/src/app/core/auth/auth.store.ts`; `frontend/src/app/core/auth/auth.store.spec.ts` "never writes the access token to any storage"; `tests/security/test_frontend_sinks.py::test_browser_storage_holds_only_the_theme_preference` (only `app/shared/theme/theme.ts` touches browser storage).

### 6. CSRF enforced on refresh and logout — verified

- `apps/accounts/csrf.py` (Origin allowlist + `X-Lattice-CSRF` header).
- Tests: `apps/accounts/tests/test_csrf.py::test_cookie_endpoints_reject_requests_without_csrf_proof`, `::test_cookie_endpoints_accept_allowed_origin_with_header`; `tests/security/test_transport.py::test_refresh_from_a_foreign_origin_is_refused`; live: `check_edge.py` "refresh without the CSRF header is 403".

### 7. Serialized refresh rotation, grace window, family revocation; logout, reset, password change — verified

- `apps/accounts/sessions.py`, `apps/accounts/locks.py`.
- Tests: `apps/accounts/tests/test_sessions.py::test_refresh_rotates_and_old_access_keeps_working`, `::test_refresh_with_previous_token_in_grace_returns_same_successor`, `::test_refresh_with_previous_token_after_grace_revokes_family`, `::test_refresh_with_older_token_revokes_family_even_inside_grace`, `::test_concurrent_refresh_with_one_token_is_serialised`, `::test_logout_revokes_session_and_clears_cookie`; `apps/accounts/tests/test_passwords.py::test_password_reset_flow_revokes_every_session`, `::test_password_change_rotates_into_a_new_session`; races in `apps/accounts/tests/test_races.py`.

### 8. Account tokens purpose-bound, hashed, single use, consumed transactionally; Argon2; password policy everywhere — verified

- `apps/accounts/tokens.py` (SHA-256 digest stored, `consume_account_token` requires a transaction); `config/settings/base.py:207-222`.
- Tests: `apps/accounts/tests/test_tokens.py` (`test_only_the_sha256_hash_is_stored`, `test_verification_token_is_rejected_by_reset_endpoint`, `test_reset_token_is_rejected_by_verify_endpoint`, `test_consumption_sets_used_at`, `test_consumption_outside_a_transaction_is_a_programming_error`, `test_token_bound_to_the_address_at_issue_time`); `apps/accounts/tests/test_races.py::test_concurrent_issuance_leaves_exactly_one_usable_token`; password policy on register, reset and change: `apps/accounts/tests/test_registration.py::test_register_applies_every_password_validator`, `apps/accounts/tests/test_passwords.py::test_password_reset_applies_password_policy_without_consuming`, `::test_password_change_applies_password_policy`, and the demo seeder `apps/maps/tests/test_seed_demo.py::test_a_weak_password_is_refused`; Argon2: `tests/security/test_auth_settings.py::test_argon2_hashes_every_new_password`, `::test_the_password_policy_has_every_validator`; legacy hash upgrade `apps/accounts/tests/test_races_recovery.py::test_login_upgrades_legacy_hashes_under_the_lock`.

### 9. Invitation tokens hashed, expiring, single use, bound to workspace + email + role, kept out of URLs — verified

- `apps/workspaces/tokens.py` (SHA-256), `apps/workspaces/emails.py:25` (token in the URL fragment `#token=`, never sent to a server); the frontend reads it from the fragment (`frontend/src/app/features/workspaces/data/invitation-token.ts`; kept across sign-in by `frontend/src/app/core/auth/pending-fragment.ts`) and posts it in the request body.
- Tests: `apps/workspaces/tests/test_invitations.py::TestSending::test_invite_returns_the_invitation_and_emails_a_fragment_link`, `TestAccepting::test_expired_invitation_is_rejected`, `::test_revoked_invitation_is_rejected`, `::test_other_user_cannot_reuse_an_accepted_token`, `::test_wrong_account_is_rejected`, `::test_inviter_demoted_before_acceptance_invalidates_it`, `test_concurrent_accepts_create_one_membership`; `apps/workspaces/tests/test_constraints.py::test_token_hash_is_unique`, `::test_str_never_contains_tokens`; `apps/workspaces/tests/test_isolation.py::test_invitation_token_joins_only_its_own_workspace`.

### 10. Email enumeration prevented on register, reset and invitation — verified

- Tests: `apps/accounts/tests/test_enumeration.py::test_register_responses_are_identical` (same response, same hashing work, same number of queued mails), `::test_password_reset_request_responses_are_identical`, `::test_password_reset_request_runs_no_queries` (the lookup runs in the task), `::test_login_failures_cost_the_same`; `apps/workspaces/tests/test_invitations.py::TestEnumeration::test_invite_response_does_not_depend_on_account_existence`, `::test_every_unusable_token_gets_the_same_answer`, `::test_non_member_and_missing_workspace_look_the_same`.
- Timing is made uniform by equal work (one Argon2 operation on every path, no database work in the reset request), which the tests assert; wall-clock timing is not measured *(reviewed: measuring it in CI would be noise)*.

### 11. WebSocket tickets, Origin allowlist, authorization on connect and `auth.renew`, redaction — verified

- `apps/realtime/tickets.py:69` (`GETDEL`), `apps/realtime/origin.py`, `apps/realtime/consumers.py`, `config/log_redaction.py`.
- Tests: `apps/realtime/tests/test_tickets.py::test_every_member_gets_a_ticket_bound_to_user_session_and_map`, `::test_only_the_ticket_hash_is_stored_and_it_expires`, `::test_without_redis_issuing_fails_closed`; `apps/realtime/tests/test_handshake.py::test_a_ticket_is_single_use`, `::test_concurrent_handshakes_with_one_ticket_admit_exactly_one`, `::test_a_ticket_only_opens_its_own_map`, `::test_origins_outside_the_allowlist_are_refused_before_anything_else`, `::test_a_member_removed_after_the_ticket_was_issued_is_refused`; `apps/realtime/tests/test_lifecycle.py::test_a_socket_that_does_not_renew_is_closed`, `::test_auth_renew_re_reads_the_authorization`, `::test_auth_renew_with_a_foreign_or_spent_ticket_closes_the_socket`; `apps/realtime/tests/test_socket_hardening.py::test_auth_renew_must_stay_on_the_same_session`; redaction: `tests/test_log_redaction.py` (incl. `test_real_uvicorn_handshakes_never_log_the_ticket`), `apps/realtime/tests/test_infrastructure.py::test_query_strings_are_redacted`; edge logs: `deploy/nginx/check_edge_logs.py` (CI job `edge`).

### 12. Revocation enforced on REST, catch-up, ticket issue, inbound ops and outbound messages, with periodic revalidation — verified

- REST and catch-up: `apps/maps/tests/test_rbac.py::test_a_removed_member_loses_access_at_once`, `apps/operations/tests/test_rbac.py::test_role_action_matrix` (catch-up and history cases), `::test_a_demoted_editor_is_refused_under_the_lock`, `apps/accounts/tests/test_sessions.py::test_refresh_rejects_deactivated_user`, `apps/exports/tests/test_rbac.py::test_a_removed_member_cannot_export`.
- Ticket issue: `apps/realtime/tests/test_tickets.py::test_outsiders_and_unknown_maps_get_404`, `::test_archived_maps_get_no_ticket`.
- Sockets (membership, role, account, session, archive): `apps/realtime/tests/test_revocation.py` (`test_a_removed_member_is_closed_while_editing`, `test_a_stale_authorization_is_re_read_before_an_inbound_frame`, `test_a_stale_authorization_is_re_read_before_an_outbound_broadcast`, `test_archiving_closes_every_socket_of_the_map`, `test_a_deactivated_account_is_closed`), `apps/realtime/tests/test_revocation_wiring.py` (`test_a_role_change_downgrades_an_editing_socket_in_place`, `test_logout_closes_the_sockets_of_that_session`, `test_a_password_change_closes_every_socket_of_the_user`, `test_deleting_the_workspace_closes_every_members_socket`), `apps/realtime/tests/test_session_races.py`, `apps/realtime/tests/test_outbound_gate.py`.
- Periodic revalidation: `apps/realtime/tests/test_lifecycle.py::test_periodic_revalidation_refreshes_the_socket_lease`, `::test_a_database_outage_during_revalidation_closes_with_try_again_later`.

## Authorization and input

### 13. Role/action matrix, object-level permissions, tenant-filtered lists, writable allowlists — verified

- Tests: `apps/workspaces/tests/test_rbac.py::test_role_action_matrix`, `apps/maps/tests/test_rbac.py::test_role_action_matrix`, `apps/operations/tests/test_rbac.py::test_role_action_matrix` (referenced resources: `::test_malformed_and_foreign_map_ids_are_404_before_validation`), `apps/exports/tests/test_rbac.py::test_export_matrix`, `apps/maps/tests/test_duplicate.py::test_duplicate_matrix`; tenant filtering: `apps/workspaces/tests/test_isolation.py::test_lists_contain_only_the_callers_tenants`, `::test_owner_cannot_reach_another_tenant`; writable fields: `apps/accounts/tests/test_profile.py::test_patch_updates_only_allowlisted_fields`, `apps/workspaces/tests/test_workspaces.py::test_rename_without_writable_fields_changes_nothing`; default deny: `tests/security/test_auth_settings.py::test_everything_requires_authentication_unless_a_view_opts_out`.

### 14. Limits from 2.3 on REST and WS alike — verified

| Limit | Where | Tests |
| ----- | ----- | ----- |
| text, label, style/settings JSON bytes | `apps/maps/limits.py`, `apps/operations/schemas.py` | `apps/operations/tests/test_applier.py::test_create_respects_depth_node_text_and_style_limits`, `::test_update_style_rejections`, `apps/operations/tests/test_schemas.py::TestLimits`, `apps/maps/tests/test_limits.py` |
| nodes, links, depth | `apps/maps/limits.py`, `apps/maps/selectors.py` | `apps/operations/tests/test_inverse_guards.py::test_link_restore_respects_the_link_limit`, `apps/maps/tests/test_selectors.py::test_walks_ignore_a_lowered_admission_depth`, `apps/maps/tests/test_duplicate.py::test_limits_are_enforced` |
| maps per workspace | `apps/maps/services.py` | `apps/maps/tests/test_services.py::test_maps_per_workspace_limit`, `apps/maps/tests/test_api.py::test_create_map_reports_the_workspace_limit`, `apps/maps/tests/test_duplicate_race.py` |
| sockets per user | `apps/realtime/sockets.py` | `apps/realtime/tests/test_handshake.py::test_parallel_handshakes_cannot_exceed_the_limit`, `apps/realtime/tests/test_socket_hardening.py::test_sockets_that_lost_their_lease_cannot_exceed_the_limit` |
| JSON nesting (max 32 containers) | `common/parsers.py` `BoundedJSONParser`, the only parser (`REST_FRAMEWORK["DEFAULT_PARSER_CLASSES"]`); deeper bodies are 400 `MALFORMED_REQUEST`, not a 500 | `tests/contract/test_regressions.py::test_deeply_nested_json_bodies_are_rejected_as_malformed`, `::test_every_json_endpoint_rejects_deep_nesting`, `::test_nesting_up_to_the_limit_is_accepted`, `tests/security/test_auth_settings.py::test_bodies_are_json_only_and_depth_bounded` |
| page size (max 500) | `common/pagination.py:42` | `tests/test_pagination.py::test_page_size_is_capped` |
| WS frame 64 KiB | `backend/Dockerfile` `--ws-max-size 65536`, `apps/realtime/schemas.py` | `apps/realtime/tests/test_infrastructure.py::test_uvicorn_caps_websocket_frames_at_64_kb`, `apps/realtime/tests/test_messages.py::test_frames_above_64_kb_close_the_socket` |
| REST body 256 KiB | `config/settings/base.py:109`, `common/asgi.py`, nginx `client_max_body_size 256k` | `tests/test_asgi_body_limit.py`, `tests/security/test_edge_config.py::test_the_edge_body_limit_matches_django`, live `check_edge.py` "300 kB POST is rejected with 413" |
| lock and statement timeouts | `common/db.py` `apply_timeouts` (2 s / 5 s) | `apps/accounts/tests/test_bounded_locks.py::test_the_timeouts_end_with_the_transaction`, `apps/operations/tests/test_concurrency.py::test_a_held_map_lock_times_out_as_map_busy`, `apps/workspaces/tests/test_busy.py` |

### 15. Rate limits on login, register, verification resend, password reset, invitation, duplicate, op submission and presence — verified

Inventory, enforced by `tests/security/test_throttle_inventory.py::test_throttled_endpoints_are_exactly_the_reviewed_ones` (fails when an endpoint gains or loses a throttle) and `::test_every_configured_rate_is_used_and_every_scope_has_one`:

| Scope | Endpoint | Rate | Key | Behaviour test |
| ----- | -------- | ---- | --- | -------------- |
| `login_ip` + `login_email` | `POST /auth/login/` | 10/15 min, 5/15 min | client IP; email digest | `apps/accounts/tests/test_throttling.py::test_login_is_limited_to_ten_attempts_per_ip`, `::test_login_is_limited_to_five_attempts_per_email`, `apps/accounts/tests/test_races.py::test_parallel_logins_cannot_exceed_the_last_quota_slot` |
| `register` | `POST /auth/register/` | 10/h | IP | `::test_register_is_limited_per_ip` |
| `verify_resend` | `POST /auth/verify-email/resend/` | 5/h | user | `::test_verification_resend_is_limited_per_user` |
| `password_reset_ip` + `password_reset_email` | `POST /auth/password-reset/request/` | 10/h, 5/h | IP; email digest | `::test_password_reset_request_is_limited_per_email_and_ip` |
| `token_confirm` | `POST /auth/verify-email/`, `POST /auth/password-reset/confirm/` | 30/h | IP | `::test_token_confirmation_is_limited_per_ip` |
| `password_change` | `POST /auth/password/change/` | 10/h | user | `::test_password_change_is_limited_per_user` |
| `invitation` | `POST /workspaces/{slug}/invitations/` | 30/h | user | `apps/workspaces/tests/test_invitations.py::TestSending::test_sending_is_throttled_per_user` |
| `invitation_accept` | `POST /invitations/accept/` | 30/h | user | `TestAccepting::test_acceptance_is_throttled_per_user` |
| `map_duplicate` | `POST /maps/{id}/duplicate/` | 30/h | user | `apps/maps/tests/test_duplicate.py::test_duplicates_are_throttled_per_user` |
| `map_export` | `GET /maps/{id}/export/` | 60/10 min (+2 concurrent) | user | `apps/exports/tests/test_api.py::test_exports_are_throttled_per_user`, `::test_the_default_export_rate` |
| `realtime_ticket` | `POST /realtime/tickets/` | 60/min | user | `apps/realtime/tests/test_tickets.py::test_tickets_are_throttled_per_user` |
| `operations` (token bucket) | `POST /maps/{id}/operations/`, `/undo/`, `/redo/`, WS `op.submit` | 20/s, burst 50 per user, also per connection | user, connection | `apps/operations/tests/test_throttles.py`, `apps/realtime/tests/test_rate_limits.py::test_rest_and_socket_operations_draw_from_one_user_bucket`, `::test_a_socket_operation_also_charges_the_connection_bucket`, `tests/test_ratelimit.py` |
| presence (token bucket) | WS `presence.update` | 10/s, burst 10 per connection | connection | `apps/realtime/tests/test_rate_limits.py::test_presence_updates_have_their_own_bucket` |
| socket frames | every inbound WS frame | 40/s, burst 80; control 1/s, burst 5; abuse close 4429 after 50 refusals in 10 s | connection | `apps/realtime/tests/test_rate_limits.py::test_sustained_abuse_closes_the_socket_with_4429`, `apps/realtime/tests/test_socket_hardening.py::test_ordinary_heartbeats_presence_and_editing_are_not_throttled` |

All throttles fail closed with 503 when Redis is unavailable (`apps/accounts/tests/test_throttling.py::test_throttle_fails_closed_with_503_when_redis_is_down`, `apps/operations/tests/test_throttles.py::test_an_unreachable_redis_answers_503`) and ignore `X-Forwarded-For` (`::test_forwarded_for_header_does_not_change_the_client_identity`, `NUM_PROXIES = 0`). Rates are in `config/settings/base.py:279-296`; buckets in `base.py:193-196`.

### 16. Style allowlist; https avatars; same-origin bearer; no `innerHTML`; escaped Markdown; validated SVG attributes — verified

- Style and settings documents: `apps/operations/schemas.py:271-300` (`extra="forbid"`, `#rrggbb` colours, icon/layout/theme enums). Tests: `tests/security/test_input_allowlists.py::test_styles_accept_only_allowlisted_keys_and_values`, `::test_map_settings_accept_only_allowlisted_keys_and_values`, `apps/operations/tests/test_schemas.py::TestConformance::test_invalid_values_are_rejected` (shared fixtures also drive the frontend validators).
- Avatars: `apps/accounts/models.py:26` (`URLValidator(schemes=["https"])`); `tests/security/test_input_allowlists.py::test_avatar_urls_must_be_https`, `apps/accounts/tests/test_profile.py` (http, `javascript:`, `data:` rejected); client guard `frontend/src/app/core/http/response-guards.ts` (`isHttpsUrl`) with its spec.
- Bearer only to same-origin API URLs: `frontend/src/app/core/http/api-url.spec.ts` "recognizes only same-origin URLs under the API path", `frontend/src/app/core/http/auth.interceptor.spec.ts`.
- No HTML-string sinks, sanitizer bypass or code evaluation in application code: `tests/security/test_frontend_sinks.py::test_no_html_string_sinks_or_sanitizer_bypass`, `::test_no_code_evaluation`. User text is bound only with interpolation; the CSP forbids inline script as a second line.
- Markdown export escaped: `apps/exports/renderers.py:78` `escape_markdown`; `apps/exports/tests/test_renderers.py::test_hostile_text_cannot_open_markdown_or_html_structure`, `apps/exports/tests/test_api.py::test_hostile_text_is_escaped_end_to_end`.
- SVG attributes only from validated values: `frontend/src/app/features/map-editor/canvas/scene.spec.ts` "accepts only #rrggbb colours", "accepts only known icons, themes and layouts"; PNG export snapshot drops scripts, style elements and external references (`frontend/src/app/features/export/png/svg-snapshot.spec.ts`).

### 17. No raw SQL except the reviewed CTE and constraint DDL; ordering fields allowlisted — verified (ADR 0018)

Raw SQL inventory (application code), pinned by `tests/security/test_raw_sql.py::test_sql_runs_only_at_the_reviewed_call_sites` and `::test_the_sql_constants_are_the_reviewed_ones`; every statement is a constant with separate parameters (`::test_sql_text_is_never_built_from_values`), no `QuerySet.raw`/`extra`/`RawSQL` (`::test_no_queryset_raw_extra_or_rawsql`):

| Call site | Statement | Why raw |
| --------- | --------- | ------- |
| `apps/maps/selectors.py` `_SUBTREE_SQL`, `_DEPTH_SQL` via `_execute` | recursive CTEs (subtree walk, depth) | allowed by the item |
| `apps/maps/locking.py` `_MAP_MEMBER_SQL`, `_WORKSPACE_MEMBER_SQL` via `_role` | membership lookup `FOR SHARE OF m FOR KEY SHARE OF u` | the ORM cannot lock different tables with different strengths in one statement |
| `apps/accounts/locks.py` `share_live_session` | `SELECT 1 ... FOR SHARE` on the session | the ORM has no `FOR SHARE` |
| `common/db.py` `apply_timeouts` | `set_config('lock_timeout', %s, true), set_config('statement_timeout', %s, true)` | transaction-local timeouts (item 14) |
| `apps/maps/locking.py` `transaction_isolation` | `SELECT current_setting('transaction_isolation')` | lets a nested snapshot read know whether it must lock the map row (`apps/maps/selectors.py`) |
| `common/health.py` `check_database` | `SELECT 1` | readiness probe |

Migrations: SQL only in `maps/0002_constraint_ddl`, `operations/0002_constraint_ddl` (composite FKs, root trigger), `workspaces/0002_constraint_triggers`, `0003_serialize_owner_check`, `0004_document_owner_check_lock_order` (deferred owner-check trigger and its comment), all reversible; one `RunPython` in `accounts/0002_one_open_token_per_purpose` (`::test_sql_and_python_run_only_in_the_reviewed_migrations`, `::test_reviewed_sql_migrations_can_be_reversed`).

Ordering: `common/pagination.py` accepts only a view's `ordering_fields`; `tests/test_pagination.py::test_ordering_outside_the_allowlist_is_rejected`, `tests/security/test_raw_sql.py::test_ordering_allowlists_name_concrete_non_null_fields`, `::test_ordering_outside_the_allowlist_is_a_422`. Sorting inside services uses fixed field names only *(reviewed)*.

Status: section 9 allows only the recursive CTE and the constraint DDL. The row-lock, timeout, isolation-level and health statements above go beyond that wording; [ADR 0018](adr/0018-release-decisions-and-accepted-deviations.md) (decision 2) accepts exactly these statements, explains why the ORM cannot express them without stronger locks, and requires an ADR change for any new one. They are constant, parametrised and pinned by the tests below, and `CONTRIBUTING.md` section “Raw SQL” documents the inventory. The item is verified on the strength of that ADR (P6-SEC-01, closed); the ordering part is verified by tests. Tests: `tests/security/test_raw_sql.py::test_sql_runs_only_at_the_reviewed_call_sites`, `::test_the_sql_constants_are_the_reviewed_ones`, `::test_sql_text_is_never_built_from_values`, `::test_no_queryset_raw_extra_or_rawsql`, `::test_sql_and_python_run_only_in_the_reviewed_migrations`, and `::test_reviewed_sql_migrations_can_be_reversed`.

### 18. Exports from one consistent snapshot, bounded by the map size limit — verified

- `apps/exports/selectors.py` (title, membership and snapshot read in one database snapshot), `apps/exports/concurrency.py` (concurrent slots).
- Tests: `apps/exports/tests/test_consistency.py::test_export_ignores_a_writer_committing_midway`, `::test_without_one_snapshot_the_export_would_mix_states`, `apps/exports/tests/test_api.py::test_exports_are_bounded_by_the_map_size_limits`, `::test_a_10000_node_map_with_a_depth_256_chain_exports`, `apps/exports/tests/test_streaming.py::test_oversized_maps_are_refused_before_their_rows_are_loaded`.

## Supply chain, CI and release

### 19. Exact pins, frozen lockfiles, `pip-audit` and `npm audit --audit-level=high` on every PR and nightly — verified

- Tests: `tests/security/test_supply_chain.py::test_python_dependencies_are_exact_pins`, `::test_npm_dependencies_are_exact_pins` (`frontend`, `tools/codegen`), `::test_installs_use_the_frozen_lockfiles` (every `uv sync` uses `--locked`, no `npm install`), `::test_the_audit_runs_on_every_pull_request_and_nightly`, `::test_only_the_audit_runs_on_the_schedule`.
- CI uses `uv sync --locked`, which fails when the lock is out of date; it is at least as strict as `--frozen`. The audit job exports the locked requirements (`uv export --locked`) and runs `pip-audit --require-hashes`, then `npm audit --audit-level=high` in `frontend` and `tools/codegen`. `.npmrc` files set `strict-allow-scripts=true`.

### 20. Actions pinned by full SHA; `permissions: contents: read`; no `pull_request_target`; no secrets for forks — verified

- Tests: `tests/security/test_supply_chain.py::test_every_action_is_pinned_by_full_commit_sha`, `::test_the_default_token_is_read_only_everywhere`, `::test_no_privileged_triggers` (`pull_request_target`, `workflow_run`), `::test_no_secrets_reach_any_job` (no `secrets.` reference at all), `::test_checkouts_do_not_persist_the_token`, `::test_ci_is_the_only_workflow`.

### 21. Secrets only via env; `.env` gitignored; `.env.example` complete — verified

- `config/env.py` (pydantic-settings, secrets as `SecretStr`, masked in `repr`: `tests/test_env.py::test_secrets_are_masked_in_repr`, `::test_invalid_values_are_rejected_without_echoing_them`).
- Tests: `tests/security/test_supply_chain.py::test_env_files_are_ignored_and_the_example_is_not`, `::test_env_example_lists_every_backend_variable` (every `EnvSettings` field), `::test_env_example_lists_every_compose_variable` (`compose.yaml`, `compose.test.yaml`), `::test_env_example_holds_no_real_looking_secret`. CI and test settings use throwaway values only.

### 22. Migrations from a clean database; `makemigrations --check`; expand/contract — verified

- CI `backend-test`: `manage.py migrate --noinput` on an empty PostgreSQL before the tests, then `makemigrations --check --dry-run` (`tests/security/test_supply_chain.py::test_backend_test_job_checks_migrations_and_deploy_settings`). The pytest run itself also creates the test database from the migrations.
- `tests/security/test_raw_sql.py::test_no_migration_drops_or_renames_schema` guards against `DeleteModel`, `RemoveField`, `RenameField`, `RenameModel` and `AlterModelTable`.
- `CONTRIBUTING.md` section “Schema changes (expand/contract)” documents the staged release rule and the reviewed guard exception requirement.
- The guard catches drops and renames. The other destructive shapes the rule names (adding `NOT NULL` without a default, narrowing a type) are `AlterField`/`AddField` changes that the test cannot tell apart from safe ones; they are enforced by review under that section *(reviewed)*. No migration so far contains either.

### 23. Backup (`pg_dump`) and restore tested in CI; documented release rollback — verified

- `tasks.py` targets `backup` (`pg_dump --format=custom` inside the `db` container, header check and `pg_restore --list` before success, never overwrites) and `restore`. Restore refuses without `--yes` and checks the database name and the dump (`pg_restore --list`) before it stops anything. It then stops the application services and restores into a staging database in one transaction; a failure there drops the staging copy and leaves the live database unchanged. The swap is one transaction that closes the live database to connections and renames it to `<name>_pre_<UTC time>`, then renames the staging copy into place; a failing swap rolls both renames back. Recovery copies are kept, never dropped. Services stay stopped afterwards unless `--start` is given, which restarts only the services that were running, and only after full success. Database names reach SQL only as psql variables. Tests: `tests/test_tasks_release.py` (`::test_database_commands_run_inside_the_db_container_without_credentials`, `::test_restore_swaps_the_databases_in_one_transaction_and_keeps_the_previous_one`, `::test_database_names_are_quoted_by_psql_never_pasted_into_sql`, `::test_scripts_validate_the_database_name_first`, `::test_restore_checks_name_and_dump_before_stopping_anything`, `::test_a_failed_restore_keeps_the_live_database_and_leaves_services_stopped`, `::test_a_failed_preflight_stops_nothing`, `::test_a_failed_redis_flush_is_reported_and_starts_nothing`, `::test_restore_starts_nothing_by_default_and_names_the_next_command`, `::test_restore_with_start_restarts_only_what_was_running`, `::test_an_existing_backup_is_never_overwritten`, `::test_restore_refuses_without_confirmation`, `::test_restore_rejects_a_file_that_is_not_a_dump`, `::test_fingerprints_are_parsed_and_compared_per_table`). `tests/test_tasks_restore_script.py` runs the real restore script against stub database tools: each run uses its own staging name and never drops a database it did not create, and after a swap error the script re-reads the catalog to tell a committed swap from an unchanged or unknown outcome.
- CI job `prod-smoke` (`uv run tasks.py prod-smoke`, asserted by `tests/security/test_supply_chain.py::test_ci_smoke_tests_the_production_stack_with_a_backup_round_trip`) builds and starts `compose.prod.yaml` with throwaway values and runs the edge checks, a non-root check of every service, the Uvicorn worker count and trusted address, and `check --deploy`. It then seeds data, fingerprints the database (row count and checksum of every table, every sequence position), takes a backup, destroys the database container and its volume, starts an empty database, restores, and requires identical fingerprints and identical map snapshots served through the edge. It also restores a copy of the dump with its last 64 bytes cut off: the preflight passes, the staging restore must fail, and the live database must keep an identical fingerprint. It ends with `down --volumes` and fails if anything of the project is left behind. A local run restored 18 tables, 164 rows and 8 sequences identically.
- `compose.prod.yaml` is checked statically by `tests/security/test_prod_compose.py` (immutable required image tags, only the edge publishes ports, internal data network, secrets required, locked-down non-root containers, migrations before the application) and validated by the `images` job.
- Rollback: `docs/operations.md`, "Release and rollback": images carry an immutable release tag, schema changes follow expand/contract (`CONTRIBUTING.md`), so the previous tag runs on the expanded schema; restoring the backup taken before an upgrade is the last resort. *(reviewed)* The procedure is reviewed, not tested: with only one release so far, a rollback across two real schema versions has not been exercised (`docs/operations.md`, "What is tested, and what is not").

## Gaps

| Id | Item | Gap | Proposed resolution |
| -- | ---- | --- | ------------------- |
| P6-SEC-01 | 17 | Raw SQL exists outside the two allowed categories: row-level lock reads (`apps/maps/locking.py`, `apps/accounts/locks.py`), transaction-local timeouts (`common/db.py`), an isolation-level read and the health probe. All are constant, parametrised and pinned by `tests/security/test_raw_sql.py`. | Closed: accepted in [ADR 0018](adr/0018-release-decisions-and-accepted-deviations.md), which names the lock reads, `set_config` timeouts, isolation-level read and health probe. The inventory in `CONTRIBUTING.md` and `tests/security/test_raw_sql.py` is the evidence; no code change needed. |
| P6-SEC-02 | 22 | The expand/contract rule for destructive schema changes was not documented; only the guard test enforced "nothing destructive yet". | Closed: `CONTRIBUTING.md` “Schema changes (expand/contract)” plus `tests/security/test_raw_sql.py::test_no_migration_drops_or_renames_schema`; `NOT NULL`/type narrowing are review-enforced. |

Item 17 is the one place where the code differs from section 9 as written (P6-SEC-01); ADR 0018 accepts that difference, and the tests pin it. No item needed a strict `xfail`: apart from it, no behaviour was found that contradicts section 9. Counts: 23 verified, 0 gaps open, 0 deferred.

## Follow-ups (not gaps)

- `deploy/nginx/check_edge.py` checks the CSP on `/` only. A live check that a client route (`/workspaces/x`) carries the same CSP and that a proxied `/api/` response keeps Django's `default-src 'none'` would make the static checks in `tests/security/test_edge_config.py` redundant at runtime too.
- With `img-src 'self' data: blob:`, an https avatar on another host is blocked by the browser and the avatar falls back to initials. This is safe; serving avatars from the app origin (or an explicit image origin in the CSP) is a product decision.
