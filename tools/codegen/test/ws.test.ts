import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

import { generateWs, OUTPUT_FILES } from '../src/generate-ws.ts';
import { loadBundle } from '../src/shared-types.ts';
import { assertCspSafe, inlineRuntime, renderValidators } from '../src/validators.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const sharedTypes = join(repoRoot, 'contracts', 'shared-types');
const committedOutput = join(repoRoot, 'frontend', 'src', 'app', 'core', 'ws', 'generated');

interface ConformanceCase {
  readonly name: string;
  readonly value: unknown;
}

interface Conformance {
  readonly cases: Readonly<
    Record<string, { readonly valid: readonly ConformanceCase[]; readonly invalid: readonly ConformanceCase[] }>
  >;
}

type Validators = Readonly<Record<string, ((data: unknown) => boolean) & { errors?: unknown }>>;

const conformance = JSON.parse(
  await readFile(join(sharedTypes, 'fixtures', 'conformance.json'), 'utf8'),
) as Conformance;

describe('generateWs', () => {
  let workDir = '';
  let validators: Validators = {};

  before(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'lattice-ws-'));
    await generateWs({ input: sharedTypes, outputDir: workDir });
    // The frontend bundler treats the file as ESM; tell Node the same.
    await writeFile(join(workDir, 'package.json'), '{"type":"module"}\n', 'utf8');
    validators = (await import(pathToFileURL(join(workDir, 'validators.js')).href)) as Validators;
  });

  after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('exports one validator per shared root', async () => {
    const shared = await loadBundle(sharedTypes);
    assert.deepEqual(
      Object.keys(validators).sort(),
      shared.roots.map((root) => `validate${root.title}`).sort(),
    );
  });

  it('has conformance cases for every validator', () => {
    assert.deepEqual(
      Object.keys(conformance.cases).map((root) => `validate${root}`).sort(),
      Object.keys(validators).sort(),
    );
  });

  for (const [root, groups] of Object.entries(conformance.cases)) {
    describe(root, () => {
      for (const { name, value } of groups.valid) {
        it(`accepts: ${name}`, () => {
          const validate = validators[`validate${root}`];
          assert.ok(validate);
          assert.equal(validate(value), true, JSON.stringify(validate.errors));
          assert.equal(validate.errors, null);
        });
      }
      for (const { name, value } of groups.invalid) {
        it(`rejects: ${name}`, () => {
          const validate = validators[`validate${root}`];
          assert.ok(validate);
          assert.equal(validate(value), false);
          assert.ok(Array.isArray(validate.errors) && validate.errors.length > 0);
        });
      }
    });
  }

  it('produces a self-contained, CSP-safe module', async () => {
    const js = await readFile(join(workDir, 'validators.js'), 'utf8');
    assert.doesNotMatch(js, /\beval\s*\(|new\s+Function|\brequire\s*\(|^\s*import\b/m);
    assert.match(js, /^export const validateCanonicalOperation = /m);
  });

  it('is deterministic', async () => {
    const second = await mkdtemp(join(tmpdir(), 'lattice-ws-'));
    try {
      await generateWs({ input: sharedTypes, outputDir: second });
      for (const name of OUTPUT_FILES) {
        assert.equal(await readFile(join(second, name), 'utf8'), await readFile(join(workDir, name), 'utf8'));
      }
    } finally {
      await rm(second, { recursive: true, force: true });
    }
  });

  it('matches the files committed in the frontend', async () => {
    for (const name of OUTPUT_FILES) {
      const fresh = await readFile(join(workDir, name), 'utf8');
      const committed = await readFile(join(committedOutput, name), 'utf8');
      assert.equal(committed, fresh, `${name} is stale: run "npm run generate:ws".`);
    }
  });

  it('type-checks under the strict frontend compiler options', async () => {
    const usage = join(workDir, 'usage.ts');
    await writeFile(
      usage,
      [
        "import type { CanonicalOperation, OperationSubmission, Style } from './messages';",
        "import { validateCanonicalOperation, validateStyle, type ValidationError } from './validators';",
        '',
        'export function nodeIdOf(data: unknown): string | null {',
        '  if (!validateCanonicalOperation(data)) {',
        '    const errors: readonly ValidationError[] | null | undefined = validateCanonicalOperation.errors;',
        '    return errors?.[0]?.instancePath ?? null;',
        '  }',
        '  const op: CanonicalOperation = data;',
        "  return op.kind === 'node.create' ? op.result.node.id : null;",
        '}',
        '',
        "export const submission: OperationSubmission = {",
        "  client_id: 'c', client_seq: 1, kind: 'link.delete', payload: { link_id: 'l' },",
        '};',
        "export const style: Style | null = validateStyle({ color: '#000000' }) ? { icon: 'star' } : null;",
        '',
      ].join('\n'),
      'utf8',
    );
    const program = ts.createProgram(
      [join(workDir, 'messages.ts'), join(workDir, 'validators.d.ts'), usage],
      {
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        noPropertyAccessFromIndexSignature: true,
        noImplicitOverride: true,
        noImplicitReturns: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        isolatedModules: true,
        verbatimModuleSyntax: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.Preserve,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        types: [],
        noEmit: true,
      },
    );
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    assert.deepEqual(diagnostics, []);
  });
});

describe('renderValidators', () => {
  it('compiles a bundle into named validators', () => {
    const module = renderValidators({
      roots: [{ file: 'n.schema.json', title: 'Name' }],
      defs: new Map([['Name', { type: 'string', maxLength: 3, title: 'Name', description: 'A name.' }]]),
    });
    assert.match(module.js, /export const validateName = /);
    assert.doesNotMatch(module.js, /A name\./);
    assert.match(module.dts, /\/\*\* A name\. \*\/\nexport declare const validateName: Validator<Name>;/);
    assert.match(module.dts, /import type \{ Name \} from '\.\/messages';/);
  });

  it('keeps members called title or description', () => {
    const module = renderValidators({
      roots: [{ file: 'd.schema.json', title: 'Doc' }],
      defs: new Map([
        [
          'Doc',
          {
            type: 'object',
            additionalProperties: false,
            properties: { title: { type: 'string' }, description: { type: 'string' } },
            required: ['title'],
          },
        ],
      ]),
    });
    assert.match(module.js, /"title"/);
    assert.match(module.js, /"description"/);
  });
});

describe('inlineRuntime', () => {
  it('inlines the code-point length helper', () => {
    const code = inlineRuntime('const func2 = require("ajv/dist/runtime/ucs2length").default;');
    assert.match(code, /^const func2 = \(function ucs2length\(str\) \{/);
  });

  it('rejects other runtime helpers', () => {
    assert.throws(
      () => inlineRuntime('const func0 = require("ajv/dist/runtime/equal").default;'),
      /unsupported runtime helper/,
    );
  });

  it('rejects eval-like and module-loading code', () => {
    for (const code of ['eval("1")', 'new Function("return 1")', 'Function("x")', 'require("x")', 'import x from "y";']) {
      assert.throws(() => assertCspSafe(code), /must not use/);
    }
    assert.doesNotThrow(() => assertCspSafe('function validate(data) { return evaluated; }'));
  });
});
