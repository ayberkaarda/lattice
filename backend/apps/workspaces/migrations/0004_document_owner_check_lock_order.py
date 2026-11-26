# Documents the lock-order contract of the owner check in the database itself
# (visible with \df+ / pg_description), next to the function maintainers edit.
#
# workspaces_check_has_owner() locks the workspace row when it runs (at commit,
# or earlier under SET CONSTRAINTS IMMEDIATE). Every writer of memberships must
# therefore lock the workspace row first, as apps/workspaces/services.py does.
# A writer that changes membership rows before taking the workspace lock can
# deadlock with the services; PostgreSQL then aborts one transaction and the
# owner invariant still holds. Such direct writes are not a supported path.

from django.db import migrations

COMMENT = (
    "Deferred owner check: rejects a commit that leaves an existing workspace without an "
    "owner. Locks the workspace row (FOR NO KEY UPDATE). Every membership writer must lock "
    "the workspace row first (see apps/workspaces/services.py); writers that lock membership "
    "rows first can deadlock and are not supported."
)


class Migration(migrations.Migration):

    dependencies = [
        ('workspaces', '0003_serialize_owner_check'),
    ]

    operations = [
        migrations.RunSQL(
            sql=f"COMMENT ON FUNCTION workspaces_check_has_owner() IS '{COMMENT}'",
            reverse_sql="COMMENT ON FUNCTION workspaces_check_has_owner() IS NULL",
        ),
    ]
