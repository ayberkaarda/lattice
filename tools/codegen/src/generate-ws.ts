import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { loadBundle } from './shared-types.ts';
import { renderTypes } from './typescript.ts';
import { renderValidators } from './validators.ts';

export interface GenerateWsOptions {
  /** Directory holding the `*.schema.json` files. */
  readonly input: string;
  /** Directory to write `messages.ts`, `validators.js` and `validators.d.ts` into. */
  readonly outputDir: string;
}

export interface GenerateWsResult {
  readonly roots: readonly string[];
  readonly files: readonly string[];
}

export const OUTPUT_FILES = ['messages.ts', 'validators.js', 'validators.d.ts'] as const;

/** Generates the realtime contract types and standalone validators from the shared schemas. */
export async function generateWs(options: GenerateWsOptions): Promise<GenerateWsResult> {
  const shared = await loadBundle(options.input);
  const validators = renderValidators(shared);
  const contents: Readonly<Record<(typeof OUTPUT_FILES)[number], string>> = {
    'messages.ts': renderTypes(shared),
    'validators.js': validators.js,
    'validators.d.ts': validators.dts,
  };
  await mkdir(options.outputDir, { recursive: true });
  const files: string[] = [];
  for (const name of OUTPUT_FILES) {
    const path = join(options.outputDir, name);
    await writeFile(path, contents[name], 'utf8');
    files.push(path);
  }
  return { roots: shared.roots.map((root) => root.title), files };
}
