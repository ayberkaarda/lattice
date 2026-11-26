import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { generate } from './generate.ts';

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

const { values } = parseArgs({
  options: {
    input: { type: 'string', default: resolve(repoRoot, 'contracts', 'openapi.yaml') },
    output: {
      type: 'string',
      default: resolve(repoRoot, 'frontend', 'src', 'app', 'core', 'http', 'api.types.ts'),
    },
  },
  strict: true,
});

const input = resolve(values.input);
const output = resolve(values.output);
const display = (path: string): string => relative(process.cwd(), path) || path;

try {
  const result = await generate({ input, output });
  if (result.status === 'written') {
    console.log(`Wrote ${display(output)} (${String(result.pathCount)} paths).`);
  } else {
    const suffix = result.removedStale ? `; removed stale ${display(output)}` : '';
    console.log(`No paths in ${display(input)}: nothing generated${suffix}.`);
  }
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Code generation failed: ${message}`);
  process.exitCode = 1;
}
