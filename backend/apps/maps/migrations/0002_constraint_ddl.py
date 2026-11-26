# Reviewed constraint DDL that Django cannot express (specification 2.3, 9):
#
# * Composite same-map foreign keys onto UNIQUE (map_id, id) of maps_node:
#   a node's parent, a link's source and target, and a view-state row's node
#   must belong to the row's own map. They are DEFERRABLE INITIALLY DEFERRED
#   like Django's own foreign keys, so deleting a whole map in any row order
#   is checked once, at commit. NULL parent_id (the root) is not checked.
# * maps_map_has_root / maps_node_keeps_root: deferred constraint triggers that
#   reject a commit leaving an existing map without its root (a map inserted
#   without a root, or the root deleted or moved away). Deleting the map
#   itself is allowed.
# * maps_node_root_immutable: rejects turning the root into a child, a child
#   into a root, and moving a node to another map.
#
# Errors use SQLSTATE 23514 (check_violation) or 23503 (foreign_key_violation),
# surfaced as IntegrityError.

from django.db import migrations

FORWARD = """
ALTER TABLE maps_node
    ADD CONSTRAINT maps_node_parent_same_map
    FOREIGN KEY (map_id, parent_id) REFERENCES maps_node (map_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE maps_link
    ADD CONSTRAINT maps_link_source_same_map
    FOREIGN KEY (map_id, source_id) REFERENCES maps_node (map_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE maps_link
    ADD CONSTRAINT maps_link_target_same_map
    FOREIGN KEY (map_id, target_id) REFERENCES maps_node (map_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE maps_node_view_state
    ADD CONSTRAINT maps_view_state_node_same_map
    FOREIGN KEY (map_id, node_id) REFERENCES maps_node (map_id, id)
    DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION maps_check_has_root() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    target uuid;
BEGIN
    IF TG_TABLE_NAME = 'maps_map' THEN
        target := NEW.id;
    ELSE
        target := OLD.map_id;
    END IF;
    IF EXISTS (SELECT 1 FROM maps_map WHERE id = target)
       AND NOT EXISTS (
           SELECT 1 FROM maps_node WHERE map_id = target AND parent_id IS NULL
       ) THEN
        RAISE EXCEPTION 'maps_map_has_root: map % must have a root node', target
            USING ERRCODE = 'check_violation',
                  CONSTRAINT = 'maps_map_has_root';
    END IF;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER maps_map_has_root
    AFTER INSERT ON maps_map
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION maps_check_has_root();

CREATE CONSTRAINT TRIGGER maps_node_keeps_root
    AFTER UPDATE OF parent_id, map_id OR DELETE ON maps_node
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    WHEN (OLD.parent_id IS NULL)
    EXECUTE FUNCTION maps_check_has_root();

CREATE FUNCTION maps_reject_root_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.map_id IS DISTINCT FROM OLD.map_id THEN
        RAISE EXCEPTION 'maps_node_root_immutable: a node cannot move to another map'
            USING ERRCODE = 'check_violation',
                  CONSTRAINT = 'maps_node_root_immutable';
    END IF;
    IF (OLD.parent_id IS NULL) <> (NEW.parent_id IS NULL) THEN
        RAISE EXCEPTION 'maps_node_root_immutable: the root of a map cannot change'
            USING ERRCODE = 'check_violation',
                  CONSTRAINT = 'maps_node_root_immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER maps_node_root_immutable
    BEFORE UPDATE OF parent_id, map_id ON maps_node
    FOR EACH ROW EXECUTE FUNCTION maps_reject_root_change();
"""

BACKWARD = """
DROP TRIGGER maps_node_root_immutable ON maps_node;
DROP FUNCTION maps_reject_root_change();
DROP TRIGGER maps_node_keeps_root ON maps_node;
DROP TRIGGER maps_map_has_root ON maps_map;
DROP FUNCTION maps_check_has_root();
ALTER TABLE maps_node_view_state DROP CONSTRAINT maps_view_state_node_same_map;
ALTER TABLE maps_link DROP CONSTRAINT maps_link_target_same_map;
ALTER TABLE maps_link DROP CONSTRAINT maps_link_source_same_map;
ALTER TABLE maps_node DROP CONSTRAINT maps_node_parent_same_map;
"""


class Migration(migrations.Migration):

    dependencies = [
        ('maps', '0001_initial'),
    ]

    operations = [
        migrations.RunSQL(sql=FORWARD, reverse_sql=BACKWARD),
    ]
