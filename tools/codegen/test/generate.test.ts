import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { countPaths, generate } from '../src/generate.ts';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));

describe('countPaths', () => {
  it('returns 0 when paths is missing or empty', () => {
    assert.equal(countPaths({ openapi: '3.1.0' }), 0);
    assert.equal(countPaths({ openapi: '3.1.0', paths: {} }), 0);
  });

  it('counts the path entries', () => {
    assert.equal(countPaths({ paths: { '/a': {}, '/b': {} } }), 2);
  });

  it('rejects documents that are not mappings', () => {
    assert.throws(() => countPaths(null), /top level/);
    assert.throws(() => countPaths([]), /top level/);
    assert.throws(() => countPaths({ paths: [] }), /"paths"/);
  });
});

describe('generate', () => {
  let workDir = '';

  before(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'lattice-codegen-'));
  });

  after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('writes types when the schema has paths', async () => {
    const output = join(workDir, 'nested', 'api.types.ts');

    const result = await generate({ input: join(fixtures, 'with-paths.yaml'), output });

    assert.deepEqual(result, { status: 'written', pathCount: 1 });
    const content = await readFile(output, 'utf8');
    assert.match(content, /"\/healthz"/);
    assert.match(content, /export interface paths/);
  });

  it('writes nothing when the schema has no paths', async () => {
    const output = join(workDir, 'empty', 'api.types.ts');

    const result = await generate({ input: join(fixtures, 'no-paths.yaml'), output });

    assert.deepEqual(result, { status: 'skipped', removedStale: false });
    assert.equal(existsSync(output), false);
  });

  it('removes a stale generated file when the schema has no paths', async () => {
    const output = join(workDir, 'stale.ts');
    await writeFile(output, 'export {};\n', 'utf8');

    const result = await generate({ input: join(fixtures, 'no-paths.yaml'), output });

    assert.deepEqual(result, { status: 'skipped', removedStale: true });
    assert.equal(existsSync(output), false);
  });

  it('fails when the input file does not exist', async () => {
    await assert.rejects(
      generate({ input: join(workDir, 'missing.yaml'), output: join(workDir, 'x.ts') }),
      { code: 'ENOENT' },
    );
  });
});
