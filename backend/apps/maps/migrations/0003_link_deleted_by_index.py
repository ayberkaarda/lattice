# Partial index for link restore: links are looked up by the seq of the
# operation that deleted them (map_id, deleted_by_seq).

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('maps', '0002_constraint_ddl'),
    ]

    operations = [
        migrations.AddIndex(
            model_name='link',
            index=models.Index(condition=models.Q(('deleted_by_seq__isnull', False)), fields=['map', 'deleted_by_seq'], name='maps_link_deleted_by'),
        ),
    ]
