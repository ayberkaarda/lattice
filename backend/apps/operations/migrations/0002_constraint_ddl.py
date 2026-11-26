# Reviewed constraint DDL that Django cannot express (specification 2.3, 9):
#
# * Composite foreign keys (map_id, undo_of_seq) and (map_id, redo_of_seq)
#   onto UNIQUE (map_id, seq): undo and redo always refer to an operation of
#   the same map. DEFERRABLE INITIALLY DEFERRED like the other composite keys,
#   so removing a whole map's log in any row order is checked once, at commit.
# * operations_append_only: rejects every UPDATE of an operation row.
# * operations_deleted_with_map: a deferred constraint trigger that rejects a
#   commit which removed operation rows of a map that still exists. Deleting
#   the map (through its workspace) removes its log.
#
# Errors use SQLSTATE 23514 (check_violation) or 23503 (foreign_key_violation),
# surfaced as IntegrityError.

from django.db import migrations

FORWARD = """
ALTER TABLE operations_operation
    ADD CONSTRAINT operations_undo_of_same_map
    FOREIGN KEY (map_id, undo_of_seq) REFERENCES operations_operation (map_id, seq)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE operations_operation
    ADD CONSTRAINT operations_redo_of_same_map
    FOREIGN KEY (map_id, redo_of_seq) REFERENCES operations_operation (map_id, seq)
    DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION operations_reject_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'operations_append_only: operation % of map % cannot change',
        OLD.seq, OLD.map_id
        USING ERRCODE = 'check_violation',
              CONSTRAINT = 'operations_append_only';
END;
$$;

CREATE TRIGGER operations_append_only
    BEFORE UPDATE ON operations_operation
    FOR EACH ROW EXECUTE FUNCTION operations_reject_update();

CREATE FUNCTION operations_check_deleted_with_map() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM maps_map WHERE id = OLD.map_id) THEN
        RAISE EXCEPTION 'operations_deleted_with_map: operation % of map % cannot be removed',
            OLD.seq, OLD.map_id
            USING ERRCODE = 'check_violation',
                  CONSTRAINT = 'operations_deleted_with_map';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER operations_deleted_with_map
    AFTER DELETE ON operations_operation
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION operations_check_deleted_with_map();
"""

BACKWARD = """
DROP TRIGGER operations_deleted_with_map ON operations_operation;
DROP FUNCTION operations_check_deleted_with_map();
DROP TRIGGER operations_append_only ON operations_operation;
DROP FUNCTION operations_reject_update();
ALTER TABLE operations_operation DROP CONSTRAINT operations_redo_of_same_map;
ALTER TABLE operations_operation DROP CONSTRAINT operations_undo_of_same_map;
"""


class Migration(migrations.Migration):

    dependencies = [
        ('operations', '0001_initial'),
    ]

    operations = [
        migrations.RunSQL(sql=FORWARD, reverse_sql=BACKWARD),
    ]
