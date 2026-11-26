import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { generateWs } from './generate-ws.ts';

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

const { values } = parseArgs({
  options: {
    input: { type: 'string', default: resolve(repoRoot, 'contracts', 'shared-types') },
    output: {
      type: 'string',
      default: resolve(repoRoot, 'frontend', 'src', 'app', 'core', 'ws', 'generated'),
    },
  },
  strict: true,
});

const display = (path: string): string => relative(process.cwd(), path) || path;

try {
  const result = await generateWs({ input: resolve(values.input), outputDir: resolve(values.output) });
  console.log(
    `Wrote ${result.files.map(display).join(', ')} (${String(result.roots.length)} schemas).`,
  );
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Code generation failed: ${message}`);
  process.exitCode = 1;
}
