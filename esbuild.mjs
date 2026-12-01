import { copyFileSync, mkdirSync } from 'node:fs';
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const common = {
  bundle: true,
  minify: production,
  sourcemap: production ? false : 'linked',
  logLevel: 'info',
  legalComments: 'none',
};

const builds = [
  // Extension host (Node.js)
  {
    ...common,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode'],
  },
  // Extension host in VS Code for the Web (a web worker: no Node.js)
  {
    ...common,
    entryPoints: ['src/extensionWeb.ts'],
    outfile: 'dist/web/extension.js',
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    external: ['vscode'],
  },
  // Webview UI
  {
    ...common,
    entryPoints: ['src/webview/main.ts'],
    outfile: 'dist/webview/main.js',
    platform: 'browser',
    format: 'iife',
    target: 'chrome114',
  },
  // Decoder worker running inside the webview
  {
    ...common,
    entryPoints: ['src/webview/worker.ts'],
    outfile: 'dist/webview/worker.js',
    platform: 'browser',
    format: 'iife',
    target: 'chrome114',
    // The OpenJPEG module requires these only when it runs in Node.js.
    external: ['fs', 'path'],
  },
];

// The JPEG 2000 and JPEG XL decoders' WebAssembly, fetched by the worker when a file needs it.
mkdirSync('dist/webview', { recursive: true });
copyFileSync('node_modules/@cornerstonejs/codec-openjpeg/dist/openjpegwasm_decode.wasm', 'dist/webview/openjpeg.wasm');
copyFileSync('node_modules/@cornerstonejs/codec-libjxl/dist/jpegxlwasm_decode.wasm', 'dist/webview/libjxl.wasm');

if (watch) {
  for (const options of builds) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
  }
} else {
  await Promise.all(builds.map((options) => esbuild.build(options)));
}
