import { Ajv2020 } from 'ajv/dist/2020.js';
import ucs2length from 'ajv/dist/runtime/ucs2length.js';
import standaloneCode from 'ajv/dist/standalone/index.js';

import {
  BUNDLE_ID,
  bundleDocument,
  isSchemaNode,
  type SchemaNode,
  type SharedBundle,
} from './shared-types.ts';
import { docComment, GENERATED_HEADER } from './typescript.ts';

/** Annotations that do not affect validation; dropped so the embedded schemas stay small. */
const ANNOTATIONS = new Set(['title', 'description']);

/**
 * Self-contained Ajv runtime helpers that may be inlined. Each maps the expression Ajv emits
 * to the helper's source, so the generated module imports nothing.
 */
const INLINE_RUNTIME = new Map<string, string>([
  [ucs2length.default.code, `(${ucs2length.default.toString()})`],
]);

/** Constructs a CSP without `unsafe-eval` forbids, and module loading the output must not do. */
const FORBIDDEN = [
  { pattern: /\beval\s*\(/, label: 'eval' },
  { pattern: /\bnew\s+Function\b/, label: 'new Function' },
  { pattern: /\bFunction\s*\(/, label: 'Function()' },
  { pattern: /\brequire\s*\(/, label: 'require()' },
  { pattern: /^\s*import\b/m, label: 'import' },
];

export interface ValidatorModule {
  /** ESM JavaScript with one exported validator per root. */
  readonly js: string;
  /** Type declarations for `js`. */
  readonly dts: string;
}

function stripAnnotations(node: unknown, inProperties = false): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => stripAnnotations(item));
  }
  if (!isSchemaNode(node)) {
    return node;
  }
  const entries = Object.entries(node)
    // Inside "properties" the keys are member names, which may be "title" or "description".
    .filter(([key]) => inProperties || !ANNOTATIONS.has(key))
    .map(([key, value]) => [key, stripAnnotations(value, !inProperties && key === 'properties')]);
  return Object.fromEntries(entries);
}

export function validatorName(title: string): string {
  return `validate${title}`;
}

/** Replaces Ajv runtime `require` calls by inlined helpers and rejects anything left over. */
export function inlineRuntime(code: string): string {
  const inlined = code.replace(/require\("[^"]+"\)\.default/g, (expression) => {
    const helper = INLINE_RUNTIME.get(expression);
    if (helper === undefined) {
      throw new Error(`The generated validators need an unsupported runtime helper: ${expression}`);
    }
    return helper;
  });
  assertCspSafe(inlined);
  return inlined;
}

/** Throws when the code would need `eval`-like constructs or load other modules. */
export function assertCspSafe(code: string): void {
  for (const { pattern, label } of FORBIDDEN) {
    if (pattern.test(code)) {
      throw new Error(`The generated validators must not use ${label}.`);
    }
  }
}

function renderDeclarations(shared: SharedBundle): string {
  const titles = shared.roots.map((root) => root.title);
  const declarations = titles.map((title) => {
    const description = shared.defs.get(title)?.['description'];
    return `${docComment(description)}export declare const ${validatorName(title)}: Validator<${title}>;\n`;
  });
  return [
    GENERATED_HEADER,
    `import type { ${titles.join(', ')} } from './messages';\n`,
    '/** One validation failure, as reported by Ajv. */',
    'export interface ValidationError {',
    '  readonly instancePath: string;',
    '  readonly schemaPath: string;',
    '  readonly keyword: string;',
    '  readonly params: Readonly<Record<string, unknown>>;',
    '  readonly message?: string;',
    '}\n',
    '/** A type guard; the failures of its last call are kept in `errors` (`null` when valid). */',
    'export interface Validator<T> {',
    '  (data: unknown): data is T;',
    '  readonly errors?: readonly ValidationError[] | null;',
    '}\n',
    declarations.join('\n'),
  ].join('\n');
}

/** Compiles one standalone validator per root of the bundle. */
export function renderValidators(shared: SharedBundle): ValidatorModule {
  const ajv = new Ajv2020({
    code: { source: true, esm: true, lines: true },
    strict: true,
    discriminator: true,
    allErrors: false,
    // One function per definition, called by reference: keeps the module compact.
    inlineRefs: false,
  });
  ajv.addSchema(stripAnnotations(bundleDocument(shared)) as SchemaNode);
  const exports = Object.fromEntries(
    shared.roots.map((root) => [validatorName(root.title), `${BUNDLE_ID}#/$defs/${root.title}`]),
  );
  const code = inlineRuntime(standaloneCode.default(ajv, exports));
  return { js: `${GENERATED_HEADER}${code}\n`, dts: renderDeclarations(shared) };
}
