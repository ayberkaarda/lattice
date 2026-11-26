import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { docComment, renderDefinition, renderTypes, typeOf } from '../src/typescript.ts';

const closed = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});

describe('typeOf', () => {
  it('maps scalar types', () => {
    assert.equal(typeOf({ type: 'string', pattern: '^a$', maxLength: 3 }, 'x'), 'string');
    assert.equal(typeOf({ type: 'integer', minimum: 1 }, 'x'), 'number');
    assert.equal(typeOf({ type: 'number' }, 'x'), 'number');
    assert.equal(typeOf({ type: 'boolean' }, 'x'), 'boolean');
    assert.equal(typeOf({ type: 'null' }, 'x'), 'null');
    assert.equal(typeOf({ type: ['string', 'null'] }, 'x'), 'string | null');
  });

  it('maps const, enum, references and unions', () => {
    assert.equal(typeOf({ const: 'node.create', type: 'string' }, 'x'), '"node.create"');
    assert.equal(typeOf({ enum: ['a', 'b', 1, null, true] }, 'x'), '"a" | "b" | 1 | null | true');
    assert.equal(typeOf({ $ref: '#/$defs/Style' }, 'x'), 'Style');
    assert.equal(
      typeOf({ anyOf: [{ $ref: '#/$defs/A' }, { type: 'null' }, { type: 'null' }] }, 'x'),
      'A | null',
    );
    assert.equal(
      typeOf({ oneOf: [{ $ref: '#/$defs/A' }], discriminator: { propertyName: 'kind' }, type: 'object' }, 'x'),
      'A',
    );
  });

  it('maps arrays as readonly', () => {
    assert.equal(typeOf({ type: 'array', items: { type: 'string' } }, 'x'), 'readonly string[]');
    assert.equal(
      typeOf({ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'null' }] }, minItems: 1 }, 'x'),
      'readonly (string | null)[]',
    );
  });

  it('maps closed objects with optional and quoted members', () => {
    const type = typeOf(closed({ a: { type: 'string' }, 'b-c': { type: 'integer' } }, ['a']), 'x');
    assert.equal(type, '{\n  readonly a: string;\n  readonly "b-c"?: number;\n}');
    assert.equal(typeOf(closed({}), 'x'), 'Record<string, never>');
    assert.equal(typeOf({ type: 'object', additionalProperties: false }, 'x'), 'Record<string, never>');
  });

  it('rejects what it cannot represent faithfully', () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ type: 'string', format: 'uuid' }, /unsupported keyword "format"/],
      [{ allOf: [] }, /unsupported keyword "allOf"/],
      [{ type: 'object', properties: {} }, /must be closed/],
      [{ type: 'object', additionalProperties: false, properties: [] }, /"properties" must be an object/],
      [{ ...closed({ a: { type: 'string' } }), required: 'a' }, /"required" must be a list/],
      [closed({ a: { type: 'string' } }, ['b']), /required member "b"/],
      [closed({ a: 1 }), /a property schema must be an object/],
      [{ type: 'array' }, /"items" schema/],
      [{ type: 'tuple' }, /unsupported type "tuple"/],
      [{ $ref: 'other.json' }, /unsupported reference/],
      [{ oneOf: {} }, /must be a list of schemas/],
      [{ oneOf: [{ type: 'string' }], properties: {} }, /cannot also declare properties/],
      [{ const: { a: 1 } }, /only scalar/],
      [{ enum: [] }, /non-empty list/],
      [{ title: 'Anything' }, /without "type"/],
    ];
    for (const [schema, error] of cases) {
      assert.throws(() => typeOf(schema, 'x'), error);
    }
  });
});

describe('docComment', () => {
  it('renders single and multi-line comments', () => {
    assert.equal(docComment('Canonical ``node.create``.'), '/** Canonical `node.create`. */\n');
    assert.equal(docComment('First.\n\nSecond */ end.', '  '), '  /**\n   * First.\n   *\n   * Second *\\/ end.\n   */\n');
    assert.equal(docComment(undefined), '');
    assert.equal(docComment('  '), '');
  });
});

describe('renderDefinition', () => {
  it('renders closed objects as interfaces with member docs', () => {
    const schema = {
      ...closed({ id: { type: 'string', description: 'The id.' } }, ['id']),
      description: 'A thing.',
    };
    assert.equal(
      renderDefinition('Thing', schema),
      '/** A thing. */\nexport interface Thing {\n  /** The id. */\n  readonly id: string;\n}\n',
    );
  });

  it('renders empty objects and scalars as aliases', () => {
    assert.equal(renderDefinition('Empty', closed({})), 'export type Empty = Record<string, never>;\n');
    assert.equal(renderDefinition('Name', { type: 'string' }), 'export type Name = string;\n');
  });

  it('splits long top-level unions over lines', () => {
    const members = ['AlphaOperation', 'BetaOperation', 'GammaOperation', 'DeltaOperation', 'EpsilonOperation', 'ZetaOperation'];
    const schema = { oneOf: members.map((name) => ({ $ref: `#/$defs/${name}` })) };
    assert.equal(
      renderDefinition('Operation', schema),
      `export type Operation =\n${members.map((name) => `  | ${name}`).join('\n')};\n`,
    );
    const values = ['VERSION_CONFLICT', 'SUBTREE_CHANGED', 'UNDO_CONFLICT', 'IDEMPOTENCY_MISMATCH', 'LAST_OWNER'];
    assert.match(renderDefinition('Reason', { enum: values, type: 'string' }), /^export type Reason =\n {2}\| "VERSION_CONFLICT"\n/);
  });

  it('keeps long unions of inline members on one line', () => {
    const schema = { anyOf: [closed({ averyveryverylongmembername: { type: 'string' } }, ['averyveryverylongmembername']), { type: 'null' }] };
    assert.match(renderDefinition('Maybe', schema), /^export type Maybe = \{/);
  });
});

describe('renderTypes', () => {
  it('renders every definition after the header', () => {
    const text = renderTypes({
      roots: [{ file: 'a.schema.json', title: 'A' }],
      defs: new Map([
        ['A', { type: 'string' }],
        ['B', { type: 'integer' }],
      ]),
    });
    assert.match(text, /^\/\/ Generated by tools\/codegen/);
    assert.match(text, /export type A = string;\n\nexport type B = number;\n$/);
  });
});
