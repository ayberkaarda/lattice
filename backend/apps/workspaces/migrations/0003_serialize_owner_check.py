# Reviewed constraint DDL: make the deferred owner check safe under concurrency.
#
# The 0002 check read memberships without any common lock, so two sessions
# demoting or deleting different owners of one workspace could each still see
# the other's owner and both commit, leaving none. The check now:
#
# 1. locks the workspace row (FOR NO KEY UPDATE, which does not block foreign
#    key inserts), so owner checks of one workspace run one at a time; a
#    workspace that no longer exists (deleted in this or a committed
#    transaction) needs no owner;
# 2. under READ COMMITTED, then re-reads memberships in a new statement, which
#    sees everything committed by the session that held the lock before;
# 3. under REPEATABLE READ / SERIALIZABLE (fixed snapshot), locks the owner rows
#    FOR SHARE, so an owner row changed by a concurrent committed transaction
#    raises a serialization failure instead of being trusted.
#
# Lock order matches the services (workspace row first; services already hold
# it when the check runs at commit), so service transactions cannot deadlock
# on it. Errors still use SQLSTATE 23514 (check_violation).
#
# Contract (also stored as the function comment by 0004): every membership
# writer must lock the workspace row first; direct writers that lock membership
# rows first can deadlock with the services and are not a supported path.

from django.db import migrations

FORWARD = """
CREATE OR REPLACE FUNCTION workspaces_check_has_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    target uuid;
    has_owner boolean;
BEGIN
    IF TG_TABLE_NAME = 'workspaces_workspace' THEN
        target := NEW.id;
    ELSE
        target := OLD.workspace_id;
    END IF;
    PERFORM 1 FROM workspaces_workspace WHERE id = target FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF current_setting('transaction_isolation') = 'read committed' THEN
        has_owner := EXISTS (
            SELECT 1 FROM workspaces_membership
            WHERE workspace_id = target AND role = 'owner'
        );
    ELSE
        has_owner := EXISTS (
            SELECT 1 FROM workspaces_membership
            WHERE workspace_id = target AND role = 'owner'
            FOR SHARE
        );
    END IF;
    IF NOT has_owner THEN
        RAISE EXCEPTION 'workspaces_workspace_has_owner: workspace % must keep an owner', target
            USING ERRCODE = 'check_violation',
                  CONSTRAINT = 'workspaces_workspace_has_owner';
    END IF;
    RETURN NULL;
END;
$$;
"""

BACKWARD = """
CREATE OR REPLACE FUNCTION workspaces_check_has_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    target uuid;
BEGIN
    IF TG_TABLE_NAME = 'workspaces_workspace' THEN
        target := NEW.id;
    ELSE
        target := OLD.workspace_id;
    END IF;
    IF EXISTS (SELECT 1 FROM workspaces_workspace WHERE id = target)
       AND NOT EXISTS (
           SELECT 1 FROM workspaces_membership
           WHERE workspace_id = target AND role = 'owner'
       ) THEN
        RAISE EXCEPTION 'workspaces_workspace_has_owner: workspace % must keep an owner', target
            USING ERRCODE = 'check_violation',
                  CONSTRAINT = 'workspaces_workspace_has_owner';
    END IF;
    RETURN NULL;
END;
$$;
"""


class Migration(migrations.Migration):

    dependencies = [
        ('workspaces', '0002_constraint_triggers'),
    ]

    operations = [
        migrations.RunSQL(sql=FORWARD, reverse_sql=BACKWARD),
    ]
