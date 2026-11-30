// Writes ThirdPartyNotices.txt: the licenses of the third-party code that the
// extension bundles, as esbuild finds it in the bundles.
//
//   node scripts/third-party-notices.mjs           write the file
//   node scripts/third-party-notices.mjs --check   fail if it is out of date (CI)
//
// Packages that do not ship their license text have it in scripts/licenses/.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const licenses = join(root, 'scripts', 'licenses');
const out = join(root, 'ThirdPartyNotices.txt');

// The entry points of esbuild.mjs.
const entries = [
  { entryPoints: ['src/extension.ts'], platform: 'node', external: ['vscode'] },
  { entryPoints: ['src/extensionWeb.ts'], platform: 'browser', external: ['vscode'] },
  { entryPoints: ['src/webview/main.ts'], platform: 'browser' },
  { entryPoints: ['src/webview/worker.ts'], platform: 'browser', external: ['fs', 'path'] },
];

const packages = new Set();
for (const options of entries) {
  const { metafile } = await esbuild.build({ ...options, absWorkingDir: root, bundle: true, write: false, metafile: true, logLevel: 'error' });
  for (const input of Object.keys(metafile.inputs)) {
    const match = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (match) packages.add(match[1]);
  }
}

function licenseText(name) {
  const vendored = join(licenses, `${name.replace('/', '__')}.txt`);
  if (existsSync(vendored)) {
    return readFileSync(vendored, 'utf8');
  }
  const dir = join(root, 'node_modules', name);
  const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  if (!file) {
    throw new Error(`No license text for ${name}: add it to scripts/licenses/${name.replace('/', '__')}.txt`);
  }
  return readFileSync(join(dir, file), 'utf8');
}

const sections = [...packages].sort().map((name) => {
  const pkg = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8'));
  const repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  const license = /^\(.*\)$/.test(pkg.license) ? pkg.license : `(${pkg.license})`;
  return [`${name} ${pkg.version} ${license}`, repository ?? pkg.homepage ?? '', '', licenseText(name).trim()].join('\n');
});
sections.push(
  [
    'OpenJPEG (in the JPEG 2000 decoder, the WebAssembly of @cornerstonejs/codec-openjpeg) (BSD-2-Clause)',
    'https://github.com/uclouvain/openjpeg',
    '',
    readFileSync(join(licenses, 'openjpeg.txt'), 'utf8').trim(),
  ].join('\n'),
  [
    'Colour maps',
    '',
    'Viridis, magma, inferno and plasma: by Nathaniel J. Smith, Stefan van der Walt and Eric Firing,',
    'released under CC0 (https://creativecommons.org/publicdomain/zero/1.0/); the values of matplotlib',
    'and d3-scale-chromatic.',
    '',
    'Turbo: Copyright 2019 Google LLC, by Anton Mikhailov. Licensed under the Apache License, Version 2.0',
    '(see Apache-2.0 below); the polynomial approximation of d3-scale-chromatic',
    '(https://github.com/d3/d3-scale-chromatic, ISC License, Copyright 2010-2026 Mike Bostock).',
  ].join('\n'),
  ['Apache-2.0', '', readFileSync(join(licenses, 'Apache-2.0.txt'), 'utf8').trim()].join('\n'),
);

const rule = '-'.repeat(78);
const text = `TIFF/BigTIFF Viewer includes the following third-party software.\n\n${rule}\n\n${sections.join(`\n\n${rule}\n\n`)}\n`;

if (process.argv.includes('--check')) {
  if (!existsSync(out) || readFileSync(out, 'utf8') !== text) {
    console.error('ThirdPartyNotices.txt is out of date. Run: node scripts/third-party-notices.mjs');
    process.exit(1);
  }
  console.log('ThirdPartyNotices.txt is up to date.');
} else {
  writeFileSync(out, text);
  console.log(`Wrote ThirdPartyNotices.txt (${packages.size} packages).`);
}
