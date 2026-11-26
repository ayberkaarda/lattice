# At most one open (unused, unrevoked) account token per user and purpose.
# Older duplicates, which concurrent issuance could leave behind, are revoked
# first so the constraint can be created on existing data.

from django.db import migrations, models
from django.db.backends.base.schema import BaseDatabaseSchemaEditor
from django.db.migrations.state import StateApps
from django.db.models import OuterRef, Subquery
from django.utils import timezone


def revoke_older_open_duplicates(apps: StateApps, schema_editor: BaseDatabaseSchemaEditor) -> None:
    AccountToken = apps.get_model("accounts", "AccountToken")
    open_tokens = AccountToken.objects.filter(used_at__isnull=True, revoked_at__isnull=True)
    newest = (
        open_tokens.filter(user_id=OuterRef("user_id"), purpose=OuterRef("purpose"))
        .order_by("-created_at", "-id")
        .values("id")[:1]
    )
    open_tokens.exclude(id=Subquery(newest)).update(revoked_at=timezone.now())


class Migration(migrations.Migration):

    dependencies = [
        ('accounts', '0001_initial'),
    ]

    operations = [
        migrations.RunPython(revoke_older_open_duplicates, migrations.RunPython.noop),
        migrations.RemoveIndex(
            model_name='accounttoken',
            name='accounts_token_user_open',
        ),
        migrations.AddConstraint(
            model_name='accounttoken',
            constraint=models.UniqueConstraint(condition=models.Q(('revoked_at__isnull', True), ('used_at__isnull', True)), fields=('user', 'purpose'), name='accounts_token_one_open_per_purpose'),
        ),
    ]
