import type { CanonicalOperation } from '../../../core/ws/generated/messages';
import { docFromSnapshot, type MapDoc } from '../model/map-model';
import {
  applyCanonical,
  applyIntent,
  buildChildrenIndex,
  compareKeys,
  keyBetween,
  mergePatch,
  type OperationIntent,
  subtreeIds,
  writtenRows,
} from './ops-reducer';
import { A, B, C, D, L1, L2, link, node, op, ROOT, snapshot } from './testing/store-fixtures';

function base(): MapDoc {
  return docFromSnapshot(snapshot(5));
}

function apply(doc: MapDoc, operation: CanonicalOperation): MapDoc {
  const result = applyCanonical(doc, operation);
  if (!result.ok) {
    throw new Error(result.detail);
  }
  return result.doc;
}

function intent(doc: MapDoc, body: OperationIntent): MapDoc {
  const result = applyIntent(doc, body);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.doc;
}

/** Content of a document without versions or raw keys: parent, sibling order, values. */
function shape(doc: MapDoc): unknown {
  const index = buildChildrenIndex(doc.nodes);
  const nodes = [...doc.nodes.values()]
    .map((n) => ({
      id: n.id,
      parentId: n.parentId,
      text: n.text,
      style: n.style,
      children: index.get(n.id) ?? [],
    }))
    .sort((a, b) => compareKeys(a.id, b.id));
  const links = [...doc.links.values()]
    .map((l) => ({ id: l.id, sourceId: l.sourceId, targetId: l.targetId, label: l.label }))
    .sort((a, b) => compareKeys(a.id, b.id));
  return { settings: doc.settings, nodes, links };
}

interface InverseCase {
  readonly name: string;
  readonly forward: CanonicalOperation;
  readonly inverse: CanonicalOperation;
  readonly check: (after: MapDoc) => void;
}

const UNDO = { undo_of_seq: 6 };

const INVERSE_CASES: readonly InverseCase[] = [
  {
    name: 'node.create / node.delete',
    forward: op(
      6,
      'node.create',
      { node_id: D, parent_id: ROOT, after_id: A, text: 'D', style: { icon: 'star' } },
      {
        node: node(D, ROOT, 'P', { text: 'D', style: { icon: 'star' } }),
        rebalanced: [{ node_id: B, position: 'X', version: 2 }],
      },
    ),
    inverse: op(
      7,
      'node.delete',
      { node_id: D, base_seq: 6 },
      { node_ids: [D], link_ids: [] },
      UNDO,
    ),
    check: (after) => {
      expect(after.nodes.get(D)).toEqual({
        id: D,
        parentId: ROOT,
        position: 'P',
        text: 'D',
        style: { icon: 'star' },
        version: 1,
      });
      expect(after.nodes.get(B)?.position).toBe('X');
      expect(after.nodes.get(B)?.version).toBe(2);
      expect(buildChildrenIndex(after.nodes).get(ROOT)).toEqual([A, D, B]);
    },
  },
  {
    name: 'node.update_text (inverse without prev_version)',
    forward: op(6, 'node.update_text', { node_id: A, text: 'A2', prev_version: 1 }, { version: 2 }),
    inverse: op(7, 'node.update_text', { node_id: A, text: 'A' }, { version: 3 }, UNDO),
    check: (after) => {
      expect(after.nodes.get(A)?.text).toBe('A2');
      expect(after.nodes.get(A)?.version).toBe(2);
    },
  },
  {
    name: 'node.update_style',
    forward: op(
      6,
      'node.update_style',
      { node_id: A, style_patch: { color: '#aabbcc' } },
      { style: { color: '#aabbcc' }, version: 2 },
    ),
    inverse: op(
      7,
      'node.update_style',
      { node_id: A, style_patch: { color: null } },
      { style: {}, version: 3 },
      UNDO,
    ),
    check: (after) => {
      expect(after.nodes.get(A)?.style).toEqual({ color: '#aabbcc' });
    },
  },
  {
    name: 'node.move',
    forward: op(
      6,
      'node.move',
      { node_id: C, parent_id: B, after_id: null },
      { position: 'V', version: 2, rebalanced: [] },
    ),
    inverse: op(
      7,
      'node.move',
      { node_id: C, parent_id: A, after_id: null },
      { position: 'V', version: 3, rebalanced: [] },
      UNDO,
    ),
    check: (after) => {
      expect(after.nodes.get(C)?.parentId).toBe(B);
      expect(buildChildrenIndex(after.nodes).get(A)).toBeUndefined();
    },
  },
  {
    name: 'node.delete / node.restore (subtree and incident links)',
    forward: op(
      6,
      'node.delete',
      { node_id: A, base_seq: 5 },
      { node_ids: [A, C], link_ids: [L1] },
    ),
    inverse: op(
      7,
      'node.restore',
      { node_id: A, deleted_by_seq: 6 },
      {
        nodes: [
          node(A, ROOT, 'H', { text: 'A', version: 2 }),
          node(C, A, 'V', { text: 'C', version: 2 }),
        ],
        links: [link(L1, B, C, { version: 2 })],
        skipped_links: [],
        rebalanced: [],
      },
      UNDO,
    ),
    check: (after) => {
      expect(after.nodes.has(A)).toBe(false);
      expect(after.nodes.has(C)).toBe(false);
      expect(after.links.has(L1)).toBe(false);
      expect(after.nodes.has(B)).toBe(true);
    },
  },
  {
    name: 'link.create / link.delete',
    forward: op(
      6,
      'link.create',
      { link_id: L2, source_id: A, target_id: B, label: 'rel' },
      { link: link(L2, A, B, { label: 'rel' }) },
    ),
    inverse: op(7, 'link.delete', { link_id: L2 }, {}, UNDO),
    check: (after) => {
      expect(after.links.get(L2)).toEqual({
        id: L2,
        sourceId: A,
        targetId: B,
        label: 'rel',
        version: 1,
      });
    },
  },
  {
    name: 'link.update (inverse without prev_version)',
    forward: op(6, 'link.update', { link_id: L1, label: 'x', prev_version: 1 }, { version: 2 }),
    inverse: op(7, 'link.update', { link_id: L1, label: null }, { version: 3 }, UNDO),
    check: (after) => {
      expect(after.links.get(L1)?.label).toBe('x');
      expect(after.links.get(L1)?.version).toBe(2);
    },
  },
  {
    name: 'link.delete / link.restore',
    forward: op(6, 'link.delete', { link_id: L1 }, {}),
    inverse: op(
      7,
      'link.restore',
      { link_id: L1, deleted_by_seq: 6 },
      { link: link(L1, B, C, { version: 3 }) },
      UNDO,
    ),
    check: (after) => {
      expect(after.links.has(L1)).toBe(false);
    },
  },
  {
    name: 'map.update_settings',
    forward: op(
      6,
      'map.update_settings',
      { settings_patch: { layout: 'horizontal' } },
      { settings: { layout: 'horizontal' } },
    ),
    inverse: op(
      7,
      'map.update_settings',
      { settings_patch: { layout: null } },
      { settings: {} },
      UNDO,
    ),
    check: (after) => {
      expect(after.settings).toEqual({ layout: 'horizontal' });
    },
  },
];

describe('applyCanonical', () => {
  it.each(INVERSE_CASES)('applies $name and its inverse restores the content', (testCase) => {
    const before = base();
    const after = apply(before, testCase.forward);
    expect(after.version).toBe(6);
    testCase.check(after);
    const restored = apply(after, testCase.inverse);
    expect(restored.version).toBe(7);
    expect(shape(restored)).toEqual(shape(before));
  });

  it('never mutates the input document', () => {
    const before = base();
    const nodes = [...before.nodes.entries()];
    const links = [...before.links.entries()];
    for (const testCase of INVERSE_CASES) {
      apply(before, testCase.forward);
    }
    expect([...before.nodes.entries()]).toEqual(nodes);
    expect([...before.links.entries()]).toEqual(links);
    expect(before.version).toBe(5);
  });

  it('versions keep rising through undo (rows are not rolled back)', () => {
    for (const textCase of INVERSE_CASES.filter((c) => c.name.startsWith('node.update_text'))) {
      const restored = apply(apply(base(), textCase.forward), textCase.inverse);
      expect(restored.nodes.get(A)?.version).toBe(3);
    }
  });

  it('applies every rebalance placement of a move, including unrelated siblings', () => {
    const after = apply(
      base(),
      op(
        6,
        'node.move',
        { node_id: C, parent_id: ROOT, after_id: A },
        {
          position: 'W',
          version: 2,
          rebalanced: [
            { node_id: A, position: '5', version: 2 },
            { node_id: B, position: 'k', version: 2 },
          ],
        },
      ),
    );
    expect(buildChildrenIndex(after.nodes).get(ROOT)).toEqual([A, C, B]);
    expect(after.nodes.get(A)).toMatchObject({ position: '5', version: 2 });
    expect(after.nodes.get(B)).toMatchObject({ position: 'k', version: 2 });
  });

  it('restores nodes with new positions, rebalances, and keeps skipped links absent', () => {
    const deleted = apply(
      base(),
      op(6, 'node.delete', { node_id: A, base_seq: 5 }, { node_ids: [A, C], link_ids: [L1] }),
    );
    // Someone drew a link with the same pair meanwhile; L1 cannot be revived.
    const withStray = {
      ...deleted,
      links: new Map(deleted.links).set(L1, {
        id: L1,
        sourceId: B,
        targetId: C,
        label: null,
        version: 9,
      }),
    };
    const restored = apply(
      withStray,
      op(
        7,
        'node.restore',
        { node_id: A, deleted_by_seq: 6 },
        {
          nodes: [
            node(A, ROOT, 'z', { text: 'A', version: 2 }),
            node(C, A, 'V', { text: 'C', version: 2 }),
          ],
          links: [],
          skipped_links: [L1],
          rebalanced: [{ node_id: B, position: 'G', version: 2 }],
        },
        UNDO,
      ),
    );
    expect(restored.links.has(L1)).toBe(false);
    expect(buildChildrenIndex(restored.nodes).get(ROOT)).toEqual([B, A]);
    expect(restored.nodes.get(A)?.version).toBe(2);
  });

  it('takes the moved parent from the payload and the key from the result', () => {
    const after = apply(
      base(),
      op(
        6,
        'node.move',
        // The anchor no longer exists; the server inserted first. The result is authoritative.
        { node_id: C, parent_id: B, after_id: D },
        { position: '8', version: 2, rebalanced: [] },
      ),
    );
    expect(after.nodes.get(C)).toMatchObject({ parentId: B, position: '8' });
  });

  it('removes exactly the returned ids on delete and tolerates already missing rows', () => {
    const after = apply(
      base(),
      op(
        6,
        'node.delete',
        { node_id: A, base_seq: 5 },
        { node_ids: [A, C, D], link_ids: [L1, L2] },
      ),
    );
    expect([...after.nodes.keys()].sort()).toEqual([ROOT, B].sort());
    expect(after.links.size).toBe(0);
  });

  it.each([
    [
      'node.update_text',
      op(6, 'node.update_text', { node_id: D, text: 'x', prev_version: 1 }, { version: 2 }),
    ],
    [
      'node.update_style',
      op(
        6,
        'node.update_style',
        { node_id: D, style_patch: { icon: 'flag' } },
        { style: { icon: 'flag' }, version: 2 },
      ),
    ],
    [
      'node.move',
      op(
        6,
        'node.move',
        { node_id: D, parent_id: ROOT, after_id: null },
        { position: '1', version: 2, rebalanced: [] },
      ),
    ],
    [
      'node.move rebalance',
      op(
        6,
        'node.move',
        { node_id: C, parent_id: ROOT, after_id: null },
        { position: '1', version: 2, rebalanced: [{ node_id: D, position: '2', version: 2 }] },
      ),
    ],
    [
      'node.create rebalance',
      op(
        6,
        'node.create',
        { node_id: D, parent_id: ROOT, after_id: null, text: '', style: {} },
        { node: node(D, ROOT, '1'), rebalanced: [{ node_id: L2, position: '2', version: 2 }] },
      ),
    ],
    [
      'node.restore rebalance',
      op(
        6,
        'node.restore',
        { node_id: D, deleted_by_seq: 3 },
        {
          nodes: [node(D, ROOT, '1')],
          links: [],
          skipped_links: [],
          rebalanced: [{ node_id: L2, position: '2', version: 2 }],
        },
      ),
    ],
    [
      'link.update',
      op(6, 'link.update', { link_id: L2, label: 'x', prev_version: 1 }, { version: 2 }),
    ],
  ] as const)('reports %s on an unknown row as incompatible', (_name, operation) => {
    const result = applyCanonical(base(), operation);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('INCOMPATIBLE');
      expect(result.detail).toContain('seq 6');
    }
  });
});

describe('applyIntent', () => {
  it('creates a node with a speculative key between its neighbours', () => {
    const doc = intent(base(), {
      kind: 'node.create',
      payload: { node_id: D, parent_id: ROOT, after_id: A, text: 'D', style: {} },
    });
    const created = doc.nodes.get(D);
    expect(created?.version).toBe(0);
    expect(buildChildrenIndex(doc.nodes).get(ROOT)).toEqual([A, D, B]);
    expect(doc.version).toBe(5);
  });

  it('creates first and last children', () => {
    const first = intent(base(), {
      kind: 'node.create',
      payload: { node_id: D, parent_id: ROOT, after_id: null, text: '', style: {} },
    });
    expect(buildChildrenIndex(first.nodes).get(ROOT)).toEqual([D, A, B]);
    const last = intent(base(), {
      kind: 'node.create',
      payload: { node_id: D, parent_id: ROOT, after_id: B, text: '', style: {} },
    });
    expect(buildChildrenIndex(last.nodes).get(ROOT)).toEqual([A, B, D]);
    const onlyChild = intent(base(), {
      kind: 'node.create',
      payload: { node_id: D, parent_id: C, after_id: null, text: '', style: {} },
    });
    expect(buildChildrenIndex(onlyChild.nodes).get(C)).toEqual([D]);
  });

  it('updates text and bumps the version when prev_version matches', () => {
    const doc = intent(base(), {
      kind: 'node.update_text',
      payload: { node_id: A, text: 'new', prev_version: 1 },
    });
    expect(doc.nodes.get(A)).toMatchObject({ text: 'new', version: 2 });
  });

  it('merges a style patch and removes keys set to null', () => {
    const styled = intent(base(), {
      kind: 'node.update_style',
      payload: { node_id: A, style_patch: { color: '#112233', icon: 'flag' } },
    });
    const cleared = intent(styled, {
      kind: 'node.update_style',
      payload: { node_id: A, style_patch: { icon: null } },
    });
    expect(cleared.nodes.get(A)?.style).toEqual({ color: '#112233' });
  });

  it('moves a node under a new parent after an anchor', () => {
    const doc = intent(base(), {
      kind: 'node.move',
      payload: { node_id: B, parent_id: A, after_id: C },
    });
    expect(buildChildrenIndex(doc.nodes).get(A)).toEqual([C, B]);
    expect(buildChildrenIndex(doc.nodes).get(ROOT)).toEqual([A]);
  });

  it('reorders among the same siblings', () => {
    const doc = intent(base(), {
      kind: 'node.move',
      payload: { node_id: A, parent_id: ROOT, after_id: B },
    });
    expect(buildChildrenIndex(doc.nodes).get(ROOT)).toEqual([B, A]);
  });

  it('deletes the subtree with every incident link', () => {
    const doc = intent(base(), { kind: 'node.delete', payload: { node_id: A, base_seq: 5 } });
    expect([...doc.nodes.keys()].sort()).toEqual([ROOT, B].sort());
    expect(doc.links.size).toBe(0);
  });

  it('creates, relabels and deletes links', () => {
    const created = intent(base(), {
      kind: 'link.create',
      payload: { link_id: L2, source_id: C, target_id: B, label: null },
    });
    expect(created.links.get(L2)?.version).toBe(0);
    const relabeled = intent(created, {
      kind: 'link.update',
      payload: { link_id: L1, label: 'why', prev_version: 1 },
    });
    expect(relabeled.links.get(L1)).toMatchObject({ label: 'why', version: 2 });
    const removed = intent(relabeled, { kind: 'link.delete', payload: { link_id: L1 } });
    expect(removed.links.has(L1)).toBe(false);
  });

  it('merges settings patches', () => {
    const doc = intent(base(), {
      kind: 'map.update_settings',
      payload: { settings_patch: { theme: 'iris', layout: 'radial' } },
    });
    const next = intent(doc, {
      kind: 'map.update_settings',
      payload: { settings_patch: { theme: null } },
    });
    expect(next.settings).toEqual({ layout: 'radial' });
  });

  it.each([
    [
      'ID_TAKEN',
      {
        kind: 'node.create',
        payload: { node_id: A, parent_id: ROOT, after_id: null, text: '', style: {} },
      },
    ],
    [
      'PARENT_MISSING',
      {
        kind: 'node.create',
        payload: { node_id: D, parent_id: D, after_id: null, text: '', style: {} },
      },
    ],
    [
      'ANCHOR_INVALID',
      {
        kind: 'node.create',
        payload: { node_id: D, parent_id: ROOT, after_id: C, text: '', style: {} },
      },
    ],
    [
      'NODE_MISSING',
      { kind: 'node.update_text', payload: { node_id: D, text: '', prev_version: 1 } },
    ],
    [
      'VERSION_MISMATCH',
      { kind: 'node.update_text', payload: { node_id: A, text: '', prev_version: 4 } },
    ],
    [
      'NODE_MISSING',
      { kind: 'node.update_style', payload: { node_id: D, style_patch: { icon: 'flag' } } },
    ],
    [
      'NODE_MISSING',
      { kind: 'node.move', payload: { node_id: D, parent_id: ROOT, after_id: null } },
    ],
    [
      'ROOT_IMMUTABLE',
      { kind: 'node.move', payload: { node_id: ROOT, parent_id: A, after_id: null } },
    ],
    [
      'PARENT_MISSING',
      { kind: 'node.move', payload: { node_id: C, parent_id: D, after_id: null } },
    ],
    ['CYCLE', { kind: 'node.move', payload: { node_id: A, parent_id: C, after_id: null } }],
    ['CYCLE', { kind: 'node.move', payload: { node_id: A, parent_id: A, after_id: null } }],
    [
      'ANCHOR_INVALID',
      { kind: 'node.move', payload: { node_id: A, parent_id: ROOT, after_id: A } },
    ],
    [
      'ANCHOR_INVALID',
      { kind: 'node.move', payload: { node_id: B, parent_id: ROOT, after_id: C } },
    ],
    ['NODE_MISSING', { kind: 'node.delete', payload: { node_id: D, base_seq: 5 } }],
    ['ROOT_IMMUTABLE', { kind: 'node.delete', payload: { node_id: ROOT, base_seq: 5 } }],
    [
      'ID_TAKEN',
      { kind: 'link.create', payload: { link_id: L1, source_id: A, target_id: B, label: null } },
    ],
    [
      'ENDPOINT_MISSING',
      { kind: 'link.create', payload: { link_id: L2, source_id: A, target_id: D, label: null } },
    ],
    [
      'SELF_LINK',
      { kind: 'link.create', payload: { link_id: L2, source_id: A, target_id: A, label: null } },
    ],
    [
      'LINK_EXISTS',
      { kind: 'link.create', payload: { link_id: L2, source_id: B, target_id: C, label: null } },
    ],
    [
      'LINK_MISSING',
      { kind: 'link.update', payload: { link_id: L2, label: null, prev_version: 1 } },
    ],
    [
      'VERSION_MISMATCH',
      { kind: 'link.update', payload: { link_id: L1, label: null, prev_version: 3 } },
    ],
    ['LINK_MISSING', { kind: 'link.delete', payload: { link_id: L2 } }],
  ] as const)('returns %s instead of throwing', (reason, body) => {
    const before = base();
    const result = applyIntent(before, body);
    expect(result).toEqual({ ok: false, reason });
  });

  it('allows the reverse pair of an existing link', () => {
    const doc = intent(base(), {
      kind: 'link.create',
      payload: { link_id: L2, source_id: C, target_id: B, label: null },
    });
    expect(doc.links.size).toBe(2);
  });
});

describe('sibling keys', () => {
  it('compares byte-wise: digits < upper case < lower case', () => {
    expect(['a', 'Z', '9', 'V0', 'V'].sort(compareKeys)).toEqual(['9', 'V', 'V0', 'Z', 'a']);
    expect(compareKeys('V', 'V')).toBe(0);
  });

  it.each([
    [null, null],
    [null, 'V'],
    ['V', null],
    ['H', 'V'],
    ['V', 'W'],
    ['V', 'V1'],
    ['z', null],
    ['zz', null],
    [null, '01'],
    [null, '1'],
    ['Vz', 'W'],
  ] as const)('keyBetween(%s, %s) is strictly between and never ends in 0', (low, high) => {
    const key = keyBetween(low, high);
    if (low !== null) {
      expect(key > low).toBe(true);
    }
    if (high !== null) {
      expect(key < high).toBe(true);
    }
    expect(key.endsWith('0')).toBe(false);
    expect(key).toMatch(/^[0-9A-Za-z]+$/);
  });

  it('falls back to appending when the bounds are out of order', () => {
    expect(keyBetween('W', 'V')).toBe('WV');
  });
});

describe('helpers', () => {
  it('mergePatch ignores undefined values and does not mutate', () => {
    const original = { color: '#000000' };
    const merged = mergePatch(original, { color: undefined, icon: 'star' });
    expect(merged).toEqual({ color: '#000000', icon: 'star' });
    expect(original).toEqual({ color: '#000000' });
  });

  it('builds the children index with the root under null, ties broken by id', () => {
    const doc = docFromSnapshot(
      snapshot(1, {
        nodes: [node(ROOT, null, 'V'), node(B, ROOT, 'K'), node(A, ROOT, 'K')],
        links: [],
      }),
    );
    const index = buildChildrenIndex(doc.nodes);
    expect(index.get(null)).toEqual([ROOT]);
    expect(index.get(ROOT)).toEqual([A, B]);
  });

  it('lists a subtree depth-first and ignores unknown roots', () => {
    expect(subtreeIds(base().nodes, ROOT)).toEqual([ROOT, A, C, B]);
    expect(subtreeIds(base().nodes, D)).toEqual([]);
  });
});

describe('writtenRows', () => {
  it('lists the live rows each kind writes', () => {
    expect(INVERSE_CASES.map((testCase) => writtenRows(testCase.forward))).toEqual([
      [D, B],
      [A],
      [A],
      [C],
      [],
      [L2],
      [L1],
      [],
      [],
    ]);
    expect(INVERSE_CASES.map((testCase) => writtenRows(testCase.inverse))).toEqual([
      [],
      [A],
      [A],
      [C],
      [A, C, L1],
      [],
      [L1],
      [L1],
      [],
    ]);
  });
});
