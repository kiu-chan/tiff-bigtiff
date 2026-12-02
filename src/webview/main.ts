import { COLORMAP_LABELS, COLORMAPS, colormapLut, isColormap, type ColormapName } from '../shared/colormaps';
import {
  canShowChannels,
  channelRanges,
  colorSamples,
  defaultChannelColor,
  effectiveTone,
  fullRange,
  isAdjustable,
  isDataView,
  isScaled,
  measured,
  scalingOf,
  selectableBands,
  sharedScaling,
  validBands,
  viewModel,
  viewRanges,
  type Scaling,
} from '../shared/display';
import {
  describeLatLonDatum,
  describeLocation,
  describeProjection,
  formatLatLon,
  formatMap,
  latLonDatum,
  latLonIsMap,
  mapToLatLon,
  pixelToMap,
} from '../shared/geo';
import {
  AVERAGE_LIMIT,
  type ChannelSpec,
  type ChannelStats,
  type DisplaySpec,
  type FileInfo,
  type HostToWebview,
  type MainToWorker,
  type SeriesInfo,
  type PageInfo,
  type PixelWindow,
  type TextTagInfo,
  type TextToOpen,
  type TileSpec,
  type ToneMode,
  type ViewerCommand,
  type ViewerSettings,
  type ViewStats,
  WASM_FORMATS,
  type WasmName,
  type WebviewToHost,
  type WorkerToMain,
} from '../shared/protocol';
import { formatXml, isCompactXml, parseXml } from '../shared/xml';
import { closeMetadata, describeText, focusMetadataSearch, isMetadataOpen, showMetadata } from './metadata';

/** What is restored when VS Code recreates the webview (e.g. after a restart). */
interface SavedState {
  page: number;
  /** The user's choices; absent: the default for the page. */
  tone?: ToneMode;
  range?: [number, number] | null;
  colormap?: ColormapName;
  bands?: number[];
  /** Channels shown each in its colour, instead of `bands`; absent: as the page's metadata says. */
  channelMode?: boolean;
  /** The choices made for each channel, by sample. */
  channels?: (ChannelChoice | null)[];
  /** The channel whose histogram the panel shows. */
  channel?: number;
  info: boolean;
  histogram?: boolean;
  /** Fitted to the window, or zoomed with the stage centre on image pixel (cx, cy). */
  view: { fit: 'auto' | 'fit' } | { scale: number; cx: number; cy: number };
}

/** What the user chose for a channel: its colour, whether it is hidden, its own range. */
interface ChannelChoice {
  color?: [number, number, number];
  hidden?: boolean;
  range?: [number, number] | null;
}

/** A channel of a page as it is shown. */
interface Channel extends ChannelSpec {
  visible: boolean;
}

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToHost): void;
  getState(): SavedState | undefined;
  setState(state: SavedState): void;
};
declare global {
  interface Window {
    TIFF_WORKER_URL: string;
    /** Where each decoder's WebAssembly is. */
    TIFF_WASM_URLS: Record<WasmName, string>;
  }
}

/**
 * The image is shown as a pyramid of display tiles: at level z one tile pixel
 * spans 2^z image pixels, and a tile is TILE_SIZE pixels square. Only tiles in
 * view are rendered, at the level that matches the zoom; coarser tiles already
 * loaded fill in while finer ones arrive.
 */
const TILE_SIZE = 512;
/** The coarsest level shows the whole page at most this large. It is loaded first. */
const TOP_SIZE = 32;
/**
 * Coarser levels are loaded before the level the view needs only when they
 * need at most this fraction of its data, so that they add little work.
 */
const COARSE_LEVEL_SHARE = 1 / 8;
/** Rendered tiles kept, in pixels (4 bytes each). */
const TILE_CACHE_PIXELS = 64 * 1024 * 1024;
const MAX_ZOOM = 64;
const ZOOM_STEP = 1.25;
/** How long an export waits for the view to finish loading. */
const EXPORT_WAIT_MS = 60000;

const MODEL_NAMES: Record<PageInfo['colorModel'], string> = {
  gray: 'Grey',
  rgb: 'RGB',
  palette: 'Palette',
  cmyk: 'CMYK',
  ycbcr: 'YCbCr',
  lab: 'L*a*b*',
};

const vscode = acquireVsCodeApi();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const stage = $<HTMLDivElement>('stage');
const canvas = $<HTMLCanvasElement>('canvas');
const ctx = canvas.getContext('2d')!;
const pageGroup = $<HTMLLabelElement>('pageGroup');
const pageSelect = $<HTMLSelectElement>('page');
const seriesGroup = $<HTMLLabelElement>('seriesGroup');
const seriesSelect = $<HTMLSelectElement>('series');
const zGroup = $<HTMLDivElement>('zGroup');
const zSlider = $<HTMLInputElement>('zSlider');
const zLabel = $<HTMLSpanElement>('zLabel');
const tGroup = $<HTMLDivElement>('tGroup');
const tSlider = $<HTMLInputElement>('tSlider');
const tLabel = $<HTMLSpanElement>('tLabel');
const scaleBar = $<HTMLDivElement>('scaleBar');
const scaleBarLine = $<HTMLDivElement>('scaleBarLine');
const scaleBarLabel = $<HTMLSpanElement>('scaleBarLabel');
const bandsGroup = $<HTMLDivElement>('bandsGroup');
const bandsSelect = $<HTMLSelectElement>('bands');
const bandSelects = ['bandR', 'bandG', 'bandB'].map((id) => $<HTMLSelectElement>(id));
const colormapGroup = $<HTMLLabelElement>('colormapGroup');
const colormapSelect = $<HTMLSelectElement>('colormap');
const toneGroup = $<HTMLLabelElement>('toneGroup');
const toneSelect = $<HTMLSelectElement>('tone');
const zoomLabel = $<HTMLSpanElement>('zoomLabel');
const histToggle = $<HTMLButtonElement>('histToggle');
const infoToggle = $<HTMLButtonElement>('infoToggle');
const adjustPanel = $<HTMLElement>('adjust');
const channelsSection = $<HTMLDivElement>('channelsSection');
const channelList = $<HTMLDivElement>('channels');
const histogramSection = $<HTMLDivElement>('histogramSection');
const histogramTitle = $<HTMLHeadingElement>('histogramTitle');
const histogramNote = $<HTMLParagraphElement>('histogramNote');
const colourPicker = $<HTMLDivElement>('colourPicker');
const colourSwatches = $<HTMLDivElement>('colourSwatches');
const colourHex = $<HTMLInputElement>('colourHex');
const histCanvas = $<HTMLCanvasElement>('histogram');
const colorbarCanvas = $<HTMLCanvasElement>('colorbar');
const rangeMin = $<HTMLInputElement>('rangeMin');
const rangeMax = $<HTMLInputElement>('rangeMax');
const rangeAuto = $<HTMLButtonElement>('rangeAuto');
const statsList = $<HTMLElement>('statsList');
const infoPanel = $<HTMLElement>('info');
const progress = $<HTMLDivElement>('progress');
const progressBar = $<HTMLDivElement>('progressBar');
const messageBox = $<HTMLDivElement>('message');
const statusSize = $<HTMLSpanElement>('statusSize');
const statusProgress = $<HTMLSpanElement>('statusProgress');
const statusPos = $<HTMLSpanElement>('statusPos');
const statusGeo = $<HTMLSpanElement>('statusGeo');
const statusValue = $<HTMLSpanElement>('statusValue');

colormapSelect.replaceChildren(
  ...COLORMAPS.map((name) => {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = COLORMAP_LABELS[name];
    return option;
  }),
);

interface DisplayTile {
  z: number;
  window: PixelWindow;
  bitmap: ImageBitmap;
  final: boolean;
  /** Tiles of an older generation (before a display change) are shown until replaced. */
  generation: number;
  used: number;
}

let worker: Worker | undefined;
let fileName = '';
let info: FileInfo | undefined;
/** Rough compressed size of one pixel, to estimate how much a view needs to read. */
let bytesPerPixel = 1;
let pageIndex = 0;
let settings: ViewerSettings = { defaultContrast: 'minmax', defaultColormap: 'grey', parallelDecoding: true };
/** Identifies this editor to the extension's commands (see data-vscode-context). */
let panelId = '';

// The user's choices of display, kept across pages; undefined: the page's default.
/** [] for the page's own colours, [band], or [red, green, blue]. */
let bands: number[] = [];
/**
 * Whether channels are shown, each in its colour and added together (as
 * fluorescence images are), instead of `bands`; undefined: if the page's metadata says they are channels.
 */
let channelMode: boolean | undefined;
/** The user's choices for each channel, by sample. */
let channelChoices: (ChannelChoice | undefined)[] = [];
/** The channel whose histogram and range the panel shows, by sample. */
let selectedChannel = 0;
/** The channel whose colour the colour picker chooses, by sample. */
let pickerChannel: number | undefined;
let toneChoice: ToneMode | undefined;
let colormapChoice: ColormapName | undefined;
let customRange: [number, number] | null = null;
/** Min and max as typed, while they do not make a range yet (e.g. a new min above the old max). */
let rangeDraft = false;
let histogramOpen = false;

/** Statistics of the samples shown, from the worker, keyed by page and bands. */
let stats: { key: string; data: ViewStats | null } | undefined;
let statsRequest = 0;

/** Screen (CSS) pixels per image pixel, and the screen position of the image origin. */
const view = { scale: 1, tx: 0, ty: 0 };
/** 'auto': fit but never enlarge; 'fit': fit to window; undefined: user zoom. */
let fitMode: 'auto' | 'fit' | undefined = 'auto';

/** Changes with the page or the display; rendering results of other generations are stale. */
let generation = 0;
const tiles = new Map<string, DisplayTile>();
let tilePixels = 0;
let drawCounter = 0;
/** Tiles asked from the worker for the current view, with their progress in source tiles. */
let requested = new Map<string, { done: number; total: number }>();
let lastRequest = '';
const failed = new Set<string>();
/** Level the current view is rendered at. */
let viewLevel = 0;
let tilesTimer: ReturnType<typeof setTimeout> | undefined;
let requestCounter = 0;
let pixelReq = 0;
/** Pixel readouts awaited by commands, by request id. */
const pixelWaiters = new Map<number, (values: number[] | null) => void>();
/** Whole texts of text tags awaited, by request id. */
const textWaiters = new Map<number, (text: string | null) => void>();
/** The pixel under the pointer, and its values once read. */
let pointed: { x: number; y: number; values: number[] | null } | undefined;
/** The pixel under the pointer when the context menu opened, for its commands. */
let contextPixel: { x: number; y: number } | undefined;
/** Called when the view has nothing left to load. */
const loadWaiters: (() => void)[] = [];
/**
 * Reads relayed to the extension host, by an id unique for the life of the page,
 * mapped to the worker's own request id. A new worker (after a reload) numbers
 * its requests from 1 again, so the worker's ids cannot be sent as they are: a
 * late answer for the previous worker would be taken as an answer for the new one.
 */
const hostReads = new Map<number, number>();
let hostReadCounter = 0;
/** The editor is hidden behind another tab: nothing is rendered meanwhile. */
let hidden = false;
/** View state from before the webview was recreated, applied when the file has opened. */
let restore = vscode.getState();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
/** Dimensions of the page last shown, to keep the view across file reloads. */
let shownSize = '';

function currentPage(): PageInfo | undefined {
  return info?.pages[pageIndex];
}

function postToWorker(message: MainToWorker, transfer: Transferable[] = []): void {
  worker?.postMessage(message, transfer);
}

function notify(message: string): void {
  vscode.postMessage({ type: 'notice', message });
}

// ---------------------------------------------------------------------------
// Worker lifecycle
// ---------------------------------------------------------------------------

/** Most decoder threads a viewer uses: more add little, as reading the file and resampling take their time too. */
const MAX_DECODER_THREADS = 4;

/** Decoder threads for the worker, if the settings allow: one per core but the worker's own, up to MAX_DECODER_THREADS. */
function decoderThreads(): number {
  return settings.parallelDecoding ? Math.max(0, Math.min(MAX_DECODER_THREADS, (navigator.hardwareConcurrency || 1) - 1)) : 0;
}

/** The worker's script, fetched once: the worker and its decoder threads run it. */
let workerScript: Promise<Blob> | undefined;

function loadWorkerScript(): Promise<Blob> {
  if (!workerScript) {
    const pending = (async () => {
      const response = await fetch(window.TIFF_WORKER_URL);
      return new Blob([await response.text()], { type: 'text/javascript' });
    })();
    pending.catch(() => {
      if (workerScript === pending) workerScript = undefined;
    });
    workerScript = pending;
  }
  return workerScript;
}

function createWorker(script: Blob): Worker {
  // Webview resources are cross-origin for Worker(), so start it from a blob URL.
  const url = URL.createObjectURL(script);
  const w = new Worker(url);
  URL.revokeObjectURL(url);
  w.onmessage = (event: MessageEvent<WorkerToMain>) => {
    if (w === worker) void onWorkerMessage(event.data);
  };
  w.onerror = (event) => {
    if (w === worker) showMessage(`Decoder error: ${event.message}`);
  };
  return w;
}

/** Counts starts: one that a newer start overtook while fetching the worker gives up. */
let starts = 0;

async function start(fileSize: number): Promise<void> {
  const started = ++starts;
  worker?.terminate();
  worker = undefined;
  hostReads.clear();
  info = undefined;
  stats = undefined;
  pointed = undefined;
  contextPixel = undefined;
  for (const resolve of pixelWaiters.values()) resolve(null);
  pixelWaiters.clear();
  for (const resolve of textWaiters.values()) resolve(null);
  textWaiters.clear();
  closeMetadata();
  clearTiles();
  drawHistogram();
  showMessage(undefined);
  showProgress(undefined);
  if (fileSize === 0) {
    showMessage('The file is empty.');
    return;
  }
  let created: Worker;
  let script: Blob;
  try {
    script = await loadWorkerScript();
    created = createWorker(script);
  } catch (error) {
    if (started === starts) showMessage(`Could not start the decoder: ${String(error)}`);
    return;
  }
  if (started !== starts) {
    // The file changed again meanwhile: the newer start opens it.
    created.terminate();
    return;
  }
  worker = created;
  postToWorker({ type: 'open', fileSize, script, threads: decoderThreads(), fileName });
}

function clearTiles(): void {
  for (const tile of tiles.values()) {
    tile.bitmap.close();
  }
  tiles.clear();
  tilePixels = 0;
  generation++;
  requested = new Map();
  lastRequest = '';
  failed.clear();
  draw();
}

async function onWorkerMessage(message: WorkerToMain): Promise<void> {
  switch (message.type) {
    case 'read': {
      const id = ++hostReadCounter;
      hostReads.set(id, message.id);
      vscode.postMessage({ type: 'read', id, ranges: message.ranges });
      break;
    }
    case 'wasm': {
      const { name } = message;
      try {
        const response = await fetch(window.TIFF_WASM_URLS[name]);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const data = await response.arrayBuffer();
        postToWorker({ type: 'wasm', name, data }, [data]);
      } catch (error) {
        postToWorker({ type: 'wasm', name, data: null, message: `The ${WASM_FORMATS[name]} decoder could not be loaded (${String(error)}).` });
      }
      break;
    }
    case 'opened': {
      info = message.info;
      const pixels = info.pages.reduce((sum, p) => sum + p.levels.reduce((s, l) => s + l.width * l.height, 0), 0);
      bytesPerPixel = pixels ? info.fileSize / pixels : 1;
      setupPages();
      const saved = restore;
      restore = undefined;
      if (saved) {
        applySavedDisplay(saved);
      }
      selectPage(Math.max(0, Math.min(pageIndex, info.pages.length - 1)), true);
      if (saved && currentPage()) {
        applySavedView(saved.view);
      }
      break;
    }
    case 'openError':
      showProgress(undefined);
      showMessage(`Cannot open ${fileName}: ${message.message}`);
      break;
    case 'progress': {
      const entry = message.generation === generation ? requested.get(message.id) : undefined;
      if (entry) {
        entry.done = message.done;
        entry.total = message.total;
        updateProgress();
      }
      break;
    }
    case 'tile':
      await onTile(message);
      break;
    case 'tileError':
      if (message.generation === generation) {
        failed.add(message.id);
        requested.delete(message.id);
        updateProgress();
        if (![...tiles.values()].some((t) => t.generation === generation)) {
          showMessage(message.message);
        }
      }
      break;
    case 'pixel': {
      if (message.reqId === pixelReq) {
        statusValue.textContent = formatValues(message.values) + (message.masked ? '  (masked)' : '');
        if (pointed && pointed.x === message.x && pointed.y === message.y) {
          pointed.values = message.values;
        }
      }
      const waiter = pixelWaiters.get(message.reqId);
      pixelWaiters.delete(message.reqId);
      waiter?.(message.values);
      break;
    }
    case 'stats':
      if (message.reqId === statsRequest) {
        stats = { key: `${message.page}|${message.bands.join(',')}`, data: message.stats };
        const page = currentPage();
        const known = page && shownStats(page);
        if (toneChoice === 'custom' && !customRange && page && known) {
          // "Custom" was chosen before the range shown was known: start from it.
          customRange = union(viewRanges(page, validBands(page, bands), 'minmax', null, known.stretch));
          displayChanged();
        } else {
          updateRangeInputs();
          drawHistogram();
        }
      }
      break;
    case 'text': {
      const waiter = textWaiters.get(message.reqId);
      textWaiters.delete(message.reqId);
      waiter?.(message.text);
      break;
    }
  }
}

async function onTile(message: Extract<WorkerToMain, { type: 'tile' }>): Promise<void> {
  if (message.generation !== generation) {
    return;
  }
  const image = new ImageData(new Uint8ClampedArray(message.rgba), message.width, message.height);
  const bitmap = await createImageBitmap(image);
  const page = currentPage();
  if (message.generation !== generation || !page) {
    bitmap.close();
    return;
  }
  const [z, i, j] = message.id.split('/').map(Number);
  const old = tiles.get(message.id);
  if (old) {
    old.bitmap.close();
    tilePixels -= old.bitmap.width * old.bitmap.height;
  }
  tiles.set(message.id, {
    z,
    window: tileWindow(page, z, i, j),
    bitmap,
    final: message.final,
    generation,
    used: ++drawCounter,
  });
  tilePixels += bitmap.width * bitmap.height;
  if (message.final) {
    const entry = requested.get(message.id);
    if (entry) entry.done = entry.total;
    updateProgress();
    showMessage(undefined);
  }
  evictTiles();
  draw();
}

/** Drops the least recently drawn tiles beyond the cache size (never the overview). */
function evictTiles(): void {
  if (tilePixels <= TILE_CACHE_PIXELS) {
    return;
  }
  const page = currentPage();
  const top = page ? topLevel(page) : Infinity;
  const byAge = [...tiles.entries()].filter(([, t]) => t.z !== top).sort((a, b) => a[1].used - b[1].used);
  for (const [id, tile] of byAge) {
    if (tilePixels <= TILE_CACHE_PIXELS) break;
    tile.bitmap.close();
    tilePixels -= tile.bitmap.width * tile.bitmap.height;
    tiles.delete(id);
  }
}

// ---------------------------------------------------------------------------
// Pages and tiles
// ---------------------------------------------------------------------------

function setupPages(): void {
  const pages = info!.pages;
  pageSelect.replaceChildren(
    ...pages.map((page, i) => {
      const option = document.createElement('option');
      option.value = String(i);
      option.textContent = `${i + 1} / ${pages.length}${page.name ? ` ${page.name}` : ''}  (${page.width} × ${page.height})`;
      return option;
    }),
  );
  // Hyperstacks (OME-TIFF images, ImageJ's): each series, with its Z sections and time points, then the pages no series holds.
  const series = info!.stack?.series ?? [];
  const others = pages.flatMap((page, i) => (page.plane ? [] : [i]));
  pageGroup.hidden = pages.length < 2 || series.length > 0;
  setOptions(seriesSelect, [
    ...series.map((s, i): [string, string] => [`s${i}`, `${s.name || `Series ${i + 1}`} (${seriesSize(s)})`]),
    ...others.map((i): [string, string] => [`p${i}`, `${pages[i].name ?? `Page ${i + 1}`} (${pages[i].width} × ${pages[i].height})`]),
  ]);
  seriesGroup.hidden = series.length === 0 || series.length + others.length < 2;
}

function seriesSize(series: SeriesInfo): string {
  const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
  return [
    `${series.sizeX} × ${series.sizeY}`,
    ...(series.sizeC > 1 ? [plural(series.sizeC, 'channel')] : []),
    ...(series.sizeZ > 1 ? [`${series.sizeZ} Z`] : []),
    ...(series.sizeT > 1 ? [`${series.sizeT} T`] : []),
  ].join(', ');
}

/** The series of a page, if it is a plane of a hyperstack. */
function seriesOf(page: PageInfo): SeriesInfo | undefined {
  return page.plane && info?.stack?.series[page.plane.series];
}

/** Shows the series of the page, and where it is in Z and T. */
function updatePlaneControls(page: PageInfo): void {
  const series = seriesOf(page);
  if (!seriesGroup.hidden) {
    seriesSelect.value = page.plane ? `s${page.plane.series}` : `p${pageIndex}`;
  }
  const controls = [
    [zGroup, zSlider, zLabel, page.plane?.z ?? 0, series?.sizeZ ?? 1],
    [tGroup, tSlider, tLabel, page.plane?.t ?? 0, series?.sizeT ?? 1],
  ] as const;
  for (const [group, slider, label, at, size] of controls) {
    group.hidden = size < 2;
    slider.max = String(size - 1);
    slider.value = String(at);
    label.textContent = `${at + 1} / ${size}`;
  }
  if (series?.zStep && page.plane) {
    zLabel.textContent += `, ${formatLength(page.plane.z * series.zStep, series.zStep * 10)}`;
  }
  if (series?.timeStep && page.plane) {
    tLabel.textContent += `, ${formatDuration(page.plane.t * series.timeStep, series.timeStep * 10)}`;
  }
}

/**
 * Shows another Z section or time point of the series shown. The view stays, and
 * the tiles on screen until the new ones replace them.
 */
function goToPlane(z: number, t: number): void {
  const page = currentPage();
  const series = page && seriesOf(page);
  if (!page?.plane || !series) return;
  const zz = Math.max(0, Math.min(series.sizeZ - 1, z));
  const tt = Math.max(0, Math.min(series.sizeT - 1, t));
  if (zz !== page.plane.z || tt !== page.plane.t) {
    selectPage(series.firstPage + tt * series.sizeZ + zz, true, true);
  }
}

/** The next or previous Z section (or time point, with `time` or if there is one only), else page. */
function stepPlane(delta: number, time: boolean): void {
  const page = currentPage();
  const series = page && seriesOf(page);
  if (page?.plane && series && (series.sizeZ > 1 || series.sizeT > 1)) {
    if (time || series.sizeZ === 1) goToPlane(page.plane.z, page.plane.t + delta);
    else goToPlane(page.plane.z + delta, page.plane.t);
  } else {
    changePage(delta);
  }
}

/**
 * Shows a page. `keepView`: at the same zoom and position, if it is of the same
 * size; `keepTiles`: and the tiles on screen until the new ones replace them (another plane of a series).
 */
function selectPage(index: number, keepView = false, keepTiles = false): void {
  const page = info?.pages[index];
  if (!page) {
    showMessage('This file contains no images.');
    return;
  }
  closeMetadata();
  const size = `${page.width}x${page.height}`;
  const sameSize = keepView && size === shownSize;
  shownSize = size;
  pageIndex = index;
  pageSelect.value = String(index);
  if (sameSize && keepTiles) {
    generation++;
    requested = new Map();
    lastRequest = '';
    failed.clear();
  } else {
    clearTiles();
  }
  showMessage(undefined);

  stage.dataset.vscodeContext = JSON.stringify({
    webviewSection: 'image',
    preventDefaultContextMenuItems: true,
    tiffPanel: panelId,
    tiffGeo: page.geo !== null,
    tiffLatLon: page.geo?.latLon != null,
  });
  statusSize.textContent = `${page.width} × ${page.height}`;
  updatePlaneControls(page);
  refreshReadout(page);
  updateDisplayControls();
  requestStats();
  drawHistogram();
  renderInfo();

  if (!sameSize) {
    fitMode = 'auto';
  }
  if (page.unsupported) {
    showProgress(undefined);
    showMessage(page.unsupported);
  } else {
    showProgress(0, 'Loading');
  }
  layout(0);
}

function topLevel(page: PageInfo): number {
  return Math.max(0, Math.ceil(Math.log2(Math.max(page.width, page.height) / TOP_SIZE)));
}

function tileWindow(page: PageInfo, z: number, i: number, j: number): PixelWindow {
  const span = TILE_SIZE * 2 ** z;
  return [i * span, j * span, Math.min(page.width, (i + 1) * span), Math.min(page.height, (j + 1) * span)];
}

function tileSpec(page: PageInfo, z: number, i: number, j: number): TileSpec {
  const window = tileWindow(page, z, i, j);
  const f = 2 ** z;
  return {
    id: `${z}/${i}/${j}`,
    window,
    outWidth: Math.max(1, Math.ceil((window[2] - window[0]) / f)),
    outHeight: Math.max(1, Math.ceil((window[3] - window[1]) / f)),
  };
}

/** Image area in view, in full-resolution pixels. */
function visibleWindow(page: PageInfo): PixelWindow | undefined {
  const s = view.scale;
  const [ox, oy] = origin();
  const visible: PixelWindow = [
    Math.max(0, Math.floor(-ox / s)),
    Math.max(0, Math.floor(-oy / s)),
    Math.min(page.width, Math.ceil((stage.clientWidth - ox) / s)),
    Math.min(page.height, Math.ceil((stage.clientHeight - oy) / s)),
  ];
  return visible[2] > visible[0] && visible[3] > visible[1] ? visible : undefined;
}

/** Tiles of level z overlapping `visible`, nearest to its centre first. */
function tilesInView(page: PageInfo, z: number, visible: PixelWindow): TileSpec[] {
  const span = TILE_SIZE * 2 ** z;
  const cx = (visible[0] + visible[2]) / 2;
  const cy = (visible[1] + visible[3]) / 2;
  const specs: { spec: TileSpec; d: number }[] = [];
  for (let j = Math.floor(visible[1] / span); j < Math.ceil(visible[3] / span); j++) {
    for (let i = Math.floor(visible[0] / span); i < Math.ceil(visible[2] / span); i++) {
      const d = Math.hypot((i + 0.5) * span - cx, (j + 0.5) * span - cy);
      specs.push({ spec: tileSpec(page, z, i, j), d });
    }
  }
  return specs.sort((a, b) => a.d - b.d).map((s) => s.spec);
}

/**
 * Estimated file tiles (or strips) a display tile needs, and their bytes. It
 * mirrors the worker (readRegion): the smallest pyramid level with enough
 * resolution; every tile in the window when averaging, and at most one file
 * tile per output pixel when sampling sparsely.
 */
function estimate(page: PageInfo, spec: TileSpec): { tiles: number; bytes: number } {
  const [x0, y0, x1, y1] = spec.window;
  const scale = spec.outWidth / (x1 - x0);
  // How a level scales full-resolution pixels: by its downsample where its size does not say.
  const factors = (l: PageInfo['levels'][number]) => (l.downsample ? [1 / l.downsample, 1 / l.downsample] : [l.width / page.width, l.height / page.height]);
  let level = page.levels[0];
  for (const candidate of page.levels) {
    if (factors(candidate)[0] >= scale * 0.98) level = candidate;
  }
  const [fx, fy] = level === page.levels[0] ? [1, 1] : factors(level);
  const across = Math.ceil((x1 * fx) / level.tileWidth) - Math.floor((x0 * fx) / level.tileWidth);
  const down = Math.ceil((y1 * fy) / level.tileHeight) - Math.floor((y0 * fy) / level.tileHeight);
  const sparse = !page.averaged || (x1 - x0) * fx * (y1 - y0) * fy > AVERAGE_LIMIT;
  const count = sparse ? Math.min(across, spec.outWidth) * Math.min(down, spec.outHeight) : across * down;
  return { tiles: count, bytes: count * level.tileWidth * level.tileHeight * bytesPerPixel };
}

function scheduleTiles(delay = 120): void {
  clearTimeout(tilesTimer);
  tilesTimer = setTimeout(updateTiles, delay);
  scheduleSave();
}

/** Asks the worker for the tiles the current view needs, coarse levels first. */
function updateTiles(): void {
  const page = currentPage();
  if (!page || page.unsupported || !worker || hidden) {
    return;
  }
  const visible = visibleWindow(page);
  if (!visible) {
    return;
  }
  const top = topLevel(page);
  const levelCost = new Map<number, number>();
  const cost = (z: number) => {
    let bytes = levelCost.get(z);
    if (bytes === undefined) {
      bytes = tilesInView(page, z, visible).reduce((sum, spec) => sum + estimate(page, spec).bytes, 0);
      levelCost.set(z, bytes);
    }
    return bytes;
  };
  // Always the full sharpness the zoom needs, however much data that is.
  const z = Math.min(top, Math.max(0, Math.floor(Math.log2(1 / (view.scale * devicePixelRatio)))));
  if (z !== viewLevel) {
    viewLevel = z;
    draw();
  }

  // The overview first, then coarser levels that cost much less than the
  // target level (they show something quickly), then the target level.
  // A huge image without overviews needs every file tile when zoomed out;
  // the coarse levels only sample some of them.
  const levels = [top];
  for (let l = top - 1; l > z; l--) {
    if (cost(l) <= cost(z) * COARSE_LEVEL_SHARE) levels.push(l);
  }
  if (z < top) levels.push(z);

  const list: TileSpec[] = [];
  for (const l of levels) {
    for (const spec of tilesInView(page, l, l === top ? [0, 0, page.width, page.height] : visible)) {
      const tile = tiles.get(spec.id);
      if ((tile?.final && tile.generation === generation) || failed.has(spec.id)) continue;
      list.push(spec);
    }
  }
  const key = `${generation}|${list.map((s) => s.id).join(',')}`;
  if (key === lastRequest) {
    return;
  }
  lastRequest = key;
  const previous = requested;
  requested = new Map(
    list.map((spec) => [spec.id, previous.get(spec.id) ?? { done: 0, total: Math.max(1, estimate(page, spec).tiles) }]),
  );
  updateProgress();
  postToWorker({ type: 'tiles', generation, page: pageIndex, display: displayFor(page), tiles: list });
}

/**
 * The editor was hidden: keep the tiles that draw the current view (and the
 * overview), drop the rest, and have the worker stop and drop its data.
 */
function trimForHidden(): void {
  clearTimeout(tilesTimer);
  const page = currentPage();
  const visible = page && visibleWindow(page);
  const top = page ? topLevel(page) : -1;
  for (const [id, tile] of tiles) {
    const shown =
      visible &&
      tile.z >= viewLevel - 2 &&
      tile.window[0] < visible[2] &&
      tile.window[2] > visible[0] &&
      tile.window[1] < visible[3] &&
      tile.window[3] > visible[1];
    if (tile.z !== top && !shown) {
      tile.bitmap.close();
      tilePixels -= tile.bitmap.width * tile.bitmap.height;
      tiles.delete(id);
    }
  }
  requested = new Map();
  lastRequest = '';
  updateProgress();
  postToWorker({ type: 'trim' });
}

function setVisible(visible: boolean): void {
  hidden = !visible;
  if (hidden) {
    trimForHidden();
  } else {
    lastRequest = '';
    scheduleTiles(0);
  }
}

function loading(): boolean {
  for (const entry of requested.values()) {
    if (entry.done < entry.total) return true;
  }
  return false;
}

function updateProgress(): void {
  let done = 0;
  let total = 0;
  for (const entry of requested.values()) {
    done += entry.done;
    total += entry.total;
  }
  showProgress(total && done < total ? done / total : undefined, 'Loading');
  if (!loading()) {
    for (const resolve of loadWaiters.splice(0)) resolve();
  }
}

/** Resolves when the view has nothing left to load, or after `timeout` ms. */
function whenLoaded(timeout: number): Promise<void> {
  clearTimeout(tilesTimer);
  updateTiles();
  if (!loading()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      const i = loadWaiters.indexOf(done);
      if (i >= 0) loadWaiters.splice(i, 1);
      resolve();
    };
    const timer = setTimeout(done, timeout);
    loadWaiters.push(done);
  });
}

// ---------------------------------------------------------------------------
// Display: bands, colour map, contrast
// ---------------------------------------------------------------------------

/** Whether the page is shown as channels, each in its colour. */
function showsChannels(page: PageInfo): boolean {
  return (channelMode ?? page.preferChannels === true) && canShowChannels(page);
}

/** Every channel of the page, with the user's choices or the defaults. */
function pageChannels(page: PageInfo): Channel[] {
  return selectableBands(page).map((sample, i) => {
    const choice = channelChoices[sample];
    const color = choice?.color ?? page.bands[sample]?.color ?? defaultChannelColor(i, page);
    // The file's display range, until one is chosen, or dropped (Auto).
    const range = choice && 'range' in choice ? (choice.range ?? null) : (page.bands[sample]?.range ?? null);
    return { sample, color, range, visible: !choice?.hidden };
  });
}

/** The channel the panel shows: the one chosen, if the page has it, otherwise the first. */
function panelChannel(page: PageInfo): Channel {
  const channels = pageChannels(page);
  return channels.find((c) => c.sample === selectedChannel) ?? channels[0];
}

function chooseChannel(sample: number, choice: ChannelChoice): void {
  channelChoices[sample] = { ...channelChoices[sample], ...choice };
}

function channelLabel(page: PageInfo, band: number): string {
  const label = page.sampleLabels[band];
  return label && label !== `S${band}` && label !== 'Value' ? label : `Channel ${band + 1}`;
}

/** The bands whose histogram and range the panel shows: those shown, or the channel chosen. */
function histogramBands(page: PageInfo): number[] {
  return showsChannels(page) ? [panelChannel(page).sample] : validBands(page, bands);
}

/** How the page is shown: the user's choices where the page allows them, its defaults otherwise. */
function displayFor(page: PageInfo): DisplaySpec {
  if (showsChannels(page)) {
    // Each channel stretches as it would alone; a custom range is a channel's own.
    const channels = pageChannels(page);
    const first = [channels[0].sample];
    const tone = toneChoice === 'custom' ? undefined : toneChoice;
    // Channels the file says are channels (fluorescence) are stretched as data are, 8-bit ones too.
    const data = isDataView(page, first) || page.preferChannels === true;
    return {
      bands: [],
      channels: channels.filter((c) => c.visible).map(({ sample, color, range }) => ({ sample, color, range })),
      tone: effectiveTone(page, first, tone ?? (data ? settings.defaultContrast : 'full'), null),
      range: null,
      colormap: 'grey',
    };
  }
  const shown = validBands(page, bands);
  const data = isDataView(page, shown);
  return {
    bands: shown,
    tone: effectiveTone(page, shown, toneChoice ?? (data ? settings.defaultContrast : 'full'), customRange),
    range: customRange,
    colormap: colormapChoice ?? (data ? settings.defaultColormap : 'grey'),
  };
}

function statsKey(page: PageInfo, index = pageIndex): string {
  return `${index}|${histogramBands(page).join(',')}`;
}

/** Statistics of the current view, as the stretch uses them (pooled for an RGB picture). */
function shownStats(page: PageInfo): { data: ViewStats; stretch: ChannelStats[] } | undefined {
  const data = stats?.key === statsKey(page) ? stats.data : null;
  return data ? { data, stretch: data.joint ? [data.joint] : data.channels } : undefined;
}

/** The values shown as black and white, per colour channel (or of the channel the panel shows), once known. */
function currentRanges(page: PageInfo): [number, number][] | undefined {
  const display = displayFor(page);
  const known = shownStats(page);
  if (showsChannels(page)) {
    const channel = panelChannel(page);
    if (!channel.range && !known && (display.tone === 'minmax' || display.tone === 'percentile')) {
      return undefined;
    }
    return channelRanges(page, [channel], display.tone, [known?.stretch[0]]);
  }
  if (!known && (display.tone === 'minmax' || display.tone === 'percentile')) {
    return undefined;
  }
  return viewRanges(page, display.bands, display.tone, display.range, known?.stretch ?? []);
}

function union(ranges: [number, number][]): [number, number] {
  return [Math.min(...ranges.map((r) => r[0])), Math.max(...ranges.map((r) => r[1]))];
}

/** Asks for the statistics of the view, which the histogram shows (rendering computes its own). */
function requestStats(): void {
  const page = currentPage();
  if (!page || page.unsupported || !worker || !histogramOpen) {
    return;
  }
  const key = statsKey(page);
  if (stats?.key === key) {
    return;
  }
  const shown = histogramBands(page);
  if (!isAdjustable(page, shown)) {
    stats = { key, data: null };
    return;
  }
  postToWorker({ type: 'stats', reqId: ++statsRequest, page: pageIndex, bands: shown });
}

/** What the panel shows changed, not the image. */
function panelChanged(): void {
  updateDisplayControls();
  requestStats();
  drawHistogram();
  scheduleSave();
}

/** The display changed: render again. The tiles on screen stay until replaced. */
function displayChanged(delay = 0): void {
  rangeDraft = false;
  generation++;
  requested = new Map();
  lastRequest = '';
  failed.clear();
  updateDisplayControls();
  requestStats();
  drawHistogram();
  scheduleTiles(delay);
}

function bandLabel(page: PageInfo, band: number): string {
  const label = page.sampleLabels[band];
  return label && label !== `S${band}` && label !== 'Value' ? `Band ${band + 1} (${label})` : `Band ${band + 1}`;
}

/** Sets the options of a select, unless they are the same already (which keeps it open and focused). */
function setOptions(select: HTMLSelectElement, options: [string, string][]): void {
  const key = JSON.stringify(options);
  if (select.dataset.options === key) return;
  select.dataset.options = key;
  select.replaceChildren(
    ...options.map(([value, text]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      return option;
    }),
  );
}

function updateDisplayControls(): void {
  const page = currentPage();
  if (!page) {
    return;
  }
  const display = displayFor(page);
  const shown = display.bands;
  const channels = showsChannels(page);
  const choices = selectableBands(page);
  const natural = page.colorModel !== 'gray' && page.colorModel !== 'palette';
  bandsGroup.hidden = choices.length < 2;
  if (!bandsGroup.hidden) {
    setOptions(bandsSelect, [
      ...(natural ? [['natural', MODEL_NAMES[page.colorModel]] as [string, string]] : []),
      ...choices.map((b): [string, string] => [`b${b}`, bandLabel(page, b)]),
      ['composite', 'RGB composite'],
      ['channels', 'Channels'],
    ]);
    bandsSelect.value = channels
      ? 'channels'
      : shown.length === 3
        ? 'composite'
        : shown.length === 1
          ? `b${shown[0]}`
          : natural
            ? 'natural'
            : `b${choices[0]}`;
    bandSelects.forEach((select, c) => {
      select.hidden = shown.length !== 3;
      if (!select.hidden) {
        setOptions(select, choices.map((b): [string, string] => [String(b), bandLabel(page, b)]));
        select.value = String(shown[c]);
      }
    });
  }
  colormapGroup.hidden = channels || viewModel(page, shown) !== 'gray';
  colormapSelect.value = display.colormap;

  // The contrast of channels: of each as it would be alone, the custom range being each one's own.
  const histogram = histogramBands(page);
  const adjustable = isAdjustable(page, histogram);
  toneGroup.hidden = !adjustable;
  toneSelect.querySelector<HTMLOptionElement>('option[value="full"]')!.hidden = !fullRange(page, histogram);
  toneSelect.querySelector<HTMLOptionElement>('option[value="custom"]')!.hidden = channels;
  toneSelect.value = display.tone;
  // The panel lists the channels, besides the histogram.
  histToggle.hidden = !adjustable && !channels;
  histToggle.textContent = channels ? 'Channels' : 'Histogram';
  histToggle.title = channels ? 'Channels: which are shown, their colours and contrast (H)' : 'Histogram and contrast range (H)';
  histToggle.setAttribute('aria-pressed', String(histogramOpen));
  adjustPanel.hidden = histToggle.hidden || !histogramOpen;
  channelsSection.hidden = !channels;
  histogramSection.hidden = !adjustable;
  histogramTitle.textContent = channels ? `Histogram: ${channelLabel(page, histogram[0])}` : 'Histogram';
  histogramNote.textContent = channels
    ? 'Choose a channel to see its histogram. Drag across it, or its edges, to choose the values shown from black to the full colour of the channel. It counts the values of an overview of the page.'
    : 'Drag across the histogram, or its edges, to choose the values shown from black to white. It counts the values of an overview of the page.';
  updateChannelList(page);
  updateRangeInputs();
}

/** Lists the channels; the rows are made again only when the channels change, so that a colour being picked stays open. */
function updateChannelList(page: PageInfo): void {
  if (channelsSection.hidden) {
    return;
  }
  const channels = pageChannels(page);
  const key = JSON.stringify(channels.map((c) => [c.sample, channelLabel(page, c.sample)]));
  if (channelList.dataset.channels !== key) {
    channelList.dataset.channels = key;
    channelList.replaceChildren(...channels.map((c) => channelRow(page, c.sample)));
  }
  const chosen = panelChannel(page).sample;
  channels.forEach((channel, i) => {
    const row = channelList.children[i] as HTMLElement;
    const show = row.querySelector('input')!;
    const [swatch, name] = row.querySelectorAll('button');
    row.classList.toggle('selected', channel.sample === chosen);
    name.setAttribute('aria-pressed', String(channel.sample === chosen));
    show.checked = channel.visible;
    swatch.dataset.colour = hexColor(channel.color);
    swatch.style.backgroundColor = swatch.dataset.colour;
  });
}

function channelRow(page: PageInfo, sample: number): HTMLElement {
  const label = channelLabel(page, sample);
  const row = document.createElement('div');
  row.className = 'channel';
  const show = document.createElement('input');
  show.type = 'checkbox';
  show.title = `Show ${label}`;
  show.setAttribute('aria-label', show.title);
  show.addEventListener('change', () => {
    chooseChannel(sample, { hidden: !show.checked });
    displayChanged();
  });
  // A colour picker of the page's own: webviews need not have the browser's.
  const swatch = document.createElement('button');
  swatch.className = 'swatch';
  swatch.title = `Colour of ${label}`;
  swatch.setAttribute('aria-label', swatch.title);
  swatch.setAttribute('aria-haspopup', 'dialog');
  swatch.addEventListener('click', () => openColourPicker(sample, swatch));
  const name = document.createElement('button');
  name.className = 'channel-name';
  name.textContent = label;
  name.title = `The histogram and range of ${label}`;
  name.addEventListener('click', () => {
    selectedChannel = sample;
    panelChanged();
  });
  row.append(show, swatch, name);
  return row;
}

function hexColor(color: readonly number[]): string {
  return `#${color.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}

/** A colour written #rrggbb or #rgb (the # may be left out), if it is one. */
function parseHexColor(text: string): [number, number, number] | undefined {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
  if (!match) return undefined;
  const hex = match[1].length === 3 ? [...match[1]].map((c) => c + c).join('') : match[1];
  const value = Number.parseInt(hex, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

// ---------------------------------------------------------------------------
// Colour picker of a channel
// ---------------------------------------------------------------------------

/** Colours offered for a channel; any other can be typed. */
const CHANNEL_PALETTE = [
  '#0000ff',
  '#00ff00',
  '#ff0000',
  '#ff00ff',
  '#00ffff',
  '#ffff00',
  '#ff8000',
  '#8000ff',
  '#00ff80',
  '#ff0080',
  '#ffffff',
  '#808080',
];

colourSwatches.replaceChildren(
  ...CHANNEL_PALETTE.map((hex) => {
    const swatch = document.createElement('button');
    swatch.className = 'swatch';
    swatch.dataset.colour = hex;
    swatch.style.backgroundColor = hex;
    swatch.title = hex;
    swatch.addEventListener('click', () => pickColour(parseHexColor(hex)!));
    return swatch;
  }),
);

/** Opens the colour picker of a channel under its swatch (or closes it, if it is open for it). */
function openColourPicker(sample: number, swatch: HTMLElement): void {
  const page = currentPage();
  if (!page) return;
  if (colourPicker.matches(':popover-open')) {
    colourPicker.hidePopover();
    if (pickerChannel === sample) return;
  }
  pickerChannel = sample;
  const colour = hexColor(pageChannels(page).find((c) => c.sample === sample)?.color ?? [0, 0, 0]);
  colourPicker.setAttribute('aria-label', `Colour of ${channelLabel(page, sample)}`);
  colourHex.value = colour;
  colourHex.removeAttribute('aria-invalid');
  for (const option of colourSwatches.querySelectorAll<HTMLElement>('.swatch')) {
    option.setAttribute('aria-pressed', String(option.dataset.colour === colour));
  }
  colourPicker.showPopover();
  // Below the swatch, or above it if there is no room; within the window.
  const at = swatch.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = colourPicker;
  colourPicker.style.left = `${Math.max(4, Math.min(innerWidth - width - 4, at.left))}px`;
  colourPicker.style.top = `${at.bottom + 4 + height <= innerHeight ? at.bottom + 4 : Math.max(4, at.top - 4 - height)}px`;
  (colourSwatches.querySelector<HTMLElement>('[aria-pressed="true"]') ?? colourHex).focus();
}

/** Gives the channel of the picker a colour, and closes it. */
function pickColour(color: [number, number, number]): void {
  if (pickerChannel === undefined) return;
  chooseChannel(pickerChannel, { color });
  closeColourPicker();
  displayChanged();
}

/** Closes the colour picker, back to the swatch it was opened from. */
function closeColourPicker(): void {
  if (colourPicker.matches(':popover-open')) colourPicker.hidePopover();
  const index = currentPage() ? pageChannels(currentPage()!).findIndex((c) => c.sample === pickerChannel) : -1;
  channelList.children[index]?.querySelector<HTMLElement>('.swatch')?.focus();
}

colourHex.addEventListener('change', () => {
  const color = parseHexColor(colourHex.value);
  if (color) {
    pickColour(color);
  } else {
    colourHex.setAttribute('aria-invalid', 'true');
  }
});

colourPicker.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeColourPicker();
    event.preventDefault();
  }
});

function updateRangeInputs(): void {
  const page = currentPage();
  if (!page || adjustPanel.hidden) {
    return;
  }
  const ranges = currentRanges(page);
  const range = ranges && union(ranges);
  const { scale, offset } = rangeScaling(page);
  for (const input of [rangeMin, rangeMax]) {
    if (!rangeDraft && document.activeElement !== input) {
      input.value = range ? formatNumber((input === rangeMin ? range[0] : range[1]) * scale + offset) : '';
    }
    input.setAttribute('aria-invalid', String(rangeDraft));
  }
  rangeAuto.disabled = showsChannels(page) ? !panelChannel(page).range : toneChoice === undefined;

  // Statistics of each channel shown: a column per colour, or one for a single band.
  const known = shownStats(page);
  const cell = (tag: 'th' | 'td', content: string) => {
    const element = document.createElement(tag);
    element.textContent = content;
    return element;
  };
  const rows: HTMLTableRowElement[] = [];
  if (known) {
    const shown = histogramBands(page);
    const { channels } = known.data;
    if (channels.length > 1) {
      const head = document.createElement('tr');
      head.append(
        cell('th', ''),
        ...channels.map((_, i) => cell('th', shown.length ? `${['Red', 'Green', 'Blue'][i]} (${shown[i] + 1})` : page.sampleLabels[i])),
      );
      rows.push(head);
    } else if (shown.length) {
      const head = document.createElement('tr');
      head.append(cell('th', ''), cell('th', showsChannels(page) ? channelLabel(page, shown[0]) : bandLabel(page, shown[0])));
      rows.push(head);
    }
    // In what the values measure: a negative scale turns the minimum into the maximum.
    const colours = colorSamples(page, shown);
    const shownValue = (c: ChannelStats, i: number, key: 'min' | 'max' | 'p02' | 'p98') => {
      const flip = scalingOf(page, colours[i]).scale < 0;
      const flipped = { min: 'max', max: 'min', p02: 'p98', p98: 'p02' } as const;
      return formatNumber(measured(page, colours[i], c[flip ? flipped[key] : key]));
    };
    for (const [label, key] of [['Min', 'min'], ['Max', 'max'], ['2%', 'p02'], ['98%', 'p98']] as const) {
      const row = document.createElement('tr');
      row.append(cell('th', label), ...channels.map((c, i) => cell('td', shownValue(c, i, key))));
      rows.push(row);
    }
    const { unit } = sharedScaling(page, colours);
    if (unit) {
      const row = document.createElement('tr');
      row.append(cell('th', 'Unit'), cell('td', unit));
      rows.push(row);
    }
  }
  statsList.replaceChildren(...rows);
}

/**
 * The scaling of the range typed or shown in the histogram panel: that of the
 * colour samples shown, if they share one (see sharedScaling).
 */
function rangeScaling(page: PageInfo): Scaling {
  return sharedScaling(page, showsChannels(page) ? histogramBands(page) : colorSamples(page, displayFor(page).bands));
}

/** Sets the range shown from black to white: of the view, or of the channel the panel shows. */
function setCustomRange(range: [number, number], delay: number): void {
  const page = currentPage();
  if (page && showsChannels(page)) {
    chooseChannel(panelChannel(page).sample, { range });
    displayChanged(delay);
    return;
  }
  customRange = range;
  toneChoice = 'custom';
  displayChanged(delay);
}

function setHistogramOpen(open: boolean): void {
  histogramOpen = open;
  updateDisplayControls();
  requestStats();
  drawHistogram();
  scheduleSave();
}

// ---------------------------------------------------------------------------
// Histogram
// ---------------------------------------------------------------------------

/** Value range of the histogram's horizontal axis, as last drawn. */
let histAxis: { lo: number; hi: number; width: number } | undefined;
let histDrag: { mode: 'lo' | 'hi' | 'new'; anchor: number; range: [number, number] | undefined; id: number } | undefined;

const CHANNEL_COLOURS = ['rgba(255, 70, 70, 0.6)', 'rgba(60, 200, 60, 0.6)', 'rgba(70, 120, 255, 0.6)'];

function sizeCanvas(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const dpr = devicePixelRatio;
  const w = Math.max(1, Math.round(c.clientWidth * dpr));
  const h = Math.max(1, Math.round(c.clientHeight * dpr));
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  const g = c.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, c.clientWidth, c.clientHeight);
  return g;
}

function drawHistogram(): void {
  if (adjustPanel.hidden) {
    return;
  }
  const page = currentPage();
  const g = sizeCanvas(histCanvas);
  const bar = sizeCanvas(colorbarCanvas);
  const known = page && shownStats(page);
  const ranges = page && currentRanges(page);
  histAxis = undefined;
  if (!page || !known) {
    return;
  }
  const { data } = known;
  const width = histCanvas.clientWidth;
  const height = histCanvas.clientHeight;
  const range = ranges ? union(ranges) : ([data.lo, data.hi] as [number, number]);
  let lo = Math.min(data.lo, range[0]);
  let hi = Math.max(data.hi, range[1]);
  if (hi <= lo) {
    lo -= 0.5;
    hi += 0.5;
  }
  histAxis = { lo, hi, width };
  const xOf = (v: number) => ((v - lo) / (hi - lo)) * width;
  const style = getComputedStyle(document.body);
  const foreground = style.getPropertyValue('--vscode-foreground').trim() || '#cccccc';

  const display = displayFor(page);
  // The histogram of a channel is drawn in its colour, and its colour bar from black.
  const channel = showsChannels(page) ? panelChannel(page) : undefined;
  const grey = !channel && viewModel(page, display.bands) === 'gray';
  const lut = grey && display.colormap !== 'grey' ? colormapLut(display.colormap) : null;
  const bins = data.bins[0]?.length ?? 0;
  const step = (data.hi - data.lo) / Math.max(1, bins);
  const peak = Math.sqrt(Math.max(1, ...data.bins.flat()));
  data.bins.forEach((counts, c) => {
    for (let i = 0; i < bins; i++) {
      if (!counts[i]) continue;
      const x0 = xOf(data.lo + i * step);
      const x1 = step > 0 ? xOf(data.lo + (i + 1) * step) : x0 + 2;
      const h = (Math.sqrt(counts[i]) / peak) * (height - 2);
      if (data.bins.length > 1) {
        g.fillStyle = CHANNEL_COLOURS[c];
      } else if (channel) {
        g.fillStyle = `rgb(${channel.color.join(', ')})`;
        g.globalAlpha = 0.8;
      } else if (lut && ranges) {
        const [r0, r1] = ranges[0];
        const t = r1 > r0 ? (data.lo + (i + 0.5) * step - r0) / (r1 - r0) : 0.5;
        const j = Math.max(0, Math.min(255, Math.round(t * 255))) * 3;
        g.fillStyle = `rgb(${lut[j]}, ${lut[j + 1]}, ${lut[j + 2]})`;
      } else {
        g.fillStyle = foreground;
        g.globalAlpha = 0.7;
      }
      g.fillRect(x0, height - h, Math.max(1, x1 - x0), h);
      g.globalAlpha = 1;
    }
  });
  if (!ranges) {
    return;
  }
  // Values outside the range are dimmed; the range's ends are marked.
  g.fillStyle = 'rgba(128, 128, 128, 0.25)';
  g.fillRect(0, 0, Math.max(0, xOf(range[0])), height);
  g.fillRect(xOf(range[1]), 0, Math.max(0, width - xOf(range[1])), height);
  const distinct = ranges.some((r) => r[0] !== range[0] || r[1] !== range[1]);
  (distinct ? ranges : [range]).forEach((r, c) => {
    g.strokeStyle = distinct ? CHANNEL_COLOURS[c].replace('0.6', '1') : foreground;
    g.lineWidth = 1.5;
    for (const v of r) {
      const x = Math.round(xOf(v)) + 0.5;
      g.beginPath();
      g.moveTo(x, 0);
      g.lineTo(x, height);
      g.stroke();
    }
  });
  // The colours of a grey view, or of a channel, along the axis.
  if (grey || channel) {
    const [r0, r1] = ranges[0];
    const barWidth = colorbarCanvas.clientWidth;
    const gradient = lut ?? colormapLut('grey');
    const inverted = !channel && page.photometric === 'WhiteIsZero' && display.bands.length === 0;
    for (let x = 0; x < barWidth; x++) {
      const v = lo + ((x + 0.5) / barWidth) * (hi - lo);
      let t = r1 > r0 ? (v - r0) / (r1 - r0) : 0.5;
      if (inverted) t = 1 - t;
      t = Math.max(0, Math.min(1, t));
      const j = Math.round(t * 255) * 3;
      bar.fillStyle = channel
        ? `rgb(${channel.color.map((c) => Math.round(c * t)).join(', ')})`
        : `rgb(${gradient[j]}, ${gradient[j + 1]}, ${gradient[j + 2]})`;
      bar.fillRect(x, 0, 1, colorbarCanvas.clientHeight);
    }
  }
}

function histValue(event: PointerEvent): number | undefined {
  if (!histAxis) return undefined;
  const rect = histCanvas.getBoundingClientRect();
  const x = Math.max(0, Math.min(histAxis.width, event.clientX - rect.left));
  return histAxis.lo + (x / histAxis.width) * (histAxis.hi - histAxis.lo);
}

/** The end of the range near the pointer, if any. */
function histHandle(event: PointerEvent, range: [number, number] | undefined): 'lo' | 'hi' | undefined {
  if (!histAxis || !range) return undefined;
  const rect = histCanvas.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const xOf = (v: number) => ((v - histAxis!.lo) / (histAxis!.hi - histAxis!.lo)) * histAxis!.width;
  const dLo = Math.abs(x - xOf(range[0]));
  const dHi = Math.abs(x - xOf(range[1]));
  if (Math.min(dLo, dHi) > 6) return undefined;
  return dLo <= dHi ? 'lo' : 'hi';
}

histCanvas.addEventListener('pointerdown', (event) => {
  const page = currentPage();
  const v = histValue(event);
  if (!page || v === undefined || event.button !== 0) return;
  const ranges = currentRanges(page);
  const range = ranges && union(ranges);
  histDrag = { mode: histHandle(event, range) ?? 'new', anchor: v, range, id: event.pointerId };
  histCanvas.setPointerCapture(event.pointerId);
});

histCanvas.addEventListener('pointermove', (event) => {
  const page = currentPage();
  if (!histDrag || histDrag.id !== event.pointerId) {
    histCanvas.style.cursor = page && histHandle(event, currentRanges(page) && union(currentRanges(page)!)) ? 'ew-resize' : 'crosshair';
    return;
  }
  const v = histValue(event);
  if (v === undefined) return;
  const [lo, hi] = histDrag.range ?? [v, v];
  const next: [number, number] =
    histDrag.mode === 'lo' ? [Math.min(v, hi), hi] : histDrag.mode === 'hi' ? [lo, Math.max(v, lo)] : [Math.min(histDrag.anchor, v), Math.max(histDrag.anchor, v)];
  if (next[1] > next[0]) {
    setCustomRange(next, 40);
  }
});

const endHistDrag = (event: PointerEvent) => {
  if (histDrag?.id === event.pointerId) histDrag = undefined;
};
histCanvas.addEventListener('pointerup', endHistDrag);
histCanvas.addEventListener('pointercancel', endHistDrag);

for (const input of [rangeMin, rangeMax]) {
  input.addEventListener('change', () => {
    // Typed in what the values measure; the contrast stretches stored values.
    const page = currentPage();
    const { scale, offset } = page ? rangeScaling(page) : { scale: 1, offset: 0 };
    const lo = (Number(rangeMin.value) - offset) / scale;
    const hi = (Number(rangeMax.value) - offset) / scale;
    if (rangeMin.value.trim() !== '' && rangeMax.value.trim() !== '' && Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) {
      setCustomRange([lo, hi], 0);
    } else {
      // Not a range (yet): keep what was typed until the other end is changed too.
      rangeDraft = true;
      updateRangeInputs();
    }
  });
}

rangeAuto.addEventListener('click', () => {
  const page = currentPage();
  if (page && showsChannels(page)) {
    chooseChannel(panelChannel(page).sample, { range: null });
  } else {
    toneChoice = undefined;
  }
  displayChanged();
});

// ---------------------------------------------------------------------------
// Saved view state
// ---------------------------------------------------------------------------

function scheduleSave(): void {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveState, 300);
}

function saveState(): void {
  const page = currentPage();
  if (!info || !page || !stage.clientWidth || !stage.clientHeight) {
    return; // nothing shown yet, or hidden (no size)
  }
  vscode.setState({
    page: pageIndex,
    tone: toneChoice,
    range: customRange,
    colormap: colormapChoice,
    bands,
    channelMode,
    channels: Array.from(channelChoices, (choice) => choice ?? null),
    channel: selectedChannel,
    info: !infoPanel.hidden,
    histogram: histogramOpen,
    view: fitMode
      ? { fit: fitMode }
      : {
          scale: view.scale,
          cx: (stage.clientWidth / 2 - view.tx) / view.scale,
          cy: (stage.clientHeight / 2 - view.ty) / view.scale,
        },
  });
}

function applySavedDisplay(saved: SavedState): void {
  pageIndex = Number.isInteger(saved.page) ? saved.page : 0;
  toneChoice = ['minmax', 'percentile', 'full', 'custom'].includes(saved.tone as string) ? saved.tone : undefined;
  const range = saved.range;
  customRange = Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[1] > range[0] ? [range[0], range[1]] : null;
  colormapChoice = isColormap(saved.colormap) ? saved.colormap : undefined;
  bands = Array.isArray(saved.bands) && saved.bands.every(Number.isInteger) ? saved.bands.slice(0, 3) : [];
  channelMode = typeof saved.channelMode === 'boolean' ? saved.channelMode : undefined;
  channelChoices = Array.isArray(saved.channels) ? saved.channels.map(savedChannel) : [];
  selectedChannel = Number.isInteger(saved.channel) ? saved.channel! : 0;
  histogramOpen = saved.histogram === true;
  setInfoVisible(saved.info === true);
}

/** A channel's choices as saved, if they are valid. */
function savedChannel(saved: unknown): ChannelChoice | undefined {
  if (!saved || typeof saved !== 'object') return undefined;
  const { color, hidden, range } = saved as ChannelChoice;
  const isRgb = Array.isArray(color) && color.length === 3 && color.every((v) => Number.isInteger(v) && v >= 0 && v <= 255);
  const isRange = Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[1] > range[0];
  return {
    ...(isRgb && { color: [color[0], color[1], color[2]] }),
    ...(hidden === true && { hidden }),
    ...(isRange && { range: [range[0], range[1]] }),
    ...(range === null && { range: null }),
  };
}

function applySavedView(saved: SavedState['view'] | undefined): void {
  if (!saved) {
    return;
  }
  if ('fit' in saved) {
    fitMode = saved.fit === 'fit' ? 'fit' : 'auto';
  } else if ([saved.scale, saved.cx, saved.cy].every(Number.isFinite) && saved.scale > 0) {
    fitMode = undefined;
    view.scale = Math.min(maxScale(), Math.max(minScale(), saved.scale));
    view.tx = stage.clientWidth / 2 - saved.cx * view.scale;
    view.ty = stage.clientHeight / 2 - saved.cy * view.scale;
  }
  layout(0);
}

// ---------------------------------------------------------------------------
// View transform
// ---------------------------------------------------------------------------

/**
 * Where the image's top left corner is drawn, in CSS pixels: the view's
 * position on a whole device pixel. Image pixels then line up with screen
 * pixels (at 100% one covers one exactly), and the pointer readout names the
 * pixel drawn under the pointer: a position between device pixels (an odd-sized
 * window centres the image half a pixel off) would leave that to rounding.
 */
function origin(): [number, number] {
  const dpr = devicePixelRatio;
  return [Math.round(view.tx * dpr) / dpr, Math.round(view.ty * dpr) / dpr];
}

function fitScale(): number {
  const page = currentPage();
  if (!page) {
    return 1;
  }
  return Math.min(stage.clientWidth / page.width, stage.clientHeight / page.height);
}

function minScale(): number {
  return Math.min(fitScale() * 0.5, 1);
}

function maxScale(): number {
  return Math.max(MAX_ZOOM, fitScale() * 4);
}

function clampView(): void {
  const page = currentPage();
  if (!page) {
    return;
  }
  const clampAxis = (offset: number, size: number, viewport: number) =>
    size <= viewport ? (viewport - size) / 2 : Math.min(0, Math.max(viewport - size, offset));
  view.tx = clampAxis(view.tx, page.width * view.scale, stage.clientWidth);
  view.ty = clampAxis(view.ty, page.height * view.scale, stage.clientHeight);
}

function layout(delay?: number): void {
  if (fitMode) {
    const s = fitScale();
    view.scale = fitMode === 'auto' ? Math.min(1, s) : s;
  }
  clampView();
  updateZoomLabel();
  updateScaleBar();
  draw();
  scheduleTiles(delay);
}

function zoomTo(scale: number, anchorX = stage.clientWidth / 2, anchorY = stage.clientHeight / 2): void {
  if (!currentPage()) {
    return;
  }
  const next = Math.min(maxScale(), Math.max(minScale(), scale));
  view.tx = anchorX - ((anchorX - view.tx) * next) / view.scale;
  view.ty = anchorY - ((anchorY - view.ty) * next) / view.scale;
  view.scale = next;
  fitMode = undefined;
  layout();
}

function setFit(mode: 'auto' | 'fit'): void {
  fitMode = mode;
  layout();
}

/** Lengths in a unit that suits them, from kilometres to picometres. */
const LENGTH_UNITS: [string, number][] = [
  ['km', 1e3],
  ['m', 1],
  ['mm', 1e-3],
  ['µm', 1e-6],
  ['nm', 1e-9],
  ['pm', 1e-12],
];

/** The largest unit not larger than a length (in metres), and its metres. */
function lengthUnit(metres: number): [string, number] {
  return LENGTH_UNITS.find(([, f]) => metres >= f) ?? LENGTH_UNITS[LENGTH_UNITS.length - 1];
}

/** A length in the unit that suits it, or that suits `scale` (e.g. the step of a series of lengths, which may start at 0). */
function formatLength(metres: number, scale = metres): string {
  const [unit, f] = lengthUnit(scale);
  return `${formatNumber(Number((metres / f).toPrecision(6)))} ${unit}`;
}

const TIME_UNITS: [string, number][] = [
  ['h', 3600],
  ['min', 60],
  ['s', 1],
  ['ms', 1e-3],
  ['µs', 1e-6],
  ['ns', 1e-9],
];

/** A time in the unit that suits it, or that suits `scale` (see formatLength). */
function formatDuration(seconds: number, scale = seconds): string {
  const [unit, f] = TIME_UNITS.find(([, f]) => scale >= f) ?? TIME_UNITS[TIME_UNITS.length - 1];
  return `${formatNumber(Number((seconds / f).toPrecision(6)))} ${unit}`;
}

/** Where the centre of a pixel is, from the top left corner of the image, in a unit in which a pixel is 0.001 or more. */
function physicalPosition(size: { x: number; y: number }, x: number, y: number): string {
  const [unit, f] = lengthUnit(Math.max(size.x, size.y) * 1000);
  const at = (pixel: number, length: number) => formatNumber(Number((((pixel + 0.5) * length) / f).toPrecision(6)));
  return `${at(x, size.x)}, ${at(y, size.y)} ${unit}`;
}

/** Bars of scale this long, about: 1, 2 or 5 units of a power of ten. */
const SCALE_BAR_PIXELS = 100;

/** A scale bar, for pages whose pixel size is known: a round length about SCALE_BAR_PIXELS across. */
function updateScaleBar(): void {
  const page = currentPage();
  const size = page?.pixelSize;
  scaleBar.hidden = !size || !!page.unsupported;
  if (!size) return;
  const perPixel = size.x / view.scale; // metres per CSS pixel
  const wanted = SCALE_BAR_PIXELS * perPixel;
  const power = 10 ** Math.floor(Math.log10(wanted));
  const length = [5, 2, 1].map((m) => m * power).find((l) => l <= wanted * 1.5) ?? power;
  scaleBarLine.style.width = `${Math.round(length / perPixel)}px`;
  scaleBarLabel.textContent = formatLength(length);
}

function updateZoomLabel(): void {
  const percent = view.scale * 100;
  zoomLabel.textContent = currentPage() ? `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%` : '–';
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

let checker: CanvasPattern | undefined;
let checkerTheme = '';

function checkerPattern(): CanvasPattern {
  const light = document.body.classList.contains('vscode-light');
  const theme = light ? 'light' : 'dark';
  if (!checker || checkerTheme !== theme) {
    const tile = document.createElement('canvas');
    tile.width = tile.height = 16;
    const t = tile.getContext('2d')!;
    t.fillStyle = light ? '#ffffff' : '#3a3a3a';
    t.fillRect(0, 0, 16, 16);
    t.fillStyle = light ? '#e6e6e6' : '#2c2c2c';
    t.fillRect(0, 0, 8, 8);
    t.fillRect(8, 8, 8, 8);
    checker = ctx.createPattern(tile, 'repeat')!;
    checkerTheme = theme;
  }
  return checker;
}

/** Tiles that draw `visible`, coarse levels first and finer ones on top. */
function tilesToDraw(visible: PixelWindow): DisplayTile[] {
  // Finer tiles than the view needs (left from zooming in) are drawn too, down to two levels below.
  return [...tiles.values()]
    .filter(
      (t) =>
        t.z >= viewLevel - 2 &&
        t.window[0] < visible[2] &&
        t.window[2] > visible[0] &&
        t.window[1] < visible[3] &&
        t.window[3] > visible[1],
    )
    .sort((a, b) => b.z - a.z || a.generation - b.generation);
}

function draw(): void {
  const dpr = devicePixelRatio;
  const width = Math.round(stage.clientWidth * dpr);
  const height = Math.round(stage.clientHeight * dpr);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const page = currentPage();
  if (!page || tiles.size === 0) {
    return;
  }
  const visible = visibleWindow(page);
  if (!visible) {
    return;
  }
  if (page.hasAlpha) {
    const [x0, y0, x1, y1] = deviceRect(page, [0, 0, page.width, page.height]);
    ctx.fillStyle = checkerPattern();
    ctx.fillRect(Math.max(0, x0), Math.max(0, y0), Math.min(width, x1) - Math.max(0, x0), Math.min(height, y1) - Math.max(0, y0));
  }
  for (const tile of tilesToDraw(visible)) {
    tile.used = ++drawCounter;
    drawTile(page, tile, width, height);
  }
}

/** Canvas (device pixel) rectangle of an image window, with edges rounded so that tiles meet exactly. */
function deviceRect(page: PageInfo, window: PixelWindow): [number, number, number, number] {
  const dpr = devicePixelRatio;
  const s = view.scale * dpr;
  const ox = Math.round(view.tx * dpr);
  const oy = Math.round(view.ty * dpr);
  return [
    Math.round(ox + window[0] * s),
    Math.round(oy + window[1] * s),
    Math.round(ox + window[2] * s),
    Math.round(oy + window[3] * s),
  ];
}

function drawTile(page: PageInfo, tile: DisplayTile, width: number, height: number): void {
  const [x0, y0, x1, y1] = deviceRect(page, tile.window);
  // Clip to the canvas to keep coordinates small at high zoom.
  const cx0 = Math.max(0, x0);
  const cy0 = Math.max(0, y0);
  const cx1 = Math.min(width, x1);
  const cy1 = Math.min(height, y1);
  if (cx1 <= cx0 || cy1 <= cy0) {
    return;
  }
  const bw = tile.bitmap.width;
  const bh = tile.bitmap.height;
  const sx0 = ((cx0 - x0) / (x1 - x0)) * bw;
  const sy0 = ((cy0 - y0) / (y1 - y0)) * bh;
  const sx1 = ((cx1 - x0) / (x1 - x0)) * bw;
  const sy1 = ((cy1 - y0) / (y1 - y0)) * bh;
  if (page.hasAlpha && tile.final) {
    // Do not let coarser tiles show through transparent pixels.
    ctx.clearRect(cx0, cy0, cx1 - cx0, cy1 - cy0);
    ctx.fillStyle = checkerPattern();
    ctx.fillRect(cx0, cy0, cx1 - cx0, cy1 - cy0);
  }
  // Show crisp pixels when magnifying full-resolution data; smooth otherwise.
  ctx.imageSmoothingEnabled = !(tile.z === 0 && view.scale * devicePixelRatio >= 1);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(tile.bitmap, sx0, sy0, sx1 - sx0, sy1 - sy0, cx0, cy0, cx1 - cx0, cy1 - cy0);
}

// ---------------------------------------------------------------------------
// Copy and export
// ---------------------------------------------------------------------------

/** Exact sample values of a pixel, read by the worker. */
async function pixelValues(x: number, y: number): Promise<number[] | null> {
  if (pointed?.x === x && pointed.y === y && pointed.values) {
    return pointed.values;
  }
  // The worker drops readouts overtaken by newer ones (the pointer moved on); ask again then.
  for (let attempt = 0; attempt < 3; attempt++) {
    const reqId = ++requestCounter;
    const values = await new Promise<number[] | null>((resolve) => {
      pixelWaiters.set(reqId, resolve);
      postToWorker({ type: 'pixel', reqId, page: pageIndex, x, y });
    });
    if (values || !worker) return values;
  }
  return null;
}

async function runCommand(command: ViewerCommand): Promise<void> {
  if (command === 'exportView') {
    await exportView();
    return;
  }
  if (command === 'openMetadata') {
    await openTextTags();
    return;
  }
  const page = currentPage();
  const target = contextPixel ?? (pointed && { x: pointed.x, y: pointed.y });
  if (!page || !target) {
    notify('Point at a pixel of the image first.');
    return;
  }
  const { x, y } = target;
  const map = page.geo ? pixelToMap(page.geo, x + 0.5, y + 0.5) : undefined;
  let text: string;
  switch (command) {
    case 'copyValue': {
      const values = await pixelValues(x, y);
      if (!values) {
        notify(`The value of pixel ${x}, ${y} could not be read.`);
        return;
      }
      text = copiedValues(page, values);
      break;
    }
    case 'copyPosition':
      text = `${x}, ${y}`;
      break;
    case 'copyMapCoordinates':
      if (!page.geo || !map) {
        notify('This image has no map coordinates.');
        return;
      }
      text = formatMap(page.geo, map);
      break;
    case 'copyLatLon': {
      const latLon = map && mapToLatLon(page.geo!.latLon, map[0], map[1]);
      if (!latLon) {
        notify('The latitude and longitude of this image are not known.');
        return;
      }
      text = `${latLon[0].toFixed(6)}, ${latLon[1].toFixed(6)}`;
      break;
    }
  }
  vscode.postMessage({ type: 'copy', text });
}

/**
 * Saves the image area in view as a PNG, at the detail shown (never enlarged:
 * zoomed in past 100%, at the image's own resolution), with transparency, and
 * with a world file when the image has map coordinates.
 */
async function exportView(): Promise<void> {
  const page = currentPage();
  if (!page || page.unsupported) {
    notify('There is no image to export.');
    return;
  }
  await whenLoaded(EXPORT_WAIT_MS);
  const visible = visibleWindow(page);
  if (!visible || currentPage() !== page) {
    notify('There is no image in view to export.');
    return;
  }
  const scale = Math.min(1, view.scale * devicePixelRatio);
  const width = Math.max(1, Math.round((visible[2] - visible[0]) * scale));
  const height = Math.max(1, Math.round((visible[3] - visible[1]) * scale));
  const sx = width / (visible[2] - visible[0]);
  const sy = height / (visible[3] - visible[1]);
  const out = new OffscreenCanvas(width, height);
  const g = out.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  for (const tile of tilesToDraw(visible)) {
    const x0 = Math.round((tile.window[0] - visible[0]) * sx);
    const y0 = Math.round((tile.window[1] - visible[1]) * sy);
    const x1 = Math.round((tile.window[2] - visible[0]) * sx);
    const y1 = Math.round((tile.window[3] - visible[1]) * sy);
    if (page.hasAlpha && tile.final) g.clearRect(x0, y0, x1 - x0, y1 - y0);
    g.imageSmoothingEnabled = !(tile.z === 0 && scale >= 1);
    g.drawImage(tile.bitmap, x0, y0, x1 - x0, y1 - y0);
  }
  const blob = await out.convertToBlob({ type: 'image/png' });
  const data = new Uint8Array(await blob.arrayBuffer());
  const stem = fileName.replace(/\.[^.]*$/, '') || 'image';
  const name = `${stem}${info!.pages.length > 1 ? `-page${pageIndex + 1}` : ''}.png`;
  let worldFile: string | undefined;
  if (page.geo) {
    // Pixel sizes and rotation, then the map position of the centre of the first pixel.
    const t = page.geo.transform;
    const cx = visible[0] + 0.5 / sx;
    const cy = visible[1] + 0.5 / sy;
    worldFile = [t[1] / sx, t[4] / sx, t[2] / sy, t[5] / sy, t[0] + t[1] * cx + t[2] * cy, t[3] + t[4] * cx + t[5] * cy]
      .map((v) => String(v))
      .join('\n');
  }
  vscode.postMessage({ type: 'export', data, name, worldFile });
}

document.addEventListener('copy', (event) => {
  // Selected text (e.g. in the info panel) is copied as usual; otherwise the values under the pointer.
  if (isMetadataOpen() || window.getSelection()?.toString() || !pointed?.values || !event.clipboardData) {
    return;
  }
  const page = currentPage();
  if (!page) return;
  event.clipboardData.setData('text/plain', copiedValues(page, pointed.values));
  event.preventDefault();
});

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

function showProgress(fraction: number | undefined, label = 'Loading'): void {
  progress.hidden = fraction === undefined;
  const percent = (fraction ?? 0) * 100;
  progressBar.style.width = `${percent}%`;
  statusProgress.textContent =
    fraction === undefined ? '' : `${label} ${percent < 10 ? percent.toFixed(1) : Math.floor(percent)}%`;
}

function showMessage(text: string | undefined): void {
  messageBox.hidden = !text;
  messageBox.textContent = text ?? '';
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) {
    return String(value);
  }
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  return Number(value.toPrecision(6)).toString();
}

function formatValues(values: number[] | null): string {
  const page = currentPage();
  if (!values || !page) {
    return '';
  }
  if (values.length === 1) {
    // What the value measures, in its unit, and the value stored, where the file scales it (GDAL's scale and offset).
    const scaling = scalingOf(page, 0);
    const value = measured(page, 0, values[0]);
    const data = value === value && values[0] !== page.noData;
    const unit = scaling.unit && data ? ` ${scaling.unit}` : '';
    const stored = isScaled(scaling) && data ? ` (stored ${formatNumber(values[0])})` : '';
    return `${page.sampleLabels[0]}: ${formatNumber(value)}${unit}${stored}`;
  }
  return values.map((v, i) => `${page.sampleLabels[i] ?? `S${i}`} ${formatNumber(measured(page, i, v))}`).join('  ');
}

/** Sample values as copied: what they measure, where the file scales them. */
function copiedValues(page: PageInfo, values: number[]): string {
  return values.map((v, i) => formatNumber(measured(page, i, v))).join(', ');
}

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(value < 10 ? 2 : 1)} ${units[unit]}`;
}

function renderInfo(): void {
  const page = currentPage();
  if (!info || !page) {
    infoPanel.replaceChildren();
    return;
  }
  const section = (title: string, rows: [string, string | Node[]][]) => {
    const h = document.createElement('h3');
    h.textContent = title;
    const dl = document.createElement('dl');
    for (const [key, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      if (typeof value === 'string') dd.textContent = value;
      else dd.append(...value);
      dl.append(dt, dd);
    }
    return [h, dl];
  };
  const fileRows: [string, string][] = [
    ['Name', fileName],
    ['Format', info.bigTiff ? 'BigTIFF (64-bit offsets)' : 'TIFF (32-bit offsets)'],
    ['Byte order', info.littleEndian ? 'Little-endian (II)' : 'Big-endian (MM)'],
    ['File size', formatBytes(info.fileSize)],
    ['Images (IFDs)', String(info.ifdCount)],
    ['Pages', String(info.pages.length)],
  ];
  const pageRows: [string, string][] = [
    ...(page.name ? [['Name', page.name] as [string, string]] : []),
    ['Dimensions', `${page.width} × ${page.height}`],
    ['Samples per pixel', `${page.samplesPerPixel} (${page.sampleLabels.join(', ')})`],
    ['Bits per sample', page.bitsPerSample.join(', ')],
    ['Sample format', page.sampleFormat],
    ['Photometric', page.photometric],
    ['Compression', page.compression],
    ['Planar config', page.planar],
    ['Layout', page.layout],
  ];
  if (page.levels.length > 1) {
    pageRows.push(['Pyramid levels', page.levels.map((l) => `${l.width}×${l.height}`).join(', ')]);
  }
  if (page.noData !== null) {
    pageRows.push(['NoData', String(page.noData)]);
  }
  if (page.masked) {
    pageRows.push(['Mask', 'Transparency mask in the file: the pixels it masks are transparent']);
  }
  const geoRows: [string, string][] = [];
  if (page.geo) {
    const { geo } = page;
    const t = geo.transform;
    const unit = { metre: ' m', foot: ' ft', 'US survey foot': ' US ft', degree: '°', '': '' }[geo.units];
    const userDefined = geo.latLon?.kind === 'projected' ? 'User-defined' : 'Not given';
    geoRows.push(['Coordinate system', [geo.crs, geo.crsName].filter(Boolean).join(', ') || userDefined]);
    if (t[2] === 0 && t[4] === 0) {
      geoRows.push(['Pixel size', `${formatNumber(t[1])} × ${formatNumber(Math.abs(t[5]))}${unit}`]);
    } else {
      geoRows.push(['Pixel size', 'Rotated or sheared grid']);
    }
    geoRows.push(['Top left corner', formatMap(geo, [t[0], t[3]])]);
    const projection = describeProjection(geo.latLon);
    if (projection) geoRows.push(['Projection', projection]);
    const centre = pixelToMap(geo, page.width / 2, page.height / 2);
    const latLon = mapToLatLon(geo.latLon, centre[0], centre[1]);
    if (latLon && !latLonIsMap(geo.latLon)) {
      const datum = latLonDatum(geo.latLon);
      geoRows.push(['Centre', `${formatLatLon(latLon)}${datum ? ` (${datum})` : ''}`]);
    }
    geoRows.push([
      'Latitude, longitude',
      latLon ? describeLatLonDatum(geo.latLon) || 'WGS 84 (assumed)' : 'Not known: the file does not give its coordinate system, or it is not supported',
    ]);
  }
  // GDAL's metadata: how each band's values scale, their unit and other items; then the image's items.
  const gdalRows: [string, string][] = [];
  page.bands.forEach((band, i) => {
    const lines = [
      ...(band.scale !== undefined ? [`Scale ${formatNumber(band.scale)}`] : []),
      ...(band.offset !== undefined ? [`Offset ${formatNumber(band.offset)}`] : []),
      ...(band.unit ? [`Unit ${band.unit}`] : []),
      ...(band.items ?? []).map(([name, value]) => `${name}: ${value}`),
    ];
    if (lines.length) gdalRows.push([bandLabel(page, i), lines.join('\n')]);
  });
  gdalRows.push(...page.gdalItems);
  // A hyperstack (OME-XML, ImageJ's): the series of the page, and where the page is in it.
  const stackRows: [string, string][] = [];
  const series = seriesOf(page);
  if (series && page.plane) {
    const count = info.stack!.series.length;
    const name = series.name || `Series ${page.plane.series + 1}`;
    if (count > 1 || series.name) stackRows.push(['Series', count > 1 ? `${page.plane.series + 1} of ${count}: ${name}` : name]);
    stackRows.push(['Size', seriesSize(series)]);
    if (series.sizeZ > 1 || series.sizeT > 1) stackRows.push(['Plane', `Z ${page.plane.z + 1}, T ${page.plane.t + 1}`]);
    if (series.channels.some((name) => name)) {
      stackRows.push(['Channels', series.channels.map((name, i) => name || `Channel ${i + 1}`).join(', ')]);
    }
    if (series.sizeC > 1 || series.sizeZ > 1 || series.sizeT > 1) stackRows.push(['Dimension order', series.dimensionOrder]);
    if (series.pixelType) stackRows.push(['Pixel type', series.pixelType]);
  }
  // Small lengths in the unit of ten of them: 0.5 µm rather than 500 nm.
  const { pixelSize } = page;
  if (pixelSize) stackRows.push(['Pixel size', `${formatLength(pixelSize.x, pixelSize.x * 10)} × ${formatLength(pixelSize.y, pixelSize.y * 10)}`]);
  if (series?.zStep) stackRows.push(['Z step', formatLength(series.zStep, series.zStep * 10)]);
  if (series?.timeStep) stackRows.push(['Time step', formatDuration(series.timeStep, series.timeStep * 10)]);
  if (series?.acquired) stackRows.push(['Acquired', series.acquired]);
  if (page.planeLabel) stackRows.push(['Label', page.planeLabel]);
  if (series?.items) stackRows.push(...series.items);
  if (series) stackRows.push(...(info.stack!.items ?? []));
  if (info.stack?.note) stackRows.push(['Note', info.stack.note]);
  // A whole slide (Philips TIFF): what its metadata says of it, shown with its first page.
  if (info.slide && pageIndex === 0) stackRows.push(...info.slide.items);
  // How values scale: GDAL's metadata (or its tag), or another's (ImageJ's calibration).
  const gdal = page.gdalItems.length > 0 || page.texts.some((text) => text.tag === 42112);
  infoPanel.replaceChildren(
    ...section('File', fileRows),
    ...section(info.pages.length > 1 ? `Page ${pageIndex + 1}` : 'Image', pageRows),
    ...(stackRows.length ? section(info.stack?.format ?? info.slide?.format ?? 'Physical size', stackRows) : []),
    ...(geoRows.length ? section('Georeferencing', geoRows) : []),
    ...(gdalRows.length ? section(gdal ? 'GDAL metadata' : 'Values', gdalRows) : []),
    ...(page.texts.length || page.tags.length ? section('Tags', [...page.texts.map(textRow), ...page.tags]) : []),
  );
}

/**
 * A text tag in the info panel: plain text as it is, cut if long; markup as
 * what it is. Long text and markup can be viewed whole.
 */
function textRow(text: TextTagInfo): [string, string | Node[]] {
  const whole = text.preview.length === text.length;
  if (text.kind === 'text' && whole) {
    return [text.label, text.preview];
  }
  const shown = document.createElement('span');
  if (text.kind === 'text') {
    shown.textContent = text.preview;
  } else {
    shown.className = 'text-kind';
    shown.textContent = describeText(text);
  }
  const button = document.createElement('button');
  button.className = 'text-view';
  button.textContent = 'View';
  button.title = `Show the whole ${text.label.toLowerCase()}`;
  button.addEventListener('click', () => void viewText(text, button));
  return [text.label, [shown, button]];
}

/** The whole text of a text tag of the current page, from the worker; null if it could not be read. */
function fetchText(tag: number): Promise<string | null> {
  if (!worker) {
    return Promise.resolve(null);
  }
  const reqId = ++requestCounter;
  return new Promise((resolve) => {
    textWaiters.set(reqId, resolve);
    postToWorker({ type: 'text', reqId, page: pageIndex, tag });
  });
}

/** Shows the whole text of a text tag of the current page in the metadata viewer. */
async function viewText(text: TextTagInfo, button: HTMLElement): Promise<void> {
  const page = pageIndex;
  const opening = starts;
  const whole = await fetchText(text.tag);
  if (opening !== starts || page !== pageIndex || !button.isConnected) {
    return; // the file was reloaded, or the page changed, meanwhile
  }
  if (whole === null) {
    notify(`The ${text.label.toLowerCase()} could not be read.`);
    return;
  }
  showMetadata(
    { label: text.label, kind: text.kind, root: text.root, text: whole, length: text.length },
    {
      openAsText: () => vscode.postMessage({ type: 'openText', items: [textToOpen(text, whole)] }),
      copy: () => vscode.postMessage({ type: 'copy', text: whole }),
      closed: () => (button.isConnected ? button : stage).focus(),
    },
  );
}

/** A text tag to open in an editor: XML written on few lines is indented. */
function textToOpen(text: TextTagInfo, whole: string): TextToOpen {
  if (text.kind === 'xml' && isCompactXml(whole)) {
    const nodes = parseXml(whole);
    if (nodes) return { label: text.label, text: formatXml(nodes), language: 'xml' };
  }
  return { label: text.label, text: whole, language: text.kind === 'text' ? 'plaintext' : text.kind };
}

/** Opens the text tags of the current page in an editor (the user picks one if there are several). */
async function openTextTags(): Promise<void> {
  const page = currentPage();
  if (!page) {
    notify('Open a TIFF file in the viewer first.');
    return;
  }
  if (page.texts.length === 0) {
    notify(info && info.pages.length > 1 ? 'This page has no text tags.' : 'This image has no text tags.');
    return;
  }
  const items: TextToOpen[] = [];
  for (const text of page.texts) {
    const whole = await fetchText(text.tag);
    if (whole !== null) items.push(textToOpen(text, whole));
  }
  if (items.length) {
    vscode.postMessage({ type: 'openText', items });
  } else {
    notify('The text tags could not be read.');
  }
}

function setInfoVisible(visible: boolean): void {
  infoPanel.hidden = !visible;
  infoToggle.setAttribute('aria-pressed', String(visible));
  scheduleSave();
}

function toggleInfo(): void {
  setInfoVisible(infoPanel.hidden);
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

let drag: { x: number; y: number; id: number } | undefined;

function stagePoint(event: MouseEvent): [number, number] {
  const rect = stage.getBoundingClientRect();
  return [event.clientX - rect.left, event.clientY - rect.top];
}

/** The image pixel under a pointer event, if any. */
function pixelUnder(event: MouseEvent): { x: number; y: number } | undefined {
  const page = currentPage();
  if (!page || page.unsupported) {
    return undefined;
  }
  const dpr = devicePixelRatio;
  const [px, py] = stagePoint(event);
  let x: number;
  let y: number;
  if (view.scale * dpr >= 1) {
    // A screen pixel shows (part of) one image pixel: the one drawn there.
    x = drawnPixel(Math.floor(px * dpr), Math.round(view.tx * dpr), page.width);
    y = drawnPixel(Math.floor(py * dpr), Math.round(view.ty * dpr), page.height);
  } else {
    // Zoomed out, a screen pixel shows several: the one at the pointer.
    x = Math.floor((px - view.tx) / view.scale);
    y = Math.floor((py - view.ty) / view.scale);
  }
  return x >= 0 && y >= 0 && x < page.width && y < page.height ? { x, y } : undefined;
}

/**
 * The image pixel (along one axis) drawn at the centre of device pixel `d`,
 * the image starting at device pixel `start`: through the full-resolution tile
 * that covers it, whose edges drawTile rounds to device pixels (deviceRect).
 */
function drawnPixel(d: number, start: number, size: number): number {
  const s = view.scale * devicePixelRatio;
  const last = Math.max(0, Math.ceil(size / TILE_SIZE) - 1);
  let t = Math.max(0, Math.min(last, Math.floor((d + 0.5 - start) / s / TILE_SIZE)));
  const edges = (k: number) => [Math.round(start + k * TILE_SIZE * s), Math.round(start + Math.min(size, (k + 1) * TILE_SIZE) * s)];
  let [e0, e1] = edges(t);
  if (d < e0 && t > 0) [e0, e1] = edges(--t);
  else if (d >= e1 && t < last) [e0, e1] = edges(++t);
  const first = t * TILE_SIZE;
  const span = Math.min(size, first + TILE_SIZE) - first;
  // (A centre exactly on the edge of two pixels, at some zooms on some screens, may show either.)
  return first + Math.floor(((d + 0.5 - e0) / Math.max(1, e1 - e0)) * span);
}

stage.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    const lineScale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1;
    if (event.ctrlKey || event.metaKey) {
      const [x, y] = stagePoint(event);
      const delta = Math.max(-100, Math.min(100, event.deltaY * lineScale));
      zoomTo(view.scale * Math.exp(-delta * 0.01), x, y);
    } else {
      view.tx -= event.deltaX * lineScale;
      view.ty -= event.deltaY * lineScale;
      clampView();
      draw();
      scheduleTiles();
    }
  },
  { passive: false },
);

stage.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 && event.button !== 1) {
    return;
  }
  stage.focus();
  drag = { x: event.clientX, y: event.clientY, id: event.pointerId };
  stage.setPointerCapture(event.pointerId);
  stage.classList.add('dragging');
});

stage.addEventListener('pointermove', (event) => {
  if (drag && drag.id === event.pointerId) {
    view.tx += event.clientX - drag.x;
    view.ty += event.clientY - drag.y;
    drag.x = event.clientX;
    drag.y = event.clientY;
    clampView();
    draw();
    scheduleTiles();
    return;
  }
  updatePointerReadout(event);
});

const endDrag = (event: PointerEvent) => {
  if (drag && drag.id === event.pointerId) {
    drag = undefined;
    stage.classList.remove('dragging');
  }
};
stage.addEventListener('pointerup', endDrag);
stage.addEventListener('pointercancel', endDrag);
stage.addEventListener('pointerleave', () => {
  statusPos.textContent = '';
  statusGeo.textContent = '';
  statusValue.textContent = '';
  pixelReq = 0;
  pointed = undefined;
});
stage.addEventListener('contextmenu', (event) => {
  // VS Code shows the menu (see data-vscode-context); its commands act on this pixel.
  contextPixel = pixelUnder(event);
  updatePointerReadout(event);
});

stage.addEventListener('dblclick', (event) => {
  const [x, y] = stagePoint(event);
  if (Math.abs(view.scale - Math.min(1, fitScale())) < 1e-6 || fitMode) {
    zoomTo(view.scale < 1 ? 1 : view.scale * 2, x, y);
  } else {
    setFit('auto');
  }
});

/** The pixel under the pointer, read again from the page now shown (e.g. another Z section, with the pointer still). */
function refreshReadout(page: PageInfo): void {
  if (!pointed) return;
  const { x, y } = pointed;
  statusValue.textContent = '';
  if (x >= page.width || y >= page.height || page.unsupported) {
    statusPos.textContent = '';
    statusGeo.textContent = '';
    pixelReq = 0;
    pointed = undefined;
    return;
  }
  statusGeo.textContent = page.geo ? describeLocation(page.geo, x, y) : page.pixelSize ? physicalPosition(page.pixelSize, x, y) : '';
  pointed = { x, y, values: null };
  pixelReq = ++requestCounter;
  postToWorker({ type: 'pixel', reqId: pixelReq, page: pageIndex, x, y });
}

function updatePointerReadout(event: MouseEvent): void {
  const page = currentPage();
  if (!page || page.unsupported) {
    return;
  }
  const pixel = pixelUnder(event);
  if (!pixel) {
    statusPos.textContent = '';
    statusGeo.textContent = '';
    statusValue.textContent = '';
    pixelReq = 0;
    pointed = undefined;
    return;
  }
  const { x, y } = pixel;
  if (pointed?.x === x && pointed.y === y) {
    return;
  }
  statusPos.textContent = `x ${x}, y ${y}`;
  statusGeo.textContent = page.geo ? describeLocation(page.geo, x, y) : page.pixelSize ? physicalPosition(page.pixelSize, x, y) : '';
  pointed = { x, y, values: null };
  pixelReq = ++requestCounter;
  postToWorker({ type: 'pixel', reqId: pixelReq, page: pageIndex, x, y });
}

document.addEventListener('keydown', (event) => {
  if (isMetadataOpen()) {
    // The metadata viewer covers the image: its keys scroll and search it.
    if (event.key === 'Escape') {
      closeMetadata();
      event.preventDefault();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      focusMetadataSearch();
      event.preventDefault();
    }
    return;
  }
  if (
    event.target instanceof HTMLSelectElement ||
    event.target instanceof HTMLInputElement ||
    colourPicker.contains(event.target as Node) ||
    event.altKey
  ) {
    return;
  }
  const mod = event.ctrlKey || event.metaKey;
  let handled = true;
  switch (event.key) {
    case '+':
    case '=':
      zoomTo(view.scale * ZOOM_STEP);
      break;
    case '-':
    case '_':
      zoomTo(view.scale / ZOOM_STEP);
      break;
    case '0':
      setFit('fit');
      break;
    case '1':
      zoomTo(1);
      break;
    case 'PageDown':
    case ']':
      stepPlane(1, event.shiftKey);
      break;
    case 'PageUp':
    case '[':
      stepPlane(-1, event.shiftKey);
      break;
    case 'i':
    case 'I':
      if (mod) handled = false;
      else toggleInfo();
      break;
    case 'h':
    case 'H':
      if (mod || histToggle.hidden) handled = false;
      else setHistogramOpen(!histogramOpen);
      break;
    case 'ArrowLeft':
    case 'ArrowRight':
    case 'ArrowUp':
    case 'ArrowDown': {
      const step = event.shiftKey ? 200 : 50;
      view.tx += event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0;
      view.ty += event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0;
      clampView();
      draw();
      scheduleTiles();
      break;
    }
    default:
      handled = false;
  }
  if (handled && !mod) {
    event.preventDefault();
  }
});

function changePage(delta: number): void {
  if (!info) {
    return;
  }
  const next = pageIndex + delta;
  if (next >= 0 && next < info.pages.length) {
    selectPage(next);
  }
}

$('zoomIn').addEventListener('click', () => zoomTo(view.scale * ZOOM_STEP));
$('zoomOut').addEventListener('click', () => zoomTo(view.scale / ZOOM_STEP));
$('fit').addEventListener('click', () => setFit('fit'));
$('actual').addEventListener('click', () => zoomTo(1));
infoToggle.addEventListener('click', toggleInfo);
histToggle.addEventListener('click', () => setHistogramOpen(!histogramOpen));
pageSelect.addEventListener('change', () => selectPage(Number(pageSelect.value)));
seriesSelect.addEventListener('change', () => {
  const value = seriesSelect.value;
  const series = value.startsWith('s') ? info?.stack?.series[Number(value.slice(1))] : undefined;
  if (!series) {
    selectPage(Number(value.slice(1)));
    return;
  }
  // The same Z section and time point, as far as the series has them.
  const at = currentPage()?.plane;
  const z = Math.min(at?.z ?? 0, series.sizeZ - 1);
  const t = Math.min(at?.t ?? 0, series.sizeT - 1);
  selectPage(series.firstPage + t * series.sizeZ + z);
});
zSlider.addEventListener('input', () => goToPlane(Number(zSlider.value), currentPage()?.plane?.t ?? 0));
tSlider.addEventListener('input', () => goToPlane(currentPage()?.plane?.z ?? 0, Number(tSlider.value)));

toneSelect.addEventListener('change', () => {
  const page = currentPage();
  const value = toneSelect.value as ToneMode;
  if (value === 'custom' && page) {
    // Start from the range shown now.
    const ranges = currentRanges(page);
    customRange = customRange ?? (ranges ? union(ranges) : null);
    if (!histogramOpen) setHistogramOpen(true);
  }
  toneChoice = value;
  displayChanged();
});

colormapSelect.addEventListener('change', () => {
  colormapChoice = colormapSelect.value as ColormapName;
  displayChanged();
});

bandsSelect.addEventListener('change', () => {
  const page = currentPage();
  if (!page) return;
  const value = bandsSelect.value;
  channelMode = value === 'channels';
  if (channelMode) {
    // Which channels are shown, and their colours, are chosen in the panel.
    histogramOpen = true;
  } else if (value === 'natural') {
    bands = [];
  } else if (value === 'composite') {
    const choices = selectableBands(page);
    const shown = validBands(page, bands);
    bands =
      shown.length === 3
        ? shown
        : page.colorModel === 'rgb' || page.colorModel === 'ycbcr' || page.colorModel === 'lab'
          ? [0, 1, 2]
          : [0, 1, 2].map((i) => choices[Math.min(i, choices.length - 1)]);
  } else {
    bands = [Number(value.slice(1))];
  }
  displayChanged();
});

for (const select of bandSelects) {
  select.addEventListener('change', () => {
    bands = bandSelects.map((s) => Number(s.value));
    displayChanged();
  });
}

new ResizeObserver(() => layout()).observe(stage);
new ResizeObserver(() => drawHistogram()).observe(histCanvas);
// A screen of another pixel density (the window moved) changes no CSS size: draw again for it.
function watchPixelRatio(): void {
  matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
    'change',
    () => {
      layout();
      drawHistogram();
      watchPixelRatio();
    },
    { once: true },
  );
}
watchPixelRatio();
new MutationObserver(() => {
  draw();
  drawHistogram();
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });

// ---------------------------------------------------------------------------
// Extension host messages
// ---------------------------------------------------------------------------

window.addEventListener('message', (event: MessageEvent<HostToWebview>) => {
  const message = event.data;
  switch (message.type) {
    case 'init':
      fileName = message.fileName;
      settings = { ...message.settings };
      panelId = message.panelId;
      void start(message.fileSize);
      break;
    case 'reload':
      void start(message.fileSize);
      break;
    case 'readResult': {
      const id = hostReads.get(message.id);
      if (id === undefined) {
        break; // asked by a worker that has been replaced
      }
      hostReads.delete(message.id);
      const buffers = message.data.map((chunk) =>
        chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
          ? (chunk.buffer as ArrayBuffer)
          : (chunk.slice().buffer as ArrayBuffer),
      );
      postToWorker({ type: 'readResult', id, data: buffers }, buffers);
      break;
    }
    case 'readError': {
      const id = hostReads.get(message.id);
      if (id !== undefined) {
        hostReads.delete(message.id);
        postToWorker({ type: 'readError', id, message: message.message });
      }
      break;
    }
    case 'visibility':
      setVisible(message.visible);
      break;
    case 'settings': {
      const old = settings;
      settings = { ...message.settings };
      if (settings.parallelDecoding !== old.parallelDecoding) {
        postToWorker({ type: 'threads', count: decoderThreads() });
      }
      if (currentPage() && (settings.defaultContrast !== old.defaultContrast || settings.defaultColormap !== old.defaultColormap)) {
        displayChanged();
      }
      break;
    }
    case 'command':
      void runCommand(message.command);
      break;
  }
});

vscode.postMessage({ type: 'ready' });
