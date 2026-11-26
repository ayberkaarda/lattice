# Reviewed constraint DDL that Django cannot express:
#
# * workspaces_workspace_has_owner / workspaces_membership_keeps_owner:
#   deferred constraint triggers that reject a commit leaving an existing
#   workspace without an owner membership (a new workspace without its first
#   owner, or demoting, moving or deleting the last owner). Deleting the
#   workspace itself is allowed. The service layer prevents this under a row
#   lock; these triggers are the database backstop.
# * workspaces_workspace_slug_immutable: rejects any change of a slug.
#
# Errors use SQLSTATE 23514 (check_violation), surfaced as IntegrityError.

from django.db import migrations

FORWARD = """
CREATE FUNCTION workspaces_check_has_owner() RETURNS trigger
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

CREATE CONSTRAINT TRIGGER workspaces_workspace_has_owner
    AFTER INSERT ON workspaces_workspace
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION workspaces_check_has_owner();

CREATE CONSTRAINT TRIGGER workspaces_membership_keeps_owner
    AFTER UPDATE OF role, workspace_id OR DELETE ON workspaces_membership
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION workspaces_check_has_owner();

CREATE FUNCTION workspaces_reject_slug_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.slug IS DISTINCT FROM OLD.slug THEN
        RAISE EXCEPTION 'workspaces_workspace_slug_immutable: slugs cannot change'
            USING ERRCODE = 'check_violation',
                  CONSTRAINT = 'workspaces_workspace_slug_immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER workspaces_workspace_slug_immutable
    BEFORE UPDATE OF slug ON workspaces_workspace
    FOR EACH ROW EXECUTE FUNCTION workspaces_reject_slug_change();
"""

BACKWARD = """
DROP TRIGGER workspaces_workspace_slug_immutable ON workspaces_workspace;
DROP FUNCTION workspaces_reject_slug_change();
DROP TRIGGER workspaces_membership_keeps_owner ON workspaces_membership;
DROP TRIGGER workspaces_workspace_has_owner ON workspaces_workspace;
DROP FUNCTION workspaces_check_has_owner();
"""


class Migration(migrations.Migration):

    dependencies = [
        ('workspaces', '0001_initial'),
    ]

    operations = [
        migrations.RunSQL(sql=FORWARD, reverse_sql=BACKWARD),
    ]
