import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { bundle, bundleDocument, canonicalJson, DIALECT, loadBundle } from '../src/shared-types.ts';

const style = { type: 'object', additionalProperties: false, properties: {} };

function doc(title: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { $schema: DIALECT, $id: `urn:test:${title}`, title, ...extra };
}

describe('canonicalJson', () => {
  it('ignores key order but not array order', () => {
    assert.equal(canonicalJson({ b: [2, 1], a: { d: 1, c: null } }), '{"a":{"c":null,"d":1},"b":[2,1]}');
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
  });
});

describe('bundle', () => {
  it('hoists nested definitions and names roots by title', () => {
    const shared = bundle(
      new Map<string, unknown>([
        ['b.schema.json', doc('Beta', { type: 'string' })],
        [
          'a.schema.json',
          doc('Alpha', { $defs: { Style: style }, type: 'object', properties: { s: { $ref: '#/$defs/Style' } } }),
        ],
      ]),
    );

    assert.deepEqual([...shared.defs.keys()], ['Alpha', 'Beta', 'Style']);
    assert.deepEqual(
      shared.roots.map((root) => root.title),
      ['Alpha', 'Beta'],
    );
    const alpha = shared.defs.get('Alpha') ?? {};
    assert.equal('$defs' in alpha, false);
    assert.equal('$schema' in alpha, false);
    assert.equal('$id' in alpha, false);
  });

  it('merges identical definitions and rejects conflicting ones', () => {
    const one = doc('One', { $defs: { Style: style }, type: 'string' });
    const two = doc('Two', { $defs: { Style: { ...style } }, type: 'string' });
    assert.equal(bundle(new Map([['1', one], ['2', two]])).defs.size, 3);

    const three = doc('Three', { $defs: { Style: { type: 'string' } }, type: 'string' });
    assert.throws(() => bundle(new Map([['1', one], ['3', three]])), /"Style" differs/);
  });

  it('rejects malformed documents', () => {
    const cases: [unknown, RegExp][] = [
      [[], /must be an object/],
      [{ title: 'X' }, /"\$schema" must be/],
      [{ $schema: DIALECT }, /needs a "title"/],
      [doc('lower'), /not a valid type name/],
      [doc('X', { $defs: [] }), /"\$defs" must be an object/],
      [doc('X', { $defs: { Y: 1 } }), /definition "Y" must be an object/],
      [doc('X', { items: { $ref: 'other.json#/x' } }), /only local/],
      [doc('X', { items: { $ref: 3 } }), /only local/],
    ];
    for (const [document, error] of cases) {
      assert.throws(() => bundle(new Map([['x.schema.json', document]])), error);
    }
  });

  it('rejects two files with the same root title', () => {
    const shared = new Map([
      ['a.schema.json', doc('Same', { type: 'string' })],
      ['b.schema.json', doc('Same', { type: 'string' })],
    ]);
    assert.throws(() => bundle(shared), /already used/);
  });

  it('builds one referencable document', () => {
    const shared = bundle(new Map([['a', doc('Alpha', { type: 'string' })]]));
    assert.deepEqual(bundleDocument(shared), {
      $schema: DIALECT,
      $id: 'urn:lattice:shared-types',
      $defs: { Alpha: { title: 'Alpha', type: 'string' } },
    });
  });
});

describe('loadBundle', () => {
  let workDir = '';

  before(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'lattice-shared-'));
  });

  after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('reads only *.schema.json files of the directory', async () => {
    await writeFile(join(workDir, 'a.schema.json'), JSON.stringify(doc('Alpha', { type: 'string' })));
    await writeFile(join(workDir, 'notes.json'), '{}');
    await mkdir(join(workDir, 'fixtures.schema.json.d'));

    const shared = await loadBundle(workDir);

    assert.deepEqual([...shared.defs.keys()], ['Alpha']);
  });

  it('fails on a directory without schemas', async () => {
    const empty = join(workDir, 'empty');
    await mkdir(empty);
    await assert.rejects(loadBundle(empty), /No \.schema\.json files/);
  });
});
