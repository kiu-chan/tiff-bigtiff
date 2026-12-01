// Extension host tests: the built extension (dist/extension.js, and dist/web/extension.js
// for VS Code for the Web) with a stand-in for the `vscode` module, driven as VS Code
// and the viewer would drive it.
//
//   npm run build && node test/extension.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = join(root, 'test', 'fixtures', 'geo_utm.tif');
const fileBytes = readFileSync(fixture);

class Uri {
  constructor(scheme, path) {
    this.scheme = scheme;
    this.authority = '';
    this.path = path;
  }
  get fsPath() {
    return this.path;
  }
  with({ path }) {
    return new Uri(this.scheme, path ?? this.path);
  }
  toString() {
    return `${this.scheme}://${this.path}`;
  }
  static file(path) {
    return new Uri('file', path);
  }
  static joinPath(base, ...parts) {
    const segments = base.path.split('/');
    for (const part of parts.join('/').split('/')) {
      if (part === '..') segments.pop();
      else if (part && part !== '.') segments.push(part);
    }
    return new Uri(base.scheme, segments.join('/'));
  }
}

class EventEmitter {
  listeners = [];
  event = (listener) => {
    this.listeners.push(listener);
    return { dispose: () => {} };
  };
  fire(value) {
    for (const listener of this.listeners) listener(value);
  }
  dispose() {}
}

/** A stand-in for the `vscode` module that records what the extension does. */
function fakeVscode({ files, settings = {} }) {
  const log = {
    providers: [],
    commands: new Map(),
    clipboard: [],
    saved: [],
    statusMessages: [],
    infoMessages: [],
    configListeners: [],
    opened: [],
    shown: [],
    picks: [],
  };
  const vscode = {
    Uri,
    EventEmitter,
    RelativePattern: class {
      constructor(base, pattern) {
        Object.assign(this, { base, pattern });
      }
    },
    Disposable: { from: (...items) => ({ dispose: () => items.forEach((i) => i.dispose?.()) }) },
    window: {
      registerCustomEditorProvider: (viewType, provider, options) => {
        log.providers.push({ viewType, provider, options });
        return { dispose() {} };
      },
      showSaveDialog: async (options) => {
        log.saveDialog = options;
        return Uri.joinPath(options.defaultUri, '..', 'chosen.png');
      },
      setStatusBarMessage: (text) => log.statusMessages.push(text),
      // Picks the last item.
      showQuickPick: async (items, options) => {
        log.picks.push({ items, options });
        return items[items.length - 1];
      },
      showTextDocument: async (document, options) => log.shown.push({ document, options }),
      showInformationMessage: async (text) => log.infoMessages.push(text),
      showErrorMessage: async (text) => log.infoMessages.push(`error: ${text}`),
    },
    workspace: {
      openTextDocument: async (options) => {
        log.opened.push(options);
        return { options };
      },
      createFileSystemWatcher: () => ({ onDidChange() {}, onDidCreate() {}, dispose() {} }),
      fs: {
        readFile: async (uri) => {
          log.workspaceReads = (log.workspaceReads ?? 0) + 1;
          return files.get(uri.path);
        },
        writeFile: async (uri, data) => log.saved.push({ path: uri.path, data }),
      },
      getConfiguration: (section) => ({ get: (key) => (section === 'tiffBigtiff' ? settings[key] : undefined) }),
      onDidChangeConfiguration: (listener) => {
        log.configListeners.push(listener);
        return { dispose() {} };
      },
    },
    commands: {
      registerCommand: (id, handler) => {
        log.commands.set(id, handler);
        return { dispose() {} };
      },
    },
    env: { clipboard: { writeText: async (text) => log.clipboard.push(text) } },
  };
  return { vscode, log };
}

/** Loads a built extension as VS Code would, with `vscode` and only what `allowed` lets it require. */
function load(bundle, vscode, { node }) {
  const code = readFileSync(join(root, 'dist', bundle), 'utf8');
  const module = { exports: {} };
  const nodeRequire = createRequire(join(root, 'dist', bundle));
  const sandbox = {
    module,
    exports: module.exports,
    require: (name) => {
      if (name === 'vscode') return vscode;
      if (node) return nodeRequire(name);
      throw new Error(`The web extension requires "${name}", which VS Code for the Web does not have.`);
    },
    console,
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ...(node ? { process, Buffer } : {}),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: bundle });
  return module.exports;
}

/** A webview panel that records the messages posted to it. */
function fakePanel() {
  const panel = {
    posted: [],
    receive: undefined,
    visible: true,
    active: true,
    webview: {
      cspSource: 'https://webview.test',
      asWebviewUri: (uri) => uri,
      postMessage: async (message) => {
        panel.posted.push(message);
        return true;
      },
      onDidReceiveMessage: (listener) => {
        panel.receive = listener;
        return { dispose() {} };
      },
    },
    onDidChangeViewState: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
  };
  /** Sends a message from the webview and returns what was posted back meanwhile. */
  panel.send = async (message) => {
    const count = panel.posted.length;
    await panel.receive(message);
    return panel.posted.slice(count);
  };
  return panel;
}

/** Objects made inside the extension's context, as plain objects of this one. */
const plain = (value) => JSON.parse(JSON.stringify(value));

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.log(`  ✗ ${name}\n    ${String(error.stack ?? error).split('\n').slice(0, 4).join('\n    ')}`);
  }
}

for (const [bundle, node] of [
  ['extension.js', true],
  ['web/extension.js', false],
]) {
  console.log(node ? 'Desktop (dist/extension.js)' : 'VS Code for the Web (dist/web/extension.js)');
  const files = new Map([[fixture, new Uint8Array(fileBytes)]]);
  const settings = { defaultColormap: 'viridis', defaultContrast: 'nonsense' };
  const { vscode, log } = fakeVscode({ files, settings });
  const extension = load(bundle, vscode, { node });
  extension.activate({ extensionUri: Uri.file('/ext'), subscriptions: [] });
  const { provider, viewType, options } = log.providers[0];
  const uri = Uri.file(fixture);
  const document = await provider.openCustomDocument(uri);
  const panel = fakePanel();
  await provider.resolveCustomEditor(document, panel);

  await test('registers the viewer and its commands', () => {
    assert.equal(viewType, 'tiffBigtiff.viewer');
    assert.equal(options.webviewOptions.retainContextWhenHidden, true);
    const contributed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).contributes.commands.map((c) => c.command);
    assert.deepEqual([...log.commands.keys()].sort(), contributed.sort());
    assert.match(panel.webview.html, /Content-Security-Policy/);
    // Where the decoders' WebAssembly is, for the page to fetch.
    assert.match(panel.webview.html, /TIFF_WASM_URLS = \{"openjpeg":"[^"]*openjpeg\.wasm","libjxl":"[^"]*libjxl\.wasm"\}/);
  });

  await test('sends the file size and the settings, checked', async () => {
    const [init] = await panel.send({ type: 'ready' });
    assert.deepEqual(plain(init), {
      type: 'init',
      fileName: 'geo_utm.tif',
      fileSize: fileBytes.length,
      settings: { defaultContrast: 'minmax', defaultColormap: 'viridis', parallelDecoding: true },
      panelId: '1',
    });
  });

  await test(node ? 'reads byte ranges from the file' : 'reads byte ranges through the workspace file system', async () => {
    const [result] = await panel.send({ type: 'read', id: 7, ranges: [{ offset: 0, length: 8 }, { offset: fileBytes.length - 4, length: 100 }] });
    assert.equal(result.type, 'readResult');
    assert.equal(result.id, 7);
    assert.deepEqual(Array.from(result.data[0]), Array.from(fileBytes.subarray(0, 8)));
    assert.deepEqual(Array.from(result.data[1]), Array.from(fileBytes.subarray(fileBytes.length - 4)));
    assert.equal(log.workspaceReads ?? 0, node ? 0 : 1, node ? 'local files are read where asked' : 'the file is read once');
    const [error] = await panel.send({ type: 'read', id: 8, ranges: [{ offset: 0, length: 600 * 2 ** 20 }] });
    assert.equal(error.type, 'readError');
  });

  await test('copies text the viewer sends', async () => {
    await panel.send({ type: 'copy', text: '42, 7' });
    assert.deepEqual(log.clipboard, ['42, 7']);
  });

  await test('saves an exported view, with its world file', async () => {
    const data = new Uint8Array([137, 80, 78, 71]);
    await panel.send({ type: 'export', data, name: 'geo_utm.png', worldFile: '10\n0\n0\n-10\n630005\n4833995' });
    assert.equal(log.saveDialog.defaultUri.path, join(dirname(fixture), 'geo_utm.png'));
    assert.deepEqual(
      log.saved.map((s) => s.path),
      [join(dirname(fixture), 'chosen.png'), join(dirname(fixture), 'chosen.pgw')],
    );
    assert.equal(log.saved[0].data, data);
    assert.equal(new TextDecoder().decode(log.saved[1].data), '10\n0\n0\n-10\n630005\n4833995\n');
  });

  await test('runs commands in the viewer they were invoked on', async () => {
    panel.posted.length = 0;
    log.commands.get('tiffBigtiff.copyPixelValue')({ webview: 'tiffBigtiff.viewer', tiffPanel: '1' });
    log.commands.get('tiffBigtiff.exportView')(); // from the command palette: the active viewer
    log.commands.get('tiffBigtiff.openMetadata')();
    assert.deepEqual(plain(panel.posted), [
      { type: 'command', command: 'copyValue' },
      { type: 'command', command: 'exportView' },
      { type: 'command', command: 'openMetadata' },
    ]);
  });

  await test('opens a text of the file in an editor, or the one picked of several', async () => {
    await panel.send({ type: 'openText', items: [{ label: 'Description', text: '<a/>', language: 'xml' }] });
    assert.deepEqual(plain(log.opened), [{ content: '<a/>', language: 'xml' }]);
    assert.equal(log.picks.length, 0);
    assert.equal(log.shown[0].options.preview, false);
    log.opened.length = 0;
    await panel.send({
      type: 'openText',
      items: [
        { label: 'Description', text: 'A DEM', language: 'plaintext' },
        { label: 'GDAL metadata', text: '<GDALMetadata/>', language: 'xml' },
      ],
    });
    assert.deepEqual(
      log.picks[0].items.map((item) => [item.label, item.description]),
      [['Description', 'Text'], ['GDAL metadata', 'XML']],
    );
    assert.deepEqual(plain(log.opened), [{ content: '<GDALMetadata/>', language: 'xml' }]);
  });

  await test('sends changed settings', async () => {
    panel.posted.length = 0;
    settings.parallelDecoding = false;
    log.configListeners[0]({ affectsConfiguration: (section) => section === 'tiffBigtiff' });
    assert.deepEqual(plain(panel.posted), [
      { type: 'settings', settings: { defaultContrast: 'minmax', defaultColormap: 'viridis', parallelDecoding: false } },
    ]);
    delete settings.parallelDecoding;
  });
  document.dispose();
}

console.log(failures ? `\n${failures} test(s) failed` : '\nAll tests passed');
process.exit(failures ? 1 : 0);
