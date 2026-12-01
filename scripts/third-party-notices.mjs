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
    'libjxl (in the JPEG XL decoder, the WebAssembly of @cornerstonejs/codec-libjxl) (BSD-3-Clause)',
    'https://github.com/libjxl/libjxl',
    '',
    readFileSync(join(licenses, 'libjxl.txt'), 'utf8').trim(),
    '',
    'libjxl is built there with Brotli (MIT), Highway (BSD-3-Clause) and skcms (BSD-3-Clause):',
    '',
    'Brotli, https://github.com/google/brotli',
    '',
    readFileSync(join(licenses, 'brotli.txt'), 'utf8').trim(),
    '',
    'Highway, https://github.com/google/highway',
    '',
    readFileSync(join(licenses, 'highway.txt'), 'utf8').trim(),
    '',
    'skcms, https://skia.googlesource.com/skcms',
    '',
    readFileSync(join(licenses, 'skcms.txt'), 'utf8').trim(),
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
  epsgNotice(),
  ['Apache-2.0', '', readFileSync(join(licenses, 'Apache-2.0.txt'), 'utf8').trim()].join('\n'),
);

/** The EPSG data of the coordinate systems table (src/webview/epsg-data.ts), with its version as the table gives it. */
function epsgNotice() {
  const header = readFileSync(join(root, 'src', 'webview', 'epsg-data.ts'), 'utf8').slice(0, 400);
  const version = /Dataset (v[\d.]+)/.exec(header)?.[1];
  const proj = /PROJ ([\d.]+)/.exec(header)?.[1];
  if (!version || !proj) throw new Error('src/webview/epsg-data.ts does not say its EPSG and PROJ versions');
  return [
    'EPSG Geodetic Parameter Dataset',
    'https://epsg.org',
    '',
    'The viewer converts map coordinates to latitude and longitude with parameters of',
    'coordinate reference systems, ellipsoids, prime meridians and transformations to',
    `WGS 84 from the EPSG Geodetic Parameter Dataset, ${version}, as the database of PROJ`,
    `${proj} holds it (scripts/epsg_table.py writes them to src/webview/epsg-data.ts).`,
    'The EPSG Dataset is owned by the International Association of Oil & Gas Producers',
    '(IOGP), which publishes it at no charge, and is used under its terms of use:',
    'https://epsg.org/terms-of-use.html. Values are converted, with numerical',
    'equivalence, to decimal degrees, to the units of the coordinates, and to the',
    'position vector convention for rotations.',
  ].join('\n');
}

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
