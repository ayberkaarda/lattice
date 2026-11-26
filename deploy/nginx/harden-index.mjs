// Makes the built index.html compatible with a CSP that has no inline scripts.
//
// Angular's critical-CSS inlining emits a <link media="print" data-beasties-media>
// plus one inline <script> that flips the media attribute after load. This
// script removes that inline script and applies the media switch at build
// time. If the build no longer emits it (for example because critical CSS
// inlining was turned off), the file is left unchanged. It fails when any
// inline <script> remains afterwards.
//
// Usage: node harden-index.mjs <path to index.html>

import { readFileSync, writeFileSync } from 'node:fs';

const path = process.argv[2];
if (!path) {
  console.error('usage: node harden-index.mjs <index.html>');
  process.exit(2);
}

let html = readFileSync(path, 'utf8');

const switcher = /<script>document\.querySelectorAll\('link\[data-beasties-media\]'\)[^<]*<\/script>/;
if (switcher.test(html)) {
  html = html.replace(switcher, '');
  html = html.replace(
    /<link([^>]*?) media="print" data-beasties-media="([^"]*)"([^>]*)>/g,
    (_match, before, media, after) => `<link${before} media="${media}"${after}>`,
  );
  // The <noscript> fallback duplicates the now plain stylesheet link.
  html = html.replace(/<noscript>\s*<link[^>]*rel="stylesheet"[^>]*>\s*<\/noscript>/g, '');
}

const inline = html.match(/<script(?![^>]*\ssrc=)[^>]*>/g);
if (inline) {
  console.error(`inline scripts remain in ${path}: ${inline.join(' ')}`);
  process.exit(1);
}

writeFileSync(path, html);
console.log(`${path}: no inline scripts`);
