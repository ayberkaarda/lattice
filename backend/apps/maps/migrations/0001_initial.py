# Initial maps schema: maps, nodes, links and per-user view state with their
# check, unique and partial unique constraints. Composite same-map foreign keys
# and the root triggers follow in 0002.

import django.db.models.deletion
import django.db.models.functions.comparison
import django.db.models.lookups
import django.utils.timezone
import uuid
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):

    initial = True

    dependencies = [
        ('workspaces', '0004_document_owner_check_lock_order'),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name='Map',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid7, editable=False, primary_key=True, serialize=False)),
                ('title', models.CharField(max_length=200)),
                ('version', models.BigIntegerField(default=0)),
                ('settings', models.JSONField(default=dict)),
                ('settings_seqs', models.JSONField(default=dict)),
                ('archived_at', models.DateTimeField(blank=True, null=True)),
                ('created_at', models.DateTimeField(default=django.utils.timezone.now, editable=False)),
                ('updated_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('created_by', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to=settings.AUTH_USER_MODEL)),
                ('workspace', models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, related_name='maps', to='workspaces.workspace')),
            ],
            options={
                'db_table': 'maps_map',
            },
        ),
        migrations.CreateModel(
            name='Node',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid7, editable=False, primary_key=True, serialize=False)),
                ('position', models.CharField(db_collation='C', max_length=64)),
                ('text', models.TextField(blank=True, default='')),
                ('style', models.JSONField(blank=True, default=dict)),
                ('version', models.IntegerField(default=1)),
                ('created_seq', models.BigIntegerField(default=0)),
                ('text_seq', models.BigIntegerField(default=0)),
                ('style_seqs', models.JSONField(blank=True, default=dict)),
                ('struct_seq', models.BigIntegerField(default=0)),
                ('last_seq', models.BigIntegerField(default=0)),
                ('deleted_at', models.DateTimeField(blank=True, null=True)),
                ('deleted_by_seq', models.BigIntegerField(blank=True, null=True)),
                ('created_at', models.DateTimeField(default=django.utils.timezone.now, editable=False)),
                ('updated_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('map', models.ForeignKey(db_index=False, on_delete=django.db.models.deletion.CASCADE, related_name='nodes', to='maps.map')),
                ('parent', models.ForeignKey(blank=True, db_index=False, null=True, on_delete=django.db.models.deletion.DO_NOTHING, related_name='children', to='maps.node')),
            ],
            options={
                'db_table': 'maps_node',
            },
        ),
        migrations.CreateModel(
            name='Link',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid7, editable=False, primary_key=True, serialize=False)),
                ('label', models.TextField(blank=True, null=True)),
                ('version', models.IntegerField(default=1)),
                ('label_seq', models.BigIntegerField(default=0)),
                ('last_seq', models.BigIntegerField(default=0)),
                ('deleted_at', models.DateTimeField(blank=True, null=True)),
                ('deleted_by_seq', models.BigIntegerField(blank=True, null=True)),
                ('created_at', models.DateTimeField(default=django.utils.timezone.now, editable=False)),
                ('updated_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('map', models.ForeignKey(db_index=False, on_delete=django.db.models.deletion.CASCADE, related_name='links', to='maps.map')),
                ('source', models.ForeignKey(db_index=False, on_delete=django.db.models.deletion.DO_NOTHING, related_name='outgoing_links', to='maps.node')),
                ('target', models.ForeignKey(db_index=False, on_delete=django.db.models.deletion.DO_NOTHING, related_name='incoming_links', to='maps.node')),
            ],
            options={
                'db_table': 'maps_link',
            },
        ),
        migrations.CreateModel(
            name='NodeViewState',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid7, editable=False, primary_key=True, serialize=False)),
                ('collapsed', models.BooleanField(default=False)),
                ('map', models.ForeignKey(db_index=False, on_delete=django.db.models.deletion.CASCADE, related_name='+', to='maps.map')),
                ('node', models.ForeignKey(db_index=False, on_delete=django.db.models.deletion.DO_NOTHING, related_name='+', to='maps.node')),
                ('user', models.ForeignKey(db_index=False, on_delete=django.db.models.deletion.CASCADE, related_name='+', to=settings.AUTH_USER_MODEL)),
            ],
            options={
                'db_table': 'maps_node_view_state',
            },
        ),
        migrations.AddIndex(
            model_name='map',
            index=models.Index(fields=['workspace', 'updated_at'], name='maps_map_workspace_updated'),
        ),
        migrations.AddIndex(
            model_name='map',
            index=models.Index(fields=['workspace', 'created_at'], name='maps_map_workspace_created'),
        ),
        migrations.AddConstraint(
            model_name='map',
            constraint=models.CheckConstraint(condition=models.Q(('title__regex', '\\S')), name='maps_map_title_not_blank'),
        ),
        migrations.AddConstraint(
            model_name='map',
            constraint=models.CheckConstraint(condition=models.Q(('version__gte', 0)), name='maps_map_version_non_negative'),
        ),
        migrations.AddConstraint(
            model_name='map',
            constraint=models.CheckConstraint(condition=models.Q(django.db.models.lookups.Exact(models.Func(models.F('settings'), function='jsonb_typeof', output_field=models.TextField()), 'object'), django.db.models.lookups.Exact(models.Func(models.F('settings'), models.Value('$.* ? (@ == null)'), function='jsonb_path_exists', output_field=models.BooleanField()), False)), name='maps_map_settings_object'),
        ),
        migrations.AddConstraint(
            model_name='map',
            constraint=models.CheckConstraint(condition=models.Q(django.db.models.lookups.Exact(models.Func(models.F('settings_seqs'), function='jsonb_typeof', output_field=models.TextField()), 'object'), django.db.models.lookups.Exact(models.Func(models.F('settings_seqs'), models.Value('$.* ? (@ == null)'), function='jsonb_path_exists', output_field=models.BooleanField()), False)), name='maps_map_settings_seqs_object'),
        ),
        migrations.AddIndex(
            model_name='node',
            index=models.Index(fields=['map', 'parent'], name='maps_node_map_parent'),
        ),
        migrations.AddIndex(
            model_name='node',
            index=models.Index(condition=models.Q(('deleted_by_seq__isnull', False)), fields=['map', 'deleted_by_seq'], name='maps_node_deleted_by'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.UniqueConstraint(fields=('map', 'id'), name='maps_node_map_id_unique'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.UniqueConstraint(condition=models.Q(('parent__isnull', True)), fields=('map',), name='maps_node_one_root'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.UniqueConstraint(condition=models.Q(('deleted_at__isnull', True)), fields=('map', 'parent', 'position'), name='maps_node_live_position_unique'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.CheckConstraint(condition=models.Q(('position__regex', '^[0-9A-Za-z]*[1-9A-Za-z]$')), name='maps_node_position_canonical'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.CheckConstraint(condition=models.Q(('parent', models.F('id')), _negated=True), name='maps_node_not_own_parent'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.CheckConstraint(condition=models.Q(('parent__isnull', False), ('deleted_at__isnull', True), _connector='OR'), name='maps_node_root_live'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.CheckConstraint(condition=models.Q(models.Q(('deleted_at__isnull', True), ('deleted_by_seq__isnull', True)), models.Q(('deleted_at__isnull', False), ('deleted_by_seq__gte', 1), ('deleted_by_seq__isnull', False)), _connector='OR'), name='maps_node_deleted_pair'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.CheckConstraint(condition=models.Q(('created_seq__gte', 0), ('last_seq__gte', django.db.models.functions.comparison.Greatest('created_seq', 'text_seq', 'struct_seq')), ('struct_seq__gte', 0), ('text_seq__gte', 0), ('version__gte', 1)), name='maps_node_stamps_valid'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.CheckConstraint(condition=models.Q(django.db.models.lookups.Exact(models.Func(models.F('style'), function='jsonb_typeof', output_field=models.TextField()), 'object'), django.db.models.lookups.Exact(models.Func(models.F('style'), models.Value('$.* ? (@ == null)'), function='jsonb_path_exists', output_field=models.BooleanField()), False)), name='maps_node_style_object'),
        ),
        migrations.AddConstraint(
            model_name='node',
            constraint=models.CheckConstraint(condition=models.Q(django.db.models.lookups.Exact(models.Func(models.F('style_seqs'), function='jsonb_typeof', output_field=models.TextField()), 'object'), django.db.models.lookups.Exact(models.Func(models.F('style_seqs'), models.Value('$.* ? (@ == null)'), function='jsonb_path_exists', output_field=models.BooleanField()), False)), name='maps_node_style_seqs_object'),
        ),
        migrations.AddIndex(
            model_name='link',
            index=models.Index(fields=['map', 'source'], name='maps_link_map_source'),
        ),
        migrations.AddIndex(
            model_name='link',
            index=models.Index(fields=['map', 'target'], name='maps_link_map_target'),
        ),
        migrations.AddConstraint(
            model_name='link',
            constraint=models.UniqueConstraint(condition=models.Q(('deleted_at__isnull', True)), fields=('map', 'source', 'target'), name='maps_link_live_pair_unique'),
        ),
        migrations.AddConstraint(
            model_name='link',
            constraint=models.CheckConstraint(condition=models.Q(('source', models.F('target')), _negated=True), name='maps_link_not_self'),
        ),
        migrations.AddConstraint(
            model_name='link',
            constraint=models.CheckConstraint(condition=models.Q(models.Q(('deleted_at__isnull', True), ('deleted_by_seq__isnull', True)), models.Q(('deleted_at__isnull', False), ('deleted_by_seq__gte', 1), ('deleted_by_seq__isnull', False)), _connector='OR'), name='maps_link_deleted_pair'),
        ),
        migrations.AddConstraint(
            model_name='link',
            constraint=models.CheckConstraint(condition=models.Q(('label_seq__gte', 0), ('last_seq__gte', models.F('label_seq')), ('version__gte', 1)), name='maps_link_stamps_valid'),
        ),
        migrations.AddIndex(
            model_name='nodeviewstate',
            index=models.Index(fields=['map', 'user'], name='maps_view_state_map_user'),
        ),
        migrations.AddIndex(
            model_name='nodeviewstate',
            index=models.Index(fields=['map', 'node'], name='maps_view_state_map_node'),
        ),
        migrations.AddConstraint(
            model_name='nodeviewstate',
            constraint=models.UniqueConstraint(fields=('user', 'node'), name='maps_view_state_user_node'),
        ),
    ]
