import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A JSON Schema node as read from disk. */
export type SchemaNode = Readonly<Record<string, unknown>>;

/** One exported root: `<stem>.schema.json` with its title. */
export interface SharedRoot {
  readonly file: string;
  readonly title: string;
}

/**
 * Every definition of every shared-types file, merged into one namespace. Each root is a
 * definition named after its title; the definitions nested in a root are hoisted next to it.
 */
export interface SharedBundle {
  readonly roots: readonly SharedRoot[];
  /** Definitions sorted by name; `$ref`s point at `#/$defs/<name>`. */
  readonly defs: ReadonlyMap<string, SchemaNode>;
}

export const SCHEMA_SUFFIX = '.schema.json';
export const DIALECT = 'https://json-schema.org/draft/2020-12/schema';
export const BUNDLE_ID = 'urn:lattice:shared-types';

const NAME = /^[A-Z][A-Za-z0-9]*$/;
const LOCAL_REF = /^#\/\$defs\/([A-Za-z0-9]+)$/;

export function isSchemaNode(value: unknown): value is SchemaNode {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Canonical JSON with sorted keys, used to compare definitions. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (isSchemaNode(value)) {
    const members = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

function checkRefs(node: unknown, file: string): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      checkRefs(item, file);
    }
    return;
  }
  if (!isSchemaNode(node)) {
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && (typeof value !== 'string' || !LOCAL_REF.test(value))) {
      throw new Error(`${file}: only local "#/$defs/<Name>" references are supported.`);
    }
    checkRefs(value, file);
  }
}

function addDef(defs: Map<string, SchemaNode>, name: string, schema: SchemaNode, file: string): void {
  if (!NAME.test(name)) {
    throw new Error(`${file}: "${name}" is not a valid type name.`);
  }
  const existing = defs.get(name);
  if (existing !== undefined && canonicalJson(existing) !== canonicalJson(schema)) {
    throw new Error(`${file}: definition "${name}" differs from an earlier file.`);
  }
  defs.set(name, schema);
}

/** Merges parsed schema documents (file name -> document) into one bundle. */
export function bundle(documents: ReadonlyMap<string, unknown>): SharedBundle {
  const defs = new Map<string, SchemaNode>();
  const roots: SharedRoot[] = [];
  for (const file of [...documents.keys()].sort()) {
    const document = documents.get(file);
    if (!isSchemaNode(document)) {
      throw new Error(`${file}: a schema document must be an object.`);
    }
    if (document['$schema'] !== DIALECT) {
      throw new Error(`${file}: "$schema" must be ${DIALECT}.`);
    }
    const title = document['title'];
    if (typeof title !== 'string') {
      throw new Error(`${file}: the root schema needs a "title".`);
    }
    if (roots.some((existing) => existing.title === title)) {
      throw new Error(`${file}: the root title "${title}" is already used by another file.`);
    }
    checkRefs(document, file);
    const { $defs: nested, $schema: _dialect, $id: _id, ...root } = document;
    if (nested !== undefined) {
      if (!isSchemaNode(nested)) {
        throw new Error(`${file}: "$defs" must be an object.`);
      }
      for (const [name, schema] of Object.entries(nested)) {
        if (!isSchemaNode(schema)) {
          throw new Error(`${file}: definition "${name}" must be an object.`);
        }
        addDef(defs, name, schema, file);
      }
    }
    addDef(defs, title, root, file);
    roots.push({ file, title });
  }
  const sorted = new Map([...defs.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { roots: roots.sort((a, b) => (a.title < b.title ? -1 : 1)), defs: sorted };
}

/** Reads every `*.schema.json` file of a directory (sub-directories are ignored). */
export async function loadBundle(directory: string): Promise<SharedBundle> {
  const entries = await readdir(directory, { withFileTypes: true });
  const documents = new Map<string, unknown>();
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(SCHEMA_SUFFIX)) {
      documents.set(entry.name, JSON.parse(await readFile(join(directory, entry.name), 'utf8')));
    }
  }
  if (documents.size === 0) {
    throw new Error(`No ${SCHEMA_SUFFIX} files in ${directory}.`);
  }
  return bundle(documents);
}

/** The bundle as one JSON Schema document whose definitions validators can reference. */
export function bundleDocument(shared: SharedBundle): SchemaNode {
  return { $schema: DIALECT, $id: BUNDLE_ID, $defs: Object.fromEntries(shared.defs) };
}
