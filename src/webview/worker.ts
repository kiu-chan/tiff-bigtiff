import { channelRanges, effectiveTone, isAdjustable, validChannels, viewRanges } from '../shared/display';
import { MAX_TEXT_LENGTH, type ByteRange, type DisplaySpec, type MainToWorker, type TileSpec, type ViewStats, type WorkerToMain } from '../shared/protocol';
import { setJpeg2000Wasm } from './jpeg2000';
import { setJpegXlWasm } from './jpegxl';
import { MessageSource } from './messageSource';
import { DecodePool, isDecoderThread, serveDecoding } from './pool';
import {
  addStats,
  CancelledError,
  chooseLevel,
  clearTileCache,
  dropOverview,
  histograms,
  keepOverview,
  openTiff,
  overviewServes,
  overviewSize,
  readOverview,
  isMasked,
  readPixel,
  readRegion,
  readTextTag,
  setDecodeThreads,
  toRGBA,
  viewOf,
  viewStats,
  type OpenedTiff,
  type Overview,
  type RegionResult,
} from './tiff';
import { WasmRequests } from './wasm';

const scope = self as unknown as {
  postMessage(message: WorkerToMain, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<MainToWorker>) => void) | null;
};

function post(message: WorkerToMain, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

// ---------------------------------------------------------------------------
// Byte access through the webview / extension host
// ---------------------------------------------------------------------------

let nextReadId = 1;
const pendingReads = new Map<number, { resolve: (data: ArrayBuffer[]) => void; reject: (error: Error) => void }>();

function requestBytes(ranges: ByteRange[]): Promise<ArrayBuffer[]> {
  const id = nextReadId++;
  return new Promise((resolve, reject) => {
    pendingReads.set(id, { resolve, reject });
    post({ type: 'read', id, ranges });
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

let source: MessageSource | undefined;
let opened: Promise<OpenedTiff> | undefined;

/** The decoders' WebAssembly, asked of the page once each (and again if that failed), for this worker and its threads. */
const wasm = new WasmRequests((name) => post({ type: 'wasm', name }), true);

/** Decoder threads (see pool.ts), while decoding on several cores is on. */
let pool: DecodePool | undefined;
/** This worker's script, which its decoder threads run. */
let script: Blob | undefined;

/** Decodes on `count` threads besides this one from now on (none: on this one alone). */
function setThreads(count: number): void {
  if ((pool?.size ?? 0) === count) {
    return;
  }
  pool?.close();
  pool = count > 0 && script ? new DecodePool(script, count, (name) => wasm.get(name)) : undefined;
  setDecodeThreads(pool);
}

type TilesMessage = Extract<MainToWorker, { type: 'tiles' }>;

interface Job {
  generation: number;
  page: number;
  display: DisplaySpec;
  spec: TileSpec;
  cancelled: boolean;
  /** Set while the tile is not wanted; the job waits before its next batch. */
  paused: boolean;
  resume?: () => void;
}

/** Display tiles rendered at the same time (tile decodes are limited separately). */
const CONCURRENCY = 6;
/** Unwanted tiles kept half-done, in case the view comes back (e.g. zooming out again). */
const MAX_PAUSED = 8;
/** Show a partial tile after this long, then at most this often. */
const FIRST_SNAPSHOT_MS = 600;
const SNAPSHOT_INTERVAL_MS = 1500;

let wanted: TilesMessage | undefined;
/** Position of each wanted tile in the list: its urgency. */
let rank = new Map<string, number>();
let queue: TileSpec[] = [];
const running = new Map<string, Job>();
const paused = new Map<string, Job>();

/** Decoded samples of recently rendered tiles, so that changing the tone only re-maps colours. */
const rawCache = new Map<string, RegionResult>();
let rawCacheBytes = 0;
const RAW_CACHE_BYTES = 128 * 1024 * 1024;

function rawKey(page: number, samples: number[], spec: TileSpec): string {
  return `${page}|${samples.join(',')}|${spec.window.join(',')}|${spec.outWidth}x${spec.outHeight}`;
}

function rawGet(key: string): RegionResult | undefined {
  const value = rawCache.get(key);
  if (value) {
    rawCache.delete(key);
    rawCache.set(key, value);
  }
  return value;
}

function rawPut(key: string, value: RegionResult): void {
  const bytes = value.data.reduce((sum, band) => sum + (band as Uint8Array).byteLength, 0);
  if (bytes > RAW_CACHE_BYTES / 4 || rawCache.has(key)) {
    return;
  }
  rawCache.set(key, value);
  rawCacheBytes += bytes;
  for (const [oldKey, old] of rawCache) {
    if (rawCacheBytes <= RAW_CACHE_BYTES) break;
    rawCache.delete(oldKey);
    rawCacheBytes -= old.data.reduce((sum, band) => sum + (band as Uint8Array).byteLength, 0);
  }
}

function cancel(job: Job): void {
  job.cancelled = true;
  job.resume?.();
}

/** The viewer is hidden: stops all rendering and drops decoded data, keeping only page statistics. */
function trim(): void {
  for (const job of [...running.values(), ...paused.values()]) {
    cancel(job);
  }
  running.clear();
  paused.clear();
  queue = [];
  wanted = undefined;
  rawCache.clear();
  rawCacheBytes = 0;
  clearTileCache();
  dropOverview();
  source?.clearCache();
  pool?.trim();
}

function setWanted(message: TilesMessage): void {
  const changed = !wanted || wanted.generation !== message.generation;
  wanted = message;
  rank = new Map(message.tiles.map((t, i) => [t.id, i]));
  for (const job of [...running.values()]) {
    if (changed) {
      cancel(job);
      running.delete(job.spec.id);
    } else if (!rank.has(job.spec.id)) {
      // Keep the work done so far; resume if the tile is wanted again.
      job.paused = true;
      running.delete(job.spec.id);
      paused.set(job.spec.id, job);
    }
  }
  for (const job of [...paused.values()]) {
    if (changed || paused.size > MAX_PAUSED) {
      cancel(job);
      paused.delete(job.spec.id);
    }
  }
  queue = message.tiles.filter((t) => !running.has(t.id));
  pump();
}

function pump(): void {
  while (running.size < CONCURRENCY && queue.length && wanted) {
    const spec = queue.shift()!;
    const halfDone = paused.get(spec.id);
    if (halfDone) {
      paused.delete(spec.id);
      halfDone.paused = false;
      running.set(spec.id, halfDone);
      halfDone.resume?.();
      continue;
    }
    const job: Job = {
      generation: wanted.generation,
      page: wanted.page,
      display: wanted.display,
      spec,
      cancelled: false,
      paused: false,
    };
    running.set(spec.id, job);
    void renderTile(job)
      .catch((error: unknown) => {
        if (!(error instanceof CancelledError) && !job.cancelled) {
          post({ type: 'tileError', generation: job.generation, id: spec.id, message: errorMessage(error) });
        }
      })
      .finally(() => {
        if (running.get(spec.id) === job) {
          running.delete(spec.id);
        }
        if (paused.get(spec.id) === job) {
          paused.delete(spec.id);
        }
        pump();
      });
  }
}

/** Longest side of the overview used for contrast statistics, and the most tiles it may read. */
const STATS_SIZE = 512;
const STATS_MAX_TILES = 4096;
const statsReady = new Map<string, Promise<void>>();
/** Bins of the histograms sent to the viewer. */
const HISTOGRAM_BINS = 256;

/**
 * Contrast stretching needs statistics of the whole page, not of each tile,
 * so that tiles match. They come from an overview that reads few tiles, read
 * with the samples whose statistics are not known yet.
 */
function ensureStats(tiff: OpenedTiff, index: number, samples: number[]): Promise<void> {
  const page = tiff.pages[index];
  const missing = samples.filter((s) => !page.sampleStats.has(s));
  if (missing.length === 0) {
    return Promise.resolve();
  }
  if (overviewSize(page)) {
    // From the overview (read first if need be), when a stretch or the histogram needs them.
    return ensureOverview(tiff, index, missing).then((planes) => addStats(page, missing, missing.map((s) => planes.get(s)!)));
  }
  const key = `${index}|${missing.join(',')}`;
  let ready = statsReady.get(key);
  if (!ready) {
    ready = (async () => {
      const { width, height } = page.info;
      let size = Math.min(STATS_SIZE, Math.max(width, height));
      for (;;) {
        const w = Math.max(1, Math.round((width * size) / Math.max(width, height)));
        const h = Math.max(1, Math.round((height * size) / Math.max(width, height)));
        const { image, window } = chooseLevel(page, [0, 0, width, height], w);
        const across = Math.min(w, Math.ceil(image.getWidth() / image.getTileWidth()));
        const down = Math.min(h, Math.ceil(image.getHeight() / image.getTileHeight()));
        if (across * down <= STATS_MAX_TILES || size <= 32) {
          const region = await readRegion(page, image, window, w, h, {}, missing);
          addStats(page, missing, region.data);
          return;
        }
        size /= 2;
      }
    })();
    ready.then(
      () => statsReady.delete(key),
      () => statsReady.delete(key),
    );
    statsReady.set(key, ready);
  }
  return ready;
}

/** Hears how far the overview reads it waits for have got. */
interface OverviewListener {
  onProgress(done: number, total: number): void;
  /** More rows were read: `partial` holds the overview so far (the rest not read). */
  onPartial(partial: Overview): void;
}

interface OverviewRead {
  /** The samples read. */
  promise: Promise<Overview['data']>;
  listeners: Set<OverviewListener>;
}

/** Overview reads in progress, by page and sample. */
const overviewReads = new Map<string, OverviewRead>();

/**
 * The overview of `samples` of a page that needs one (see overviewSize): those
 * neither read nor being read are read, and kept.
 */
function ensureOverview(tiff: OpenedTiff, index: number, samples: number[], listener?: OverviewListener): Promise<Overview['data']> {
  const page = tiff.pages[index];
  const size = overviewSize(page)!;
  const planes: Overview['data'] = new Map();
  const reads = new Set<OverviewRead>();
  const toRead: number[] = [];
  for (const sample of samples) {
    const pending = overviewReads.get(`${index}|${sample}`);
    const kept = page.overview?.data.get(sample);
    if (pending) reads.add(pending);
    else if (kept) planes.set(sample, kept);
    else toRead.push(sample);
  }
  if (toRead.length) {
    const read: OverviewRead = { listeners: new Set(), promise: Promise.resolve(new Map()) };
    let lastPartial = Date.now() - SNAPSHOT_INTERVAL_MS + FIRST_SNAPSHOT_MS;
    read.promise = (async () => {
      const { image, window } = chooseLevel(page, [0, 0, page.info.width, page.info.height], size.width);
      const region = await readRegion(
        page,
        image,
        window,
        size.width,
        size.height,
        {
          onProgress: (done, total) => read.listeners.forEach((l) => l.onProgress(done, total)),
          onRows: (rows, snapshot) => {
            const now = Date.now();
            if (rows >= size.height || now - lastPartial < SNAPSHOT_INTERVAL_MS || read.listeners.size === 0) return;
            lastPartial = now;
            const data = snapshot();
            const partial: Overview = { ...size, data: new Map(toRead.map((sample, s) => [sample, data[s]])) };
            read.listeners.forEach((l) => l.onPartial(partial));
          },
        },
        toRead,
      );
      keepOverview(page, toRead, region.data, size.width, size.height);
      return new Map(toRead.map((sample, s) => [sample, region.data[s]]));
    })();
    const forget = () => {
      for (const sample of toRead) {
        if (overviewReads.get(`${index}|${sample}`) === read) overviewReads.delete(`${index}|${sample}`);
      }
    };
    read.promise.then(forget, forget);
    for (const sample of toRead) overviewReads.set(`${index}|${sample}`, read);
    reads.add(read);
  }
  const all = Promise.all([...reads].map((r) => r.promise)).then((results) => {
    for (const read of results) {
      for (const sample of samples) if (read.has(sample)) planes.set(sample, read.get(sample)!);
    }
    return planes;
  });
  if (listener && reads.size) {
    reads.forEach((r) => r.listeners.add(listener));
    const done = () => reads.forEach((r) => r.listeners.delete(listener));
    all.then(done, done);
  }
  return all;
}

/**
 * Renders a display tile of a page with an overview from the overview, read
 * first if need be, with partial tiles meanwhile. False if the overview has
 * gone (memory), to read the tile itself instead.
 */
async function renderFromOverview(
  tiff: OpenedTiff,
  job: Job,
  view: ReturnType<typeof viewOf>,
  needsStats: boolean,
  send: (data: RegionResult['data'], rows: number, final: boolean) => void,
): Promise<boolean> {
  const page = tiff.pages[job.page];
  const { spec } = job;
  let lastProgress = 0;
  await ensureOverview(tiff, job.page, view.samples, {
    onProgress: (done, total) => {
      const now = Date.now();
      if (!job.cancelled && (done === total || now - lastProgress > 200)) {
        lastProgress = now;
        post({ type: 'progress', generation: job.generation, id: spec.id, done, total });
      }
    },
    onPartial: (partial) => {
      // A stretch needs the statistics, which come with the whole overview.
      if (job.cancelled || (needsStats && !viewStats(page, view))) return;
      const data = readOverview(page, partial, spec.window, spec.outWidth, spec.outHeight, view.samples);
      try {
        if (data) send(data, spec.outHeight, false);
      } catch {
        // cancelled meanwhile: the read goes on for the others
      }
    },
  });
  if (needsStats) {
    await ensureStats(tiff, job.page, view.samples.slice(0, view.colors));
  }
  const data = page.overview && readOverview(page, page.overview, spec.window, spec.outWidth, spec.outHeight, view.samples);
  if (!data) {
    return false;
  }
  send(data, spec.outHeight, true);
  return true;
}

async function renderTile(job: Job): Promise<void> {
  const { spec, generation } = job;
  const tiff = await opened!;
  const page = tiff.pages[job.page];
  if (!page) {
    throw new Error(`Page ${job.page + 1} does not exist.`);
  }
  if (page.info.unsupported) {
    throw new Error(page.info.unsupported);
  }
  const { display } = job;
  // Channels each in its colour, or bands (see DisplaySpec).
  const channels = display.channels && validChannels(page.info, display.channels);
  const view = viewOf(page, display.bands, display.colormap, channels);
  const colours = view.samples.slice(0, view.colors);
  // A channel stretches as it would alone; a range of its own replaces a custom one.
  const toneBands = channels ? colours.slice(0, 1) : view.bands;
  const adjustable = isAdjustable(page.info, toneBands);
  const tone = effectiveTone(page.info, toneBands, display.tone, channels ? null : display.range);
  // Only a stretch from the statistics needs them; the full range and a custom one do not.
  const needsStats = adjustable && (tone === 'minmax' || tone === 'percentile') && (!channels || channels.some((c) => !c.range));
  const { outWidth, outHeight } = spec;
  const send = (data: RegionResult['data'], rows: number, final: boolean) => {
    if (job.cancelled) {
      throw new CancelledError();
    }
    // The values shown as black and white (or full colour), from the statistics once known (if a stretch needs them).
    const ranges = channels
      ? channelRanges(page.info, channels, tone, needsStats ? colours.map((s) => page.sampleStats.get(s)) : [])
      : viewRanges(page.info, view.bands, display.tone, display.range, (needsStats && viewStats(page, view)) || []);
    const rgba = toRGBA(view, data, rows * outWidth, ranges, new Uint8ClampedArray(outWidth * outHeight * 4));
    post(
      { type: 'tile', generation, id: spec.id, width: outWidth, height: outHeight, rgba: rgba.buffer as ArrayBuffer, final },
      [rgba.buffer as ArrayBuffer],
    );
  };

  if (colours.length === 0) {
    // No channel shown: nothing to read.
    send([], outHeight, true);
    return;
  }
  if (overviewServes(page, spec.window, outWidth) && (await renderFromOverview(tiff, job, view, needsStats, send))) {
    return;
  }
  if (needsStats) {
    await ensureStats(tiff, job.page, colours);
  }

  const key = rawKey(job.page, view.samples, spec);
  let region = rawGet(key);
  if (!region) {
    const { image, window } = chooseLevel(page, spec.window, outWidth);
    let lastProgress = 0;
    let lastSnapshot = Date.now() - SNAPSHOT_INTERVAL_MS + FIRST_SNAPSHOT_MS;
    region = await readRegion(page, image, window, outWidth, outHeight, {
      isCancelled: () => job.cancelled,
      waitTurn: () =>
        job.paused && !job.cancelled
          ? new Promise<void>((resolve) => {
              job.resume = resolve;
            })
          : undefined,
      priority: () => rank.get(spec.id) ?? Infinity,
      onProgress: (done, total) => {
        const now = Date.now();
        if (done === total || now - lastProgress > 200) {
          lastProgress = now;
          post({ type: 'progress', generation, id: spec.id, done, total });
        }
      },
      onRows: (rows, snapshot) => {
        const now = Date.now();
        if (rows >= outHeight || now - lastSnapshot < SNAPSHOT_INTERVAL_MS) return;
        lastSnapshot = now;
        send(snapshot(), rows, false);
      },
    }, view.samples);
    rawPut(key, region);
  }
  send(region.data, outHeight, true);
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const unknownCompression = /Unknown compression method identifier: (\d+)/.exec(text);
  if (unknownCompression) {
    return `Compression method ${unknownCompression[1]} is not supported.`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Pixel value readout (one request in flight, newest wins)
// ---------------------------------------------------------------------------

let pixelBusy = false;
let pixelNext: Extract<MainToWorker, { type: 'pixel' }> | undefined;

async function handlePixel(message: Extract<MainToWorker, { type: 'pixel' }>): Promise<void> {
  if (pixelBusy) {
    if (pixelNext) {
      // Overtaken (the pointer moved on): answered with nothing, so that no one waits for it.
      post({ type: 'pixel', reqId: pixelNext.reqId, x: pixelNext.x, y: pixelNext.y, values: null });
    }
    pixelNext = message;
    return;
  }
  pixelBusy = true;
  try {
    const tiff = await opened!;
    const page = tiff.pages[message.page];
    const values = page && !page.info.unsupported ? await readPixel(page, message.x, message.y) : null;
    const masked = values !== null && (await isMasked(page, message.x, message.y));
    post({ type: 'pixel', reqId: message.reqId, x: message.x, y: message.y, values, ...(masked && { masked }) });
  } catch {
    post({ type: 'pixel', reqId: message.reqId, x: message.x, y: message.y, values: null });
  } finally {
    pixelBusy = false;
    const next = pixelNext;
    pixelNext = undefined;
    if (next) {
      void handlePixel(next);
    }
  }
}

// ---------------------------------------------------------------------------
// Statistics and histogram of a view
// ---------------------------------------------------------------------------

async function handleStats(message: Extract<MainToWorker, { type: 'stats' }>): Promise<void> {
  let stats: ViewStats | null = null;
  try {
    const tiff = await opened!;
    const page = tiff.pages[message.page];
    if (page && !page.info.unsupported) {
      const view = viewOf(page, message.bands);
      if (isAdjustable(page.info, view.bands)) {
        const colours = view.samples.slice(0, view.colors);
        await ensureStats(tiff, message.page, colours);
        const channels = colours.map((s) => page.sampleStats.get(s)!);
        const lo = Math.min(...channels.map((c) => c.min));
        const hi = Math.max(...channels.map((c) => c.max));
        const joint = view.joint ? viewStats(page, view)![0] : null;
        const plain = ({ min, max, p02, p98 }: { min: number; max: number; p02: number; p98: number }) => ({ min, max, p02, p98 });
        stats = {
          channels: channels.map(plain),
          joint: joint && plain(joint),
          lo,
          hi,
          bins: histograms(channels, lo, hi, HISTOGRAM_BINS),
        };
      }
    }
  } catch {
    // No statistics: the viewer shows no histogram.
  }
  post({ type: 'stats', reqId: message.reqId, page: message.page, bands: message.bands, stats });
}

// ---------------------------------------------------------------------------
// Whole texts of text tags
// ---------------------------------------------------------------------------

async function handleText(message: Extract<MainToWorker, { type: 'text' }>): Promise<void> {
  let text: string | null = null;
  try {
    const tiff = await opened!;
    const page = tiff.pages[message.page];
    text = (page && (await readTextTag(page.textImage ?? page.images[0], message.tag))?.slice(0, MAX_TEXT_LENGTH)) ?? null;
  } catch {
    // Null: the viewer says the text could not be read.
  }
  post({ type: 'text', reqId: message.reqId, text });
}

// ---------------------------------------------------------------------------

function onMessage(message: MainToWorker): void {
  switch (message.type) {
    case 'open': {
      setJpeg2000Wasm(() => wasm.get('openjpeg'));
      setJpegXlWasm(() => wasm.get('libjxl'));
      script = message.script;
      setThreads(message.threads);
      source = new MessageSource(message.fileSize, requestBytes);
      opened = openTiff(source, message.fileName);
      opened.then(
        (tiff) => post({ type: 'opened', info: tiff.info }),
        (error) => post({ type: 'openError', message: errorMessage(error) }),
      );
      break;
    }
    case 'wasm':
      wasm.answer(message.name, message.data, message.message);
      break;
    case 'readResult':
      pendingReads.get(message.id)?.resolve(message.data);
      pendingReads.delete(message.id);
      break;
    case 'readError':
      pendingReads.get(message.id)?.reject(new Error(message.message));
      pendingReads.delete(message.id);
      break;
    case 'tiles':
      setWanted(message);
      break;
    case 'pixel':
      void handlePixel(message);
      break;
    case 'stats':
      void handleStats(message);
      break;
    case 'text':
      void handleText(message);
      break;
    case 'threads':
      setThreads(message.count);
      break;
    case 'trim':
      trim();
      break;
  }
}

if (isDecoderThread()) {
  serveDecoding();
} else {
  scope.onmessage = (event) => onMessage(event.data);
}
