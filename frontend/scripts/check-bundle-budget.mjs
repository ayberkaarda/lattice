// Checks the initial bundle of a production build against the gzipped size budget.
//
// Usage (after `ng build --stats-json`): node scripts/check-bundle-budget.mjs [options]
//   --dist <dir>       build output directory (default: dist/lattice)
//   --budget-kb <n>    budget for the initial JavaScript, gzipped, in kB (default: 350)
//   --json <file>      also write the measurement as JSON
//
// The initial files are the scripts and stylesheets that index.html loads, plus every chunk
// they import statically (followed through the esbuild metafile that --stats-json writes).
// Lazy chunks (dynamic imports) are not initial. Sizes are gzip level 9 of the emitted bytes;
// 1 kB = 1000 bytes, as in the Angular CLI. The budget applies to the initial JavaScript
// (main + vendor code, which this build bundles into main, plus polyfills); the initial CSS is
// reported next to it. A Markdown table is appended to $GITHUB_STEP_SUMMARY when it is set.
// Exit status: 0 within budget, 1 over budget, 2 usage or input error.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { argv, env, exit, stderr, stdout } from 'node:process';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const KB = 1000;

function fail(message) {
  stderr.write(`error: ${message}\n`);
  exit(2);
}

function parseArgs(args) {
  const options = { dist: 'dist/lattice', budgetKb: 350, json: null };
  for (let i = 0; i < args.length; i++) {
    const value = args[i + 1];
    switch (args[i]) {
      case '--dist':
        options.dist = value ?? fail('--dist needs a value');
        i++;
        break;
      case '--budget-kb':
        options.budgetKb = Number(value);
        if (!(options.budgetKb > 0)) fail('--budget-kb needs a positive number');
        i++;
        break;
      case '--json':
        options.json = value ?? fail('--json needs a value');
        i++;
        break;
      default:
        fail(`unknown option ${args[i]}`);
    }
  }
  return options;
}

/** Files that index.html loads directly: module scripts and stylesheets. */
function entryFiles(html) {
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]);
  const styles = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/g)].map(
    (m) => m[1],
  );
  return [...scripts, ...styles].filter((file) => !/^[a-z]+:|^\/\//i.test(file));
}

/** The entry files plus every output they import statically, transitively. */
function initialFiles(entries, metafile) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    const output = metafile.outputs[file];
    if (!output) fail(`${file} is loaded by index.html but missing from the build stats`);
    for (const imported of output.imports ?? []) {
      if (imported.kind === 'import-statement' && !imported.external) queue.push(imported.path);
    }
  }
  return [...seen];
}

/** Bytes of each source group (package or app folder) in the given output. */
function composition(output) {
  const groups = new Map();
  for (const [input, { bytesInOutput }] of Object.entries(output.inputs ?? {})) {
    const pkg = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input);
    const key = pkg ? pkg[1] : input.split('/').slice(0, 5).join('/');
    groups.set(key, (groups.get(key) ?? 0) + bytesInOutput);
  }
  return [...groups.entries()].sort((a, b) => b[1] - a[1]);
}

const kb = (bytes) => (bytes / KB).toFixed(2);

function measure(options) {
  const dist = resolve(options.dist);
  const browser = join(dist, 'browser');
  const statsPath = join(dist, 'browser-stats.json');
  const indexPath = join(browser, 'index.html');
  if (!existsSync(indexPath)) fail(`${indexPath} not found; run a production build first`);
  if (!existsSync(statsPath)) fail(`${statsPath} not found; build with --stats-json`);
  const metafile = JSON.parse(readFileSync(statsPath, 'utf8'));
  const files = initialFiles(entryFiles(readFileSync(indexPath, 'utf8')), metafile).map((name) => {
    const bytes = readFileSync(join(browser, name));
    return {
      name,
      kind: name.endsWith('.css') ? 'css' : 'js',
      raw: bytes.length,
      gzip: gzipSync(bytes, { level: 9 }).length,
      brotli: brotliCompressSync(bytes, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
      }).length,
    };
  });
  const total = (kind, key) =>
    files.filter((file) => file.kind === kind).reduce((sum, file) => sum + file[key], 0);
  const main = files.find((file) => file.name.startsWith('main-'));
  if (!main) fail('no main-*.js among the initial files');
  return {
    budget_kb: options.budgetKb,
    files,
    js: { raw: total('js', 'raw'), gzip: total('js', 'gzip'), brotli: total('js', 'brotli') },
    css: { raw: total('css', 'raw'), gzip: total('css', 'gzip'), brotli: total('css', 'brotli') },
    main_composition: composition(metafile.outputs[main.name])
      .slice(0, 10)
      .map(([group, bytes]) => ({ group, minified_bytes: bytes })),
  };
}

function textReport(result, passed) {
  const rows = [
    ['file', 'raw kB', 'gzip kB', 'brotli kB'],
    ...result.files.map((f) => [f.name, kb(f.raw), kb(f.gzip), kb(f.brotli)]),
    ['initial JS total', kb(result.js.raw), kb(result.js.gzip), kb(result.js.brotli)],
    ['initial CSS total', kb(result.css.raw), kb(result.css.gzip), kb(result.css.brotli)],
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  const line = (row) =>
    row.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join('  ');
  const verdict = passed ? 'pass' : 'FAIL';
  return [
    line(rows[0]),
    widths.map((w) => '-'.repeat(w)).join('  '),
    ...rows.slice(1).map(line),
    '',
    `budget: initial JS gzipped < ${result.budget_kb} kB -> ${kb(result.js.gzip)} kB: ${verdict}`,
    '',
    'largest parts of main (esbuild metafile bytes, before the final optimization pass):',
    ...result.main_composition.map(
      ({ group, minified_bytes }) => `  ${kb(minified_bytes).padStart(8)} kB  ${group}`,
    ),
  ].join('\n');
}

function markdownReport(result, passed) {
  return [
    '### Frontend initial bundle',
    '',
    '| file | raw kB | gzip kB | brotli kB |',
    '|---|---:|---:|---:|',
    ...result.files.map((f) => `| ${f.name} | ${kb(f.raw)} | ${kb(f.gzip)} | ${kb(f.brotli)} |`),
    `| **initial JS** | ${kb(result.js.raw)} | **${kb(result.js.gzip)}** | ${kb(result.js.brotli)} |`,
    `| initial CSS | ${kb(result.css.raw)} | ${kb(result.css.gzip)} | ${kb(result.css.brotli)} |`,
    '',
    `Budget: initial JS gzipped < ${result.budget_kb} kB: **${passed ? 'pass' : 'FAIL'}**`,
    '',
  ].join('\n');
}

const options = parseArgs(argv.slice(2));
const result = measure(options);
const passed = result.js.gzip < options.budgetKb * KB;
stdout.write(textReport(result, passed) + '\n');
if (options.json) {
  writeFileSync(options.json, JSON.stringify({ ...result, passed }, null, 2) + '\n');
}
if (env.GITHUB_STEP_SUMMARY) {
  appendFileSync(env.GITHUB_STEP_SUMMARY, markdownReport(result, passed));
}
exit(passed ? 0 : 1);
