/**
 * Message types exchanged between the extension host, the webview UI and the
 * decoder worker that runs inside the webview.
 *
 *   extension host  <-- postMessage -->  webview (main.ts)  <-- postMessage -->  worker.ts
 *
 * The worker never touches the file directly: it asks for byte ranges, the
 * webview relays the request to the extension host, which reads the file.
 */
import type { ColormapName } from './colormaps';
import type { Projection } from './projections';
import type { TextKind } from './xml';

export interface ByteRange {
  offset: number;
  length: number;
}

/** [x0, y0, x1, y1] in pixels, x1/y1 exclusive. */
export type PixelWindow = [number, number, number, number];

/** How sample values are mapped to brightness: from their statistics, the data type's range, or a range of the user's. */
export type ToneMode = 'minmax' | 'percentile' | 'full' | 'custom';

/** A channel shown in a colour of its own, added to the others' (as fluorescence images are shown). */
export interface ChannelSpec {
  sample: number;
  /** Its colour at full brightness: red, green and blue, 0 to 255. */
  color: [number, number, number];
  /** The values shown from black to its full colour; null: by the contrast mode, from its statistics. */
  range: [number, number] | null;
}

/** How a page is shown. */
export interface DisplaySpec {
  /**
   * The samples shown: [] for the page's own colours, [band] for one band (in
   * grey or a colour map), [red, green, blue] for a colour composite.
   */
  bands: number[];
  /** Channels shown each in its colour, added together, instead of `bands` (only those shown: maybe none). */
  channels?: ChannelSpec[];
  tone: ToneMode;
  /** The values shown as black and white (the ends of the colour map) when `tone` is 'custom'. */
  range: [number, number] | null;
  /** Colour map of single-band views. */
  colormap: ColormapName;
}

/** Settings of the extension (`tiffBigtiff.*`) that the viewer uses. */
export interface ViewerSettings {
  /** Contrast of images with more than 8 bits per sample, signed or floating point. */
  defaultContrast: 'minmax' | 'percentile' | 'full';
  /** Colour map of single-band images of the same kind. */
  defaultColormap: ColormapName;
  /** Whether tiles are decoded on several processor cores at once. */
  parallelDecoding: boolean;
}

/** Commands of the editor's context menu and command palette, run by the webview. */
export type ViewerCommand = 'copyValue' | 'copyPosition' | 'copyMapCoordinates' | 'copyLatLon' | 'exportView' | 'openMetadata';

/** A text for the extension host to open in an editor, in the language of that id. */
export interface TextToOpen {
  label: string;
  text: string;
  language: 'xml' | 'html' | 'plaintext';
}

/**
 * Downsampled regions of up to this many source pixels are averaged (box
 * filter), which reads every tile in them; larger ones are sampled (nearest
 * pixel), which reads only the tiles that hold sample points.
 */
export const AVERAGE_LIMIT = 96 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Extension host <-> webview
// ---------------------------------------------------------------------------

export type HostToWebview =
  | { type: 'init'; fileName: string; fileSize: number; settings: ViewerSettings; panelId: string }
  | { type: 'readResult'; id: number; data: Uint8Array[] }
  | { type: 'readError'; id: number; message: string }
  | { type: 'reload'; fileSize: number }
  /** The editor was hidden (another tab in front) or shown again. */
  | { type: 'visibility'; visible: boolean }
  | { type: 'settings'; settings: ViewerSettings }
  | { type: 'command'; command: ViewerCommand };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'read'; id: number; ranges: ByteRange[] }
  /** Text for the clipboard. */
  | { type: 'copy'; text: string }
  /** A PNG image of the view, to save; `worldFile` georeferences it (an ESRI world file). */
  | { type: 'export'; data: Uint8Array; name: string; worldFile?: string }
  /** A message for the user (e.g. why a command did nothing). */
  | { type: 'notice'; message: string }
  /** Texts of the file to open in an editor: one at once, or one the user picks. */
  | { type: 'openText'; items: TextToOpen[] };

// ---------------------------------------------------------------------------
// Webview <-> worker
// ---------------------------------------------------------------------------

export interface LevelInfo {
  /** IFD index inside the file. */
  ifd: number;
  width: number;
  height: number;
  /** Size of a tile, or width × rows per strip. */
  tileWidth: number;
  tileHeight: number;
  /** How much smaller than full resolution it is, where its size does not say (Philips TIFF's levels are padded to whole tiles). */
  downsample?: number;
}

/** How the samples of a page make colours. */
export type ColorModel = 'gray' | 'rgb' | 'palette' | 'cmyk' | 'ycbcr' | 'lab';

/** A geodetic datum: its ellipsoid and prime meridian, and how it converts to WGS 84. */
export interface Datum {
  /** Its name, e.g. "VN-2000". */
  name: string;
  /** Semi-major axis (metres) and flattening of its ellipsoid (0 for a sphere). */
  a: number;
  f: number;
  /** Longitude of its prime meridian, degrees east of Greenwich. */
  pm: number;
  /**
   * Helmert transformation to WGS 84 (3 or 7 values: metres, arc-seconds, ppm;
   * position vector convention); [] when the datum is WGS 84 or within a few metres
   * of it, null when no conversion is known.
   */
  toWgs84: number[] | null;
  /** Accuracy of that transformation in metres, when known. */
  accuracy?: number;
}

/** How map coordinates convert to latitude and longitude, when they can. */
export type LatLonConversion =
  /** Map coordinates are longitude and latitude, in units of `unit` degrees. */
  | { kind: 'geographic'; unit: number; datum: Datum | null }
  | { kind: 'webMercator' }
  /** Projected coordinates, in units of `unit` metres. */
  | { kind: 'projected'; projection: Projection; unit: number; datum: Datum };

/** Georeferencing of a page (GeoTIFF). */
export interface GeoInfo {
  /**
   * Map coordinates of an image position (x, y), in pixels from the top left
   * corner of the image: X = t[0] + t[1] x + t[2] y, Y = t[3] + t[4] x + t[5] y.
   */
  transform: [number, number, number, number, number, number];
  /** Coordinate reference system, e.g. "EPSG:32648", or '' when not given as a code. */
  crs: string;
  /** Its name as the file gives it (GeoTIFF citation), if any. */
  crsName: string;
  /** Unit of the map coordinates. */
  units: 'degree' | 'metre' | 'foot' | 'US survey foot' | '';
  latLon: LatLonConversion | null;
}

export interface PageInfo {
  /** IFD index inside the file. */
  ifd: number;
  /** What the page is, when the file says (e.g. the label of a slide scan). */
  name?: string;
  width: number;
  height: number;
  samplesPerPixel: number;
  bitsPerSample: number[];
  /** 1: unsigned integer, 2: signed integer, 3: floating point. */
  sampleFormatCode: number;
  sampleFormat: string;
  photometric: string;
  colorModel: ColorModel;
  /** Index of the alpha sample, if any. */
  alphaSample: number | null;
  compression: string;
  planar: string;
  layout: string;
  hasAlpha: boolean;
  noData: number | null;
  /** Whether the page has a transparency mask (GDAL's internal mask), which makes the pixels it masks transparent. */
  masked?: boolean;
  /** Full resolution first, then reduced-resolution overviews (largest first). */
  levels: LevelInfo[];
  /** Whether downsampling averages pixels (up to AVERAGE_LIMIT); palette indices cannot be averaged. */
  averaged: boolean;
  /** Label of each sample, e.g. R, G, B, A, or its name in GDAL's metadata. */
  sampleLabels: string[];
  /** What GDAL's metadata (tag 42112) says of each sample, by sample index ({} where it says nothing). */
  bands: BandInfo[];
  /** GDAL's metadata items of the image as a whole, as [name, value] (prefixed by their domain, if any). */
  gdalItems: [string, string][];
  geo: GeoInfo | null;
  /** Text tags (description, XMP, GDAL metadata, …), in the order the info panel shows them. */
  texts: TextTagInfo[];
  /** Human readable list of other tags for the info panel. */
  tags: [string, string][];
  /** Decoding problem detected up front (e.g. unsupported compression). */
  unsupported?: string;
  /** Where it is in a hyperstack (an OME-TIFF image, ImageJ's): the series (of FileInfo.stack), its Z section and its time point. */
  plane?: { series: number; z: number; t: number };
  /** The label of the plane, or of each of its channels on a line of its own (ImageJ's), where given. */
  planeLabel?: string;
  /** The size of a pixel, in metres, where the file gives it (OME-TIFF, ImageJ, Philips TIFF). */
  pixelSize?: { x: number; y: number };
  /** Whether its samples are best shown as channels, each in its colour (the file's metadata says they are channels). */
  preferChannels?: boolean;
}

/** What the file's metadata (GDAL's, OME's, ImageJ's) says of a sample (a band, a channel). */
export interface BandInfo {
  /** Its name (GDAL's band description, OME's channel name). */
  name?: string;
  /** Its colour, as a channel (OME's; the end of ImageJ's LUT). */
  color?: [number, number, number];
  /** The range of its values shown from black to its colour, as a channel (ImageJ's display range). */
  range?: [number, number];
  /** What its values measure is value × scale + offset, in `unit`. */
  scale?: number;
  offset?: number;
  unit?: string;
  /** Its other items, as [name, value], but statistics, which the viewer works out. */
  items?: [string, string][];
}

/** A text tag of a page; its whole text is asked of the worker when needed (MainToWorker 'text'). */
export interface TextTagInfo {
  tag: number;
  label: string;
  kind: TextKind;
  /** The name of its root element, if it is markup. */
  root?: string;
  /** Its length in characters (UTF-16 code units). */
  length: number;
  /** Its start: the whole text if it is short. */
  preview: string;
}

export interface FileInfo {
  bigTiff: boolean;
  littleEndian: boolean;
  fileSize: number;
  ifdCount: number;
  pages: PageInfo[];
  /** The hyperstacks of an OME-TIFF, of ImageJ's TIFF or the images of a Leica slide, as their metadata says. */
  stack?: StackInfo;
  /** What a whole-slide image's metadata says of the slide, for the info panel (Philips TIFF). */
  slide?: { format: string; items: [string, string][] };
}

/**
 * The hyperstacks (series) of a file, as OME-XML, ImageJ's description or Leica's XML says,
 * each shown as pages: one per Z section and time point, with its channels.
 */
export interface StackInfo {
  format: 'OME-TIFF' | 'ImageJ' | 'Leica SCN';
  series: SeriesInfo[];
  /** Why some images are not shown as series, if so (their planes are in other files, or do not match), or how they are read. */
  note?: string;
  /** What else the metadata says of the file, for the info panel (ImageJ's display mode and properties). */
  items?: [string, string][];
}

export interface SeriesInfo {
  /** Its name ('' where the file gives none). */
  name: string;
  /** The page of Z section z and time point t is firstPage + t × sizeZ + z. */
  firstPage: number;
  sizeX: number;
  sizeY: number;
  /** Channels (an RGB one counts once). */
  sizeC: number;
  sizeZ: number;
  sizeT: number;
  /** The order of its planes in the file, fastest first (e.g. XYCZT). */
  dimensionOrder: string;
  /** The type of its values, as the metadata names it (OME's PixelType). */
  pixelType?: string;
  /** Distance between Z sections, in metres, where given. */
  zStep?: number;
  /** Time between time points, in seconds, where given. */
  timeStep?: number;
  /** The channels' names ('' where not given). */
  channels: string[];
  acquired?: string;
  /** What else the metadata says of it, for the info panel (Leica's objective, illumination, position, …). */
  items?: [string, string][];
}

/** One display tile: `window` (full-resolution pixels) rendered at outWidth × outHeight. */
export interface TileSpec {
  id: string;
  window: PixelWindow;
  outWidth: number;
  outHeight: number;
}

/** Statistics of the values of one sample (or of several, pooled), from an overview of the page. */
export interface ChannelStats {
  min: number;
  max: number;
  /** 2nd and 98th percentiles. */
  p02: number;
  p98: number;
}

/** Statistics of the samples a view shows, for the contrast stretch and the histogram. */
export interface ViewStats {
  /** One per colour sample shown. */
  channels: ChannelStats[];
  /** The three samples of an RGB page pooled: their common stretch. */
  joint: ChannelStats | null;
  /** Histograms of the channels, of equal bins from `lo` to `hi`. */
  lo: number;
  hi: number;
  bins: number[][];
}

/** Decoders built for WebAssembly, loaded when a file needs them: OpenJPEG (JPEG 2000) and libjxl (JPEG XL). */
export type WasmName = 'openjpeg' | 'libjxl';

/** What each of them decodes, for messages. */
export const WASM_FORMATS: Record<WasmName, string> = { openjpeg: 'JPEG 2000', libjxl: 'JPEG XL' };

export type MainToWorker =
  /**
   * `script` is the worker's own script, which its decoder threads run; `threads`
   * is how many to use (0: decode on the worker alone).
   */
  | { type: 'open'; fileSize: number; script: Blob; threads: number; fileName: string }
  /** Decoding on several cores was turned on or off: the decoder threads to use from now on. */
  | { type: 'threads'; count: number }
  | { type: 'readResult'; id: number; data: ArrayBuffer[] }
  /** A decoder's WebAssembly, or why it could not be loaded. */
  | { type: 'wasm'; name: WasmName; data: ArrayBuffer | null; message?: string }
  | { type: 'readError'; id: number; message: string }
  | {
      /**
       * The display tiles wanted now, most urgent first. Replaces the previous
       * list: tiles no longer listed are abandoned. `generation` changes when
       * the page or the display changes, which invalidates everything rendered before.
       */
      type: 'tiles';
      generation: number;
      page: number;
      display: DisplaySpec;
      tiles: TileSpec[];
    }
  | { type: 'pixel'; reqId: number; page: number; x: number; y: number }
  | { type: 'stats'; reqId: number; page: number; bands: number[] }
  /** The whole text of a text tag of a page (up to MAX_TEXT_LENGTH). */
  | { type: 'text'; reqId: number; page: number; tag: number }
  /** The viewer is hidden: stop rendering and drop decoded data. */
  | { type: 'trim' };

export type WorkerToMain =
  | { type: 'read'; id: number; ranges: ByteRange[] }
  /**
   * Asks for a decoder's WebAssembly, the first time a file needs it. The page
   * fetches it: VS Code serves webview resources through a service worker,
   * which does not answer the decoder worker's own requests.
   */
  | { type: 'wasm'; name: WasmName }
  | { type: 'opened'; info: FileInfo }
  | { type: 'openError'; message: string }
  | { type: 'progress'; generation: number; id: string; done: number; total: number }
  | {
      type: 'tile';
      generation: number;
      id: string;
      width: number;
      height: number;
      rgba: ArrayBuffer;
      /** False for a partial result (rows not decoded yet are transparent). */
      final: boolean;
    }
  | { type: 'tileError'; generation: number; id: string; message: string }
  /** `masked`: the page's transparency mask masks the pixel. */
  | { type: 'pixel'; reqId: number; x: number; y: number; values: number[] | null; masked?: boolean }
  /** Null when the view has no contrast to adjust (e.g. a palette image) or cannot be read. */
  | { type: 'stats'; reqId: number; page: number; bands: number[]; stats: ViewStats | null }
  /** Null if the tag could not be read. */
  | { type: 'text'; reqId: number; text: string | null };

/** Texts longer than this many characters are cut when the viewer shows or opens them. */
export const MAX_TEXT_LENGTH = 16 * 1024 * 1024;
