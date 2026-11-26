import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

import openapiTS, { astToString } from 'openapi-typescript';
import { parse } from 'yaml';

export interface GenerateOptions {
  /** Path of the OpenAPI document (YAML or JSON). */
  readonly input: string;
  /** Path of the TypeScript file to write. */
  readonly output: string;
}

export type GenerateResult =
  | { readonly status: 'written'; readonly pathCount: number }
  | { readonly status: 'skipped'; readonly removedStale: boolean };

/** Counts the operations' path entries of a parsed OpenAPI document. */
export function countPaths(document: unknown): number {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    throw new Error('The OpenAPI document must be a mapping at the top level.');
  }
  const paths = (document as Readonly<Record<string, unknown>>)['paths'];
  if (paths === undefined || paths === null) {
    return 0;
  }
  if (typeof paths !== 'object' || Array.isArray(paths)) {
    throw new Error('The "paths" member of the OpenAPI document must be a mapping.');
  }
  return Object.keys(paths).length;
}

/**
 * Generates TypeScript types from the OpenAPI document. When the document has no paths,
 * nothing is written and a previously generated file is removed so it cannot go stale.
 */
export async function generate(options: GenerateOptions): Promise<GenerateResult> {
  const source = await readFile(options.input, 'utf8');
  const pathCount = countPaths(parse(source));

  if (pathCount === 0) {
    const removedStale = existsSync(options.output);
    if (removedStale) {
      await rm(options.output);
    }
    return { status: 'skipped', removedStale };
  }

  const ast = await openapiTS(pathToFileURL(options.input), {
    alphabetize: true,
    immutable: true,
  });
  await mkdir(dirname(options.output), { recursive: true });
  await writeFile(options.output, astToString(ast), 'utf8');
  return { status: 'written', pathCount };
}
