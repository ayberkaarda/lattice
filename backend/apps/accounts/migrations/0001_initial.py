# Initial accounts schema. The citext extension backs every case-insensitive
# column (common.fields) and must exist before the first such table.

import apps.accounts.models
import common.fields
import django.core.validators
import django.db.models.deletion
import django.db.models.functions.text
import django.db.models.lookups
import django.utils.timezone
import uuid
from django.conf import settings
from django.contrib.postgres.operations import CITextExtension
from django.db import migrations, models


class Migration(migrations.Migration):

    initial = True

    dependencies = [
    ]

    operations = [
        CITextExtension(),
        migrations.CreateModel(
            name='User',
            fields=[
                ('password', models.CharField(max_length=128, verbose_name='password')),
                ('last_login', models.DateTimeField(blank=True, null=True, verbose_name='last login')),
                ('id', models.UUIDField(default=uuid.uuid7, editable=False, primary_key=True, serialize=False)),
                ('email', common.fields.CIEmailField(max_length=254, unique=True)),
                ('display_name', models.CharField(max_length=100)),
                ('avatar_url', models.TextField(blank=True, null=True, validators=[django.core.validators.URLValidator(schemes=['https'])])),
                ('preferences', models.JSONField(blank=True, default=dict)),
                ('is_email_verified', models.BooleanField(default=False)),
                ('is_active', models.BooleanField(default=True)),
                ('created_at', models.DateTimeField(default=django.utils.timezone.now, editable=False)),
            ],
            options={
                'db_table': 'accounts_user',
                'constraints': [models.CheckConstraint(condition=django.db.models.lookups.Exact(models.Func(models.F('preferences'), function='jsonb_typeof', output_field=models.TextField()), models.Value('object')), name='accounts_user_preferences_is_object'), models.CheckConstraint(condition=models.Q(('avatar_url__isnull', True), ('avatar_url__startswith', 'https://'), _connector='OR'), name='accounts_user_avatar_url_https'), models.CheckConstraint(condition=models.Q(('display_name__regex', '\\S')), name='accounts_user_display_name_not_blank')],
            },
            managers=[
                ('objects', apps.accounts.models.UserManager()),
            ],
        ),
        migrations.CreateModel(
            name='AccountToken',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid7, editable=False, primary_key=True, serialize=False)),
                ('purpose', models.CharField(choices=[('verify_email', 'Verify email'), ('reset_password', 'Reset password')], max_length=32)),
                ('token_hash', models.BinaryField(max_length=32, unique=True)),
                ('email', common.fields.CIEmailField(max_length=254)),
                ('created_at', models.DateTimeField(default=django.utils.timezone.now, editable=False)),
                ('expires_at', models.DateTimeField()),
                ('used_at', models.DateTimeField(blank=True, null=True)),
                ('revoked_at', models.DateTimeField(blank=True, null=True)),
                ('user', models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, related_name='account_tokens', to=settings.AUTH_USER_MODEL)),
            ],
            options={
                'db_table': 'accounts_account_token',
                'indexes': [models.Index(condition=models.Q(('revoked_at__isnull', True), ('used_at__isnull', True)), fields=['user', 'purpose'], name='accounts_token_user_open'), models.Index(fields=['expires_at'], name='accounts_token_expires')],
                'constraints': [models.CheckConstraint(condition=models.Q(('purpose__in', ['verify_email', 'reset_password'])), name='accounts_token_purpose_valid'), models.CheckConstraint(condition=django.db.models.lookups.Exact(django.db.models.functions.text.Length('token_hash'), 32), name='accounts_token_hash_length'), models.CheckConstraint(condition=models.Q(('expires_at__gt', models.F('created_at'))), name='accounts_token_expires_after_creation')],
            },
        ),
        migrations.CreateModel(
            name='AuthSession',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid7, editable=False, primary_key=True, serialize=False)),
                ('current_jti', models.UUIDField(unique=True)),
                ('current_issued_at', models.DateTimeField()),
                ('previous_jti', models.UUIDField(blank=True, null=True)),
                ('previous_valid_until', models.DateTimeField(blank=True, null=True)),
                ('expires_at', models.DateTimeField()),
                ('revoked_at', models.DateTimeField(blank=True, null=True)),
                ('revoke_reason', models.CharField(blank=True, choices=[('logout', 'Logout'), ('reuse_detected', 'Refresh token reuse'), ('password_reset', 'Password reset'), ('password_change', 'Password change')], max_length=32)),
                ('created_at', models.DateTimeField(default=django.utils.timezone.now, editable=False)),
                ('last_refreshed_at', models.DateTimeField(blank=True, null=True)),
                ('user', models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, related_name='auth_sessions', to=settings.AUTH_USER_MODEL)),
            ],
            options={
                'db_table': 'accounts_auth_session',
                'indexes': [models.Index(condition=models.Q(('revoked_at__isnull', True)), fields=['user'], name='accounts_session_user_active'), models.Index(fields=['expires_at'], name='accounts_session_expires')],
                'constraints': [models.CheckConstraint(condition=models.Q(models.Q(('previous_jti__isnull', True), ('previous_valid_until__isnull', True)), models.Q(('previous_jti__isnull', False), ('previous_valid_until__isnull', False)), _connector='OR'), name='accounts_session_previous_pair'), models.CheckConstraint(condition=models.Q(models.Q(('revoke_reason', ''), ('revoked_at__isnull', True)), models.Q(('revoked_at__isnull', False), models.Q(('revoke_reason', ''), _negated=True)), _connector='OR'), name='accounts_session_revoked_pair'), models.CheckConstraint(condition=models.Q(('revoke_reason__in', ['', 'logout', 'reuse_detected', 'password_reset', 'password_change'])), name='accounts_session_revoke_reason_valid')],
            },
        ),
    ]
