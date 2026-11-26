# Initial operation log schema: the Operation table with its unique, partial
# unique and check constraints. The composite same-map foreign keys of
# undo_of_seq / redo_of_seq and the append-only triggers follow in 0002.

import django.db.models.deletion
import django.db.models.functions.text
import django.db.models.lookups
import django.utils.timezone
from django.conf import settings
from django.db import migrations, models


class Migration(migrations.Migration):

    initial = True

    dependencies = [
        ('maps', '0002_constraint_ddl'),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name='Operation',
            fields=[
                ('id', models.BigAutoField(primary_key=True, serialize=False)),
                ('seq', models.BigIntegerField()),
                ('kind', models.CharField(max_length=32)),
                ('payload', models.JSONField()),
                ('inverse', models.JSONField()),
                ('undo_of_seq', models.BigIntegerField(blank=True, null=True)),
                ('redo_of_seq', models.BigIntegerField(blank=True, null=True)),
                ('client_id', models.UUIDField(blank=True, null=True)),
                ('client_seq', models.IntegerField(blank=True, null=True)),
                ('payload_hash', models.BinaryField(blank=True, max_length=32, null=True)),
                ('result', models.JSONField()),
                ('preimage', models.JSONField()),
                ('created_at', models.DateTimeField(default=django.utils.timezone.now, editable=False)),
                ('actor', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='+', to=settings.AUTH_USER_MODEL)),
                ('map', models.ForeignKey(db_index=False, on_delete=django.db.models.deletion.CASCADE, related_name='+', to='maps.map')),
            ],
            options={
                'db_table': 'operations_operation',
                'indexes': [models.Index(fields=['map', 'actor', 'seq'], name='operations_map_actor_seq')],
                'constraints': [models.UniqueConstraint(fields=('map', 'seq'), name='operations_map_seq_unique'), models.UniqueConstraint(fields=('map', 'actor', 'client_id', 'client_seq'), name='operations_submission_unique'), models.UniqueConstraint(condition=models.Q(('undo_of_seq__isnull', False)), fields=('map', 'undo_of_seq'), name='operations_one_undo_per_target'), models.UniqueConstraint(condition=models.Q(('redo_of_seq__isnull', False)), fields=('map', 'redo_of_seq'), name='operations_one_redo_per_undo'), models.CheckConstraint(condition=models.Q(('seq__gte', 1)), name='operations_seq_positive'), models.CheckConstraint(condition=models.Q(('kind__in', ('node.create', 'node.update_text', 'node.update_style', 'node.move', 'node.delete', 'node.restore', 'link.create', 'link.update', 'link.delete', 'link.restore', 'map.update_settings'))), name='operations_kind_known'), models.CheckConstraint(condition=models.Q(models.Q(('client_id__isnull', True), ('client_seq__isnull', True), ('payload_hash__isnull', True)), models.Q(('client_id__isnull', False), ('client_seq__gte', 1), ('client_seq__isnull', False), ('payload_hash__isnull', False), django.db.models.lookups.Exact(django.db.models.functions.text.Length('payload_hash'), 32)), _connector='OR'), name='operations_submission_identity'), models.CheckConstraint(condition=models.Q(('undo_of_seq__isnull', True), ('redo_of_seq__isnull', True), _connector='OR'), name='operations_undo_or_redo'), models.CheckConstraint(condition=models.Q(models.Q(('undo_of_seq__isnull', True), ('undo_of_seq__lt', models.F('seq')), _connector='OR'), models.Q(('redo_of_seq__isnull', True), ('redo_of_seq__lt', models.F('seq')), _connector='OR')), name='operations_refers_to_earlier'), models.CheckConstraint(condition=models.Q(django.db.models.lookups.Exact(models.Func(models.F('inverse'), function='jsonb_typeof', output_field=models.TextField()), 'object'), django.db.models.lookups.Exact(models.Func(models.F('inverse'), models.Value('$.* ? (@ == null)'), function='jsonb_path_exists', output_field=models.BooleanField()), False)), name='operations_inverse_object')],
            },
        ),
    ]
