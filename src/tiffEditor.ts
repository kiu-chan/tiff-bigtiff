import * as vscode from 'vscode';
import { isColormap } from './shared/colormaps';
import type { ByteRange, HostToWebview, TextToOpen, ViewerCommand, ViewerSettings, WebviewToHost } from './shared/protocol';

/** Largest single read served to the webview (protects against corrupt byte counts). */
const MAX_READ_BYTES = 512 * 1024 * 1024;

/** A file opened for reads at any position (Node's file handles, in the desktop extension). */
export interface RandomAccessFile {
  size: number;
  /** Reads into `buffer` from `position`; returns the bytes read (0 at the end). */
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<number>;
  close(): Promise<void>;
}

/** Opens local files for positional reads, where the platform can (not in VS Code for the Web). */
export type OpenLocalFile = (uri: vscode.Uri) => Promise<RandomAccessFile>;

/**
 * Random access to the bytes of a TIFF file.
 *
 * Local files are read with positional reads so that multi-gigabyte BigTIFFs
 * never have to be loaded into memory. Files on other file systems (virtual
 * workspaces, VS Code for the Web) are read once through `vscode.workspace.fs`.
 */
class TiffDocument implements vscode.CustomDocument {
  private file: RandomAccessFile | undefined;
  private bytes: Uint8Array | undefined;
  private opening: Promise<void> | undefined;
  size = 0;

  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;
  private readonly watcher: vscode.FileSystemWatcher;
  private changeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly uri: vscode.Uri,
    private readonly openLocal: OpenLocalFile | undefined,
  ) {
    // Watch the folder (not recursively) for this file. A pattern made from the
    // file name would misread names with glob characters, such as "scan[1].tif".
    const folder = vscode.Uri.joinPath(uri, '..');
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '*'));
    const onChange = (changed: vscode.Uri) => {
      if (!isSameFile(changed, uri)) {
        return;
      }
      clearTimeout(this.changeTimer);
      this.changeTimer = setTimeout(() => void this.reopen(), 300);
    };
    this.watcher.onDidChange(onChange);
    this.watcher.onDidCreate(onChange);
  }

  open(): Promise<void> {
    this.opening ??= this.doOpen();
    return this.opening;
  }

  private async doOpen(): Promise<void> {
    if (this.uri.scheme === 'file' && this.openLocal) {
      this.file = await this.openLocal(this.uri);
      this.size = this.file.size;
    } else {
      this.bytes = await vscode.workspace.fs.readFile(this.uri);
      this.size = this.bytes.byteLength;
    }
  }

  private async reopen(): Promise<void> {
    await this.close();
    try {
      await this.open();
    } catch {
      // The file may be mid-write or deleted; the viewer shows the error on its next read.
    }
    this.onDidChangeEmitter.fire();
  }

  async read(range: ByteRange): Promise<Uint8Array> {
    await this.open();
    if (range.length > MAX_READ_BYTES) {
      // Cutting the read short would show wrong pixels without a word.
      throw new Error(`Cannot read ${Math.round(range.length / 2 ** 20)} MB at once (the limit is ${MAX_READ_BYTES / 2 ** 20} MB).`);
    }
    const start = Math.max(0, Math.min(range.offset, this.size));
    const length = Math.max(0, Math.min(range.length, this.size - start));
    if (this.bytes) {
      return this.bytes.slice(start, start + length);
    }
    const out = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const bytesRead = await this.file!.read(out, done, length - done, start + done);
      if (bytesRead === 0) {
        break;
      }
      done += bytesRead;
    }
    return done === length ? out : out.subarray(0, done);
  }

  private async close(): Promise<void> {
    const file = this.file;
    this.file = undefined;
    this.bytes = undefined;
    this.opening = undefined;
    await file?.close().catch(() => undefined);
  }

  dispose(): void {
    clearTimeout(this.changeTimer);
    this.watcher.dispose();
    this.onDidChangeEmitter.dispose();
    void this.close();
  }
}

/** The extension's commands, run by the viewer they are invoked on. */
const COMMANDS: Record<string, ViewerCommand> = {
  'tiffBigtiff.copyPixelValue': 'copyValue',
  'tiffBigtiff.copyPixelPosition': 'copyPosition',
  'tiffBigtiff.copyMapCoordinates': 'copyMapCoordinates',
  'tiffBigtiff.copyLatLon': 'copyLatLon',
  'tiffBigtiff.exportView': 'exportView',
  'tiffBigtiff.openMetadata': 'openMetadata',
};

function readSettings(): ViewerSettings {
  const config = vscode.workspace.getConfiguration('tiffBigtiff');
  const contrast = config.get<string>('defaultContrast');
  const colormap = config.get<string>('defaultColormap');
  return {
    defaultContrast: contrast === 'percentile' || contrast === 'full' ? contrast : 'minmax',
    defaultColormap: isColormap(colormap) ? colormap : 'grey',
    parallelDecoding: config.get<boolean>('parallelDecoding') !== false,
  };
}

interface OpenPanel {
  panel: vscode.WebviewPanel;
  post: (message: HostToWebview) => Thenable<boolean>;
}

export class TiffEditorProvider implements vscode.CustomReadonlyEditorProvider<TiffDocument> {
  static readonly viewType = 'tiffBigtiff.viewer';

  static register(context: vscode.ExtensionContext, openLocal?: OpenLocalFile): vscode.Disposable {
    const provider = new TiffEditorProvider(context.extensionUri, openLocal);
    return vscode.Disposable.from(
      vscode.window.registerCustomEditorProvider(TiffEditorProvider.viewType, provider, {
        supportsMultipleEditorsPerDocument: true,
        // Decoding large images is expensive; keep the result when the tab is hidden.
        webviewOptions: { retainContextWhenHidden: true },
      }),
      ...Object.entries(COMMANDS).map(([id, command]) =>
        // From the context menu, the argument is the viewer's data-vscode-context.
        vscode.commands.registerCommand(id, (context?: { tiffPanel?: unknown }) => provider.run(command, context?.tiffPanel)),
      ),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('tiffBigtiff')) {
          const settings = readSettings();
          for (const open of provider.panels.values()) void open.post({ type: 'settings', settings });
        }
      }),
    );
  }

  private readonly panels = new Map<string, OpenPanel>();
  private activePanel: string | undefined;
  private panelCounter = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly openLocal: OpenLocalFile | undefined,
  ) {}

  /** Runs a command on the viewer it was invoked on, or the active one. */
  private run(command: ViewerCommand, panelId: unknown): void {
    const open = (typeof panelId === 'string' && this.panels.get(panelId)) || (this.activePanel && this.panels.get(this.activePanel));
    if (!open) {
      void vscode.window.showInformationMessage('Open a TIFF file in the TIFF/BigTIFF viewer first.');
      return;
    }
    void open.post({ type: 'command', command });
  }

  async openCustomDocument(uri: vscode.Uri): Promise<TiffDocument> {
    const document = new TiffDocument(uri, this.openLocal);
    await document.open();
    return document;
  }

  async resolveCustomEditor(document: TiffDocument, panel: vscode.WebviewPanel): Promise<void> {
    const webview = panel.webview;
    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview'),
        vscode.Uri.joinPath(this.extensionUri, 'media'),
      ],
    };
    webview.html = this.getHtml(webview);

    const post = (message: HostToWebview) => webview.postMessage(message);
    const fileName = document.uri.path.slice(document.uri.path.lastIndexOf('/') + 1);
    const panelId = String(++this.panelCounter);
    this.panels.set(panelId, { panel, post });
    if (panel.active) {
      this.activePanel = panelId;
    }

    // The webview is kept when hidden (retainContextWhenHidden); it drops most of
    // its decoded data meanwhile, and does no work.
    let visible = panel.visible;
    const disposables: vscode.Disposable[] = [];
    disposables.push(
      panel.onDidChangeViewState(() => {
        if (panel.active) {
          this.activePanel = panelId;
        }
        if (panel.visible !== visible) {
          visible = panel.visible;
          void post({ type: 'visibility', visible });
        }
      }),
      webview.onDidReceiveMessage(async (message: WebviewToHost) => {
        switch (message.type) {
          case 'ready':
            await document.open().catch(() => undefined);
            void post({ type: 'init', fileName, fileSize: document.size, settings: readSettings(), panelId });
            if (!visible) {
              void post({ type: 'visibility', visible });
            }
            break;
          case 'read':
            try {
              const data = await Promise.all(message.ranges.map((range) => document.read(range)));
              void post({ type: 'readResult', id: message.id, data });
            } catch (error) {
              void post({ type: 'readError', id: message.id, message: String((error as Error)?.message ?? error) });
            }
            break;
          case 'copy':
            await vscode.env.clipboard.writeText(message.text);
            vscode.window.setStatusBarMessage(`Copied ${message.text.length > 60 ? `${message.text.slice(0, 60)}…` : message.text}`, 3000);
            break;
          case 'export':
            await exportImage(document.uri, message.data, message.name, message.worldFile);
            break;
          case 'notice':
            void vscode.window.showInformationMessage(message.message);
            break;
          case 'openText':
            await openText(message.items);
            break;
        }
      }),
      document.onDidChange(() => void post({ type: 'reload', fileSize: document.size })),
    );
    panel.onDidDispose(() => {
      this.panels.delete(panelId);
      if (this.activePanel === panelId) {
        this.activePanel = undefined;
      }
      disposables.forEach((d) => d.dispose());
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const asset = (...path: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, ...path));
    const nonce = createNonce();
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} blob: data:`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}' 'wasm-unsafe-eval'`,
      // The decoder worker is fetched from the extension and started from a blob: URL;
      // the ZSTD and LERC decoders load their WebAssembly from data: URLs.
      `connect-src ${webview.cspSource} data:`,
      `worker-src blob:`,
    ].join('; ');

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${asset('media', 'viewer.css')}">
  <title>TIFF Viewer</title>
</head>
<body>
  <div id="toolbar" role="toolbar">
    <label class="group" id="pageGroup" hidden>
      <span>Page</span>
      <select id="page" title="Page (PageUp / PageDown)"></select>
    </label>
    <label class="group" id="seriesGroup" hidden>
      <span>Series</span>
      <select id="series" title="Image of the file"></select>
    </label>
    <div class="group" id="zGroup" hidden title="Z section (PageUp / PageDown)">
      <label for="zSlider">Z</label>
      <input id="zSlider" class="plane" type="range" min="0" max="0" step="1" value="0">
      <span id="zLabel" class="plane-label"></span>
    </div>
    <div class="group" id="tGroup" hidden title="Time point (Shift+PageUp / Shift+PageDown)">
      <label for="tSlider">T</label>
      <input id="tSlider" class="plane" type="range" min="0" max="0" step="1" value="0">
      <span id="tLabel" class="plane-label"></span>
    </div>
    <div class="group">
      <button id="zoomOut" title="Zoom out (-)" aria-label="Zoom out">&minus;</button>
      <span id="zoomLabel" class="zoom-label">&ndash;</span>
      <button id="zoomIn" title="Zoom in (+)" aria-label="Zoom in">+</button>
      <button id="fit" title="Fit to window (0)">Fit</button>
      <button id="actual" title="Actual size (1)">1:1</button>
    </div>
    <div class="group" id="bandsGroup" hidden>
      <label for="bands">Bands</label>
      <select id="bands" title="Samples shown"></select>
      <select id="bandR" class="band" title="Band shown in red" aria-label="Red" hidden></select>
      <select id="bandG" class="band" title="Band shown in green" aria-label="Green" hidden></select>
      <select id="bandB" class="band" title="Band shown in blue" aria-label="Blue" hidden></select>
    </div>
    <label class="group" id="colormapGroup" hidden>
      <span>Colours</span>
      <select id="colormap" title="Colour map"></select>
    </label>
    <label class="group" id="toneGroup" hidden title="How sample values are mapped to screen brightness">
      <span>Contrast</span>
      <select id="tone">
        <option value="minmax">Min – max</option>
        <option value="percentile">2% – 98%</option>
        <option value="full">Full range</option>
        <option value="custom">Custom</option>
      </select>
    </label>
    <span class="spacer"></span>
    <button id="histToggle" title="Histogram and contrast range (H)" aria-pressed="false" hidden>Histogram</button>
    <button id="infoToggle" title="Image information (I)" aria-pressed="false">Info</button>
  </div>
  <div id="main">
    <div id="stage" tabindex="0" data-vscode-context='{"webviewSection":"image","preventDefaultContextMenuItems":true}'>
      <canvas id="canvas"></canvas>
      <div id="scaleBar" hidden><span id="scaleBarLabel"></span><div id="scaleBarLine"></div></div>
      <div id="progress" hidden><div id="progressBar"></div></div>
      <div id="message" hidden></div>
    </div>
    <aside id="adjust" class="panel" hidden>
      <div id="channelsSection" hidden>
        <h3>Channels</h3>
        <div id="channels" role="group" aria-label="Channels"></div>
      </div>
      <div id="histogramSection">
        <h3 id="histogramTitle">Histogram</h3>
        <canvas id="histogram" title="Drag to choose the values shown from black to white"></canvas>
        <canvas id="colorbar"></canvas>
        <div class="range">
          <label>Min <input id="rangeMin" type="text" inputmode="decimal" spellcheck="false" autocomplete="off"></label>
          <label>Max <input id="rangeMax" type="text" inputmode="decimal" spellcheck="false" autocomplete="off"></label>
          <button id="rangeAuto" title="Back to the automatic contrast">Auto</button>
        </div>
        <table id="statsList"></table>
        <p class="note" id="histogramNote"></p>
      </div>
    </aside>
    <aside id="info" class="panel" hidden></aside>
    <div id="colourPicker" popover>
      <div id="colourSwatches" role="group" aria-label="Colours"></div>
      <label>Colour <input id="colourHex" type="text" spellcheck="false" autocomplete="off" placeholder="#rrggbb" title="A colour as #rrggbb, or #rgb"></label>
    </div>
    <section id="metadata" role="dialog" aria-labelledby="metadataTitle" hidden>
      <header>
        <h2 id="metadataTitle"></h2>
        <span id="metadataKind"></span>
        <span class="spacer"></span>
        <input id="metadataSearch" type="search" placeholder="Find" aria-label="Find in the text" spellcheck="false" autocomplete="off">
        <span id="metadataMatches" aria-live="polite"></span>
        <button id="metadataOpen" title="Open the whole text in an editor">Open as Text</button>
        <button id="metadataCopy" title="Copy the whole text">Copy</button>
        <button id="metadataClose" title="Close (Escape)" aria-label="Close">&times;</button>
      </header>
      <div id="metadataBody" tabindex="0"></div>
    </section>
  </div>
  <div id="status">
    <span id="statusSize"></span>
    <span id="statusPos"></span>
    <span id="statusGeo"></span>
    <span id="statusValue"></span>
    <span class="spacer"></span>
    <span id="statusProgress"></span>
  </div>
  <script nonce="${nonce}">
    window.TIFF_WORKER_URL = ${JSON.stringify(asset('dist', 'webview', 'worker.js').toString())};
    window.TIFF_WASM_URLS = ${JSON.stringify({
      openjpeg: asset('dist', 'webview', 'openjpeg.wasm').toString(),
      libjxl: asset('dist', 'webview', 'libjxl.wasm').toString(),
    })};
  </script>
  <script nonce="${nonce}" src="${asset('dist', 'webview', 'main.js')}"></script>
</body>
</html>`;
  }
}

/** Opens a text of the file in a new editor: the only one, or the one the user picks. */
async function openText(items: TextToOpen[]): Promise<void> {
  let item: TextToOpen | undefined = items[0];
  if (items.length > 1) {
    const languages = { xml: 'XML', html: 'HTML', plaintext: 'Text' };
    const picked = await vscode.window.showQuickPick(
      items.map((it, index) => ({ label: it.label, description: languages[it.language], index })),
      { placeHolder: 'Text to open' },
    );
    item = picked && items[picked.index];
  }
  if (item) {
    const document = await vscode.workspace.openTextDocument({ content: item.text, language: item.language });
    await vscode.window.showTextDocument(document, { preview: false });
  }
}

/**
 * Whether two URIs name the same file. Paths are compared in one Unicode form
 * (macOS can report accented names decomposed), and case-insensitively on
 * macOS and Windows.
 */
function isSameFile(a: vscode.Uri, b: vscode.Uri): boolean {
  if (a.scheme !== b.scheme || a.authority !== b.authority) {
    return false;
  }
  const pa = a.path.normalize();
  const pb = b.path.normalize();
  // In VS Code for the Web there is no process: compare exactly.
  const platform = (globalThis as { process?: { platform?: string } }).process?.platform;
  return platform === 'darwin' || platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

/** Asks where to save an exported image, and saves it (with its world file, if any). */
async function exportImage(source: vscode.Uri, data: Uint8Array, name: string, worldFile: string | undefined): Promise<void> {
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.joinPath(source, '..', name),
    filters: { 'PNG image': ['png'] },
    title: 'Export View as PNG',
  });
  if (!target) {
    return;
  }
  try {
    await vscode.workspace.fs.writeFile(target, data);
    if (worldFile) {
      // "view.png" -> "view.pgw", as GIS software looks for it.
      const path = target.path.replace(/(\.[^./]*)?$/, '.pgw');
      await vscode.workspace.fs.writeFile(target.with({ path }), new TextEncoder().encode(`${worldFile}\n`));
    }
    const shown = target.path.slice(target.path.lastIndexOf('/') + 1);
    vscode.window.setStatusBarMessage(`Saved ${shown}${worldFile ? ' and its world file' : ''}`, 5000);
  } catch (error) {
    void vscode.window.showErrorMessage(`Could not save the image: ${(error as Error)?.message ?? error}`);
  }
}

function createNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < 32; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}
