import { addDecoder, BaseDecoder, fromArrayBuffer, GeoTIFF, getDecoder, type GeoTIFFImage } from 'geotiff';
// Not exported from the package entry point.
import { getDecoderParameters } from '../../node_modules/geotiff/dist-module/compression/index.js';
import { colormapLut, type ColormapName } from '../shared/colormaps';
import { colorSamples, validBands, viewModel } from '../shared/display';
import {
  AVERAGE_LIMIT,
  type ByteRange,
  type ChannelSpec,
  type ChannelStats,
  type ColorModel,
  type FileInfo,
  type GeoInfo,
  type BandInfo,
  type LatLonConversion,
  type LevelInfo,
  type PageInfo,
  type SeriesInfo,
  type StackInfo,
  type PixelWindow,
  type TextTagInfo,
} from '../shared/protocol';
import { parseXml, rootElementName, textKind, type XmlElement } from '../shared/xml';
import { decodeCcitt } from './ccitt';
import { latLonConversion, type GeoKeys } from './crs';
import { DeflateDecoder } from './deflate';
import { canDecodeJpegScaled, JpegDecoder, usesNativeJpeg } from './jpeg';
import { Jpeg2000Decoder } from './jpeg2000';
import { describeUnsupportedJpegXl, JPEGXL_COMPRESSIONS, JpegXlDecoder } from './jpegxl';
import { isLeica, readLeica, type LeicaMetadata } from './leica';
import { LzmaDecoder } from './lzma';
import { imageJStack, readImageJDescription, readImageJMetadata } from './imagej';
import { isOmeXml, readOme } from './ome';
import { isPhilips, readPhilips, tiffOfJpeg } from './philips';
import { LzwDecoder } from './lzw';
import type { StackImage } from './stack';
import type { MessageSource } from './messageSource';

type Sample = ArrayLike<number> & { [index: number]: number };

const enum Tag {
  NewSubfileType = 254,
  ImageWidth = 256,
  ImageLength = 257,
  BitsPerSample = 258,
  Compression = 259,
  Photometric = 262,
  FillOrder = 266,
  DocumentName = 269,
  ImageDescription = 270,
  Make = 271,
  Model = 272,
  StripOffsets = 273,
  SamplesPerPixel = 277,
  RowsPerStrip = 278,
  StripByteCounts = 279,
  XResolution = 282,
  YResolution = 283,
  PlanarConfiguration = 284,
  PageName = 285,
  T4Options = 292,
  JPEGTables = 347,
  ResolutionUnit = 296,
  Software = 305,
  XMP = 700,
  DateTime = 306,
  Artist = 315,
  HostComputer = 316,
  Predictor = 317,
  ColorMap = 320,
  TileWidth = 322,
  TileLength = 323,
  SubIFDs = 330,
  ExtraSamples = 338,
  SampleFormat = 339,
  Copyright = 33432,
  ModelPixelScale = 33550,
  ModelTiepoint = 33922,
  ModelTransformation = 34264,
  GeoKeyDirectory = 34735,
  GeoDoubleParams = 34736,
  GeoAsciiParams = 34737,
  GdalMetadata = 42112,
  IJMetadataByteCounts = 50838,
  IJMetadata = 50839,
}

const COMPRESSION_NAMES: Record<number, string> = {
  1: 'None',
  2: 'CCITT modified Huffman RLE',
  3: 'CCITT Group 3 fax',
  4: 'CCITT Group 4 fax',
  5: 'LZW',
  6: 'Old-style JPEG',
  7: 'JPEG',
  8: 'Deflate',
  32946: 'Deflate (legacy)',
  32773: 'PackBits',
  33003: 'JPEG 2000 (Aperio YCbCr)',
  33004: 'JPEG 2000 (lossy)',
  33005: 'JPEG 2000 (Aperio RGB)',
  34712: 'JPEG 2000',
  34887: 'LERC',
  34925: 'LZMA',
  50000: 'Zstandard',
  50001: 'WebP',
  50002: 'JPEG XL',
  52546: 'JPEG XL (DNG)',
};
/** JPEG 2000 in its TIFF variants (decoded with OpenJPEG, see jpeg2000.ts). */
const JPEG2000_COMPRESSIONS = new Set([33003, 33004, 33005, 34712]);
const SUPPORTED_COMPRESSIONS = new Set([
  1, 2, 3, 4, 5, 7, 8, 32946, 32773, 34887, 34925, 50000, 50001, ...JPEG2000_COMPRESSIONS, ...JPEGXL_COMPRESSIONS,
]);

const PHOTOMETRIC_NAMES: Record<number, string> = {
  0: 'WhiteIsZero',
  1: 'BlackIsZero',
  2: 'RGB',
  3: 'Palette',
  4: 'Transparency mask',
  5: 'Separated (CMYK)',
  6: 'YCbCr',
  8: 'CIE L*a*b*',
  9: 'ICC L*a*b*',
  10: 'ITU L*a*b*',
  32844: 'LogL',
  32845: 'LogLuv',
  34892: 'Linear raw',
};

const SAMPLE_FORMAT_NAMES: Record<number, string> = {
  1: 'Unsigned integer',
  2: 'Signed integer',
  3: 'Floating point',
  4: 'Undefined',
};

/** Longer text tags are cut in the info panel; the whole text is shown on demand. */
const MAX_TAG_TEXT = 1500;

/**
 * What GDAL's metadata (tag 42112, `<GDALMetadata><Item name="…" sample="…"
 * role="…">value</Item>…`) says of each sample: its name, scale, offset, unit
 * and other items (but statistics, which the viewer works out); and its items
 * of the image as a whole. Items of a sample the page does not have are left out.
 */
function readGdalMetadata(text: string | undefined, spp: number): { bands: BandInfo[]; items: [string, string][] } {
  const bands: BandInfo[] = Array.from({ length: spp }, () => ({}));
  const items: [string, string][] = [];
  const nodes = text ? parseXml(text) : null;
  const root = nodes?.find((node): node is XmlElement => node.type === 'element' && node.name === 'GDALMetadata');
  for (const item of root?.children ?? []) {
    if (item.type !== 'element' || item.name !== 'Item') continue;
    const attribute = (key: string) => item.attributes.find(([name]) => name === key)?.[1];
    const name = attribute('name') ?? '';
    const domain = attribute('domain');
    const value = item.children.map((child) => (child.type === 'text' ? child.text : '')).join('').trim();
    const sample = attribute('sample');
    if (sample === undefined) {
      if (name) items.push([domain ? `${domain}: ${name}` : name, value]);
      continue;
    }
    const band = bands[Number(sample)];
    if (!band || !/^\d+$/.test(sample)) continue;
    // Older GDAL writes no role: the name says it then.
    const role = attribute('role')?.toLowerCase() ?? (domain ? undefined : name.toLowerCase());
    const number = Number(value);
    if (role === 'description') {
      if (value) band.name = value;
    } else if ((role === 'scale' || role === 'offset') && value !== '' && Number.isFinite(number)) {
      band[role] = number;
    } else if (role === 'unittype') {
      if (value) band.unit = value;
    } else if (name && !name.startsWith('STATISTICS_')) {
      (band.items ??= []).push([domain ? `${domain}: ${name}` : name, value]);
    }
  }
  return { bands, items };
}

/** The text tags shown in the info panel, in order. */
const TEXT_TAGS: [Tag, string][] = [
  [Tag.DocumentName, 'Document name'],
  [Tag.PageName, 'Page name'],
  [Tag.ImageDescription, 'Description'],
  [Tag.Make, 'Make'],
  [Tag.Model, 'Model'],
  [Tag.Software, 'Software'],
  [Tag.DateTime, 'Date/time'],
  [Tag.Artist, 'Artist'],
  [Tag.HostComputer, 'Host computer'],
  [Tag.Copyright, 'Copyright'],
  [Tag.XMP, 'XMP'],
  [Tag.GdalMetadata, 'GDAL metadata'],
  [Tag.IJMetadata, 'ImageJ info'],
];

/** Typed arrays use the platform's byte order: little-endian everywhere VS Code runs. */
const PLATFORM_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const LERC = 34887;

let decodersRegistered = false;

/**
 * Adds CCITT fax (compression 2, 3, 4) and JPEG 2000, which geotiff.js does not
 * ship, and replaces its JPEG and Deflate decoders with ones that use the
 * browser's native decoders, and its LZW decoder.
 */
export function registerDecoders(): void {
  if (decodersRegistered) {
    return;
  }
  decodersRegistered = true;

  class CcittDecoder extends BaseDecoder {
    decodeBlock(buffer: ArrayBufferLike): ArrayBufferLike {
      const p = this.parameters as unknown as {
        compression: 2 | 3 | 4;
        tileWidth: number;
        tileHeight: number;
        t4Options: number;
        fillOrder: number;
      };
      return decodeCcitt(new Uint8Array(buffer), {
        compression: p.compression,
        width: p.tileWidth,
        height: p.tileHeight,
        t4Options: p.t4Options,
        fillOrder: p.fillOrder,
      }).buffer;
    }
  }

  for (const compression of [2, 3, 4] as const) {
    addDecoder(
      compression,
      async () => CcittDecoder,
      async (fd) => {
        const value = async (id: number) => (fd.hasTag(id) ? fd.loadValue(id) : undefined);
        const imageWidth = Number(await value(Tag.ImageWidth));
        const imageLength = Number(await value(Tag.ImageLength));
        const tiled = fd.hasTag(Tag.TileWidth);
        const rows = tiled
          ? Number(await value(Tag.TileLength))
          : Math.min(Number((await value(Tag.RowsPerStrip)) ?? imageLength), imageLength);
        return {
          tileWidth: tiled ? Number(await value(Tag.TileWidth)) : imageWidth,
          tileHeight: rows,
          planarConfiguration: 1,
          bitsPerSample: [1],
          predictor: 1,
          compression,
          t4Options: Number((await value(Tag.T4Options)) ?? 0),
          fillOrder: Number((await value(Tag.FillOrder)) ?? 1),
        } as never;
      },
      false,
    );
  }

  // JPEG 2000 and JPEG XL: decoders told the size and samples of a block.
  const blockDecoders = [
    ...[...JPEG2000_COMPRESSIONS].map((code) => [code, Jpeg2000Decoder] as const),
    ...[...JPEGXL_COMPRESSIONS].map((code) => [code, JpegXlDecoder] as const),
  ];
  for (const [compression, decoder] of blockDecoders) {
    addDecoder(
      compression,
      async () => decoder as never,
      async (fd) => {
        const value = async (id: number) => (fd.hasTag(id) ? fd.loadValue(id) : undefined);
        const tiled = fd.hasTag(Tag.TileWidth);
        const imageLength = Number(await value(Tag.ImageLength));
        return {
          tileWidth: Number(await value(tiled ? Tag.TileWidth : Tag.ImageWidth)),
          tileHeight: tiled
            ? Number(await value(Tag.TileLength))
            : Math.min(Number((await value(Tag.RowsPerStrip)) ?? imageLength), imageLength),
          planarConfiguration: Number((await value(Tag.PlanarConfiguration)) ?? 1),
          bitsPerSample: toArray(await value(Tag.BitsPerSample)),
          predictor: 1,
          samplesPerPixel: Number((await value(Tag.SamplesPerPixel)) ?? 1),
          sampleFormat: toArray(await value(Tag.SampleFormat))[0] ?? 1,
          photometric: Number((await value(Tag.Photometric)) ?? 2),
          compression,
        } as never;
      },
      false,
    );
  }

  // Deflate: natively, as a rule (see deflate.ts).
  addDecoder([8, 32946], async () => DeflateDecoder as never, undefined, false);

  // LZW (geotiff.js' decoder fails on streams that fill the code table, see lzw.ts)
  // and LZMA (see lzma.ts): decoders told the size of a whole block.
  for (const [compression, decoder] of [
    [5, LzwDecoder],
    [34925, LzmaDecoder],
  ] as const) {
    addDecoder(
      compression,
      async () => decoder as never,
      async (fd) => {
        const value = async (id: number) => (fd.hasTag(id) ? fd.loadValue(id) : undefined);
        const tiled = fd.hasTag(Tag.TileWidth);
        const imageLength = Number(await value(Tag.ImageLength));
        return {
          tileWidth: Number(await value(tiled ? Tag.TileWidth : Tag.ImageWidth)),
          // RowsPerStrip may be 2^32 - 1 ("all of them").
          tileHeight: tiled
            ? Number(await value(Tag.TileLength))
            : Math.min(Number((await value(Tag.RowsPerStrip)) ?? imageLength), imageLength),
          planarConfiguration: Number((await value(Tag.PlanarConfiguration)) ?? 1),
          bitsPerSample: toArray(await value(Tag.BitsPerSample)),
          predictor: Number((await value(Tag.Predictor)) ?? 1),
        } as never;
      },
      false,
    );
  }

  addDecoder(
    7,
    async () => JpegDecoder as never,
    async (fd) => {
      const value = async (id: number) => (fd.hasTag(id) ? fd.loadValue(id) : undefined);
      const tiled = fd.hasTag(Tag.TileWidth);
      const imageLength = Number(await value(Tag.ImageLength));
      return {
        tileWidth: Number(await value(tiled ? Tag.TileWidth : Tag.ImageWidth)),
        tileHeight: tiled
          ? Number(await value(Tag.TileLength))
          : Math.min(Number((await value(Tag.RowsPerStrip)) ?? imageLength), imageLength),
        planarConfiguration: Number((await value(Tag.PlanarConfiguration)) ?? 1),
        bitsPerSample: toArray(await value(Tag.BitsPerSample)),
        predictor: 1,
        samplesPerPixel: Number((await value(Tag.SamplesPerPixel)) ?? 1),
        photometric: Number((await value(Tag.Photometric)) ?? 2),
        JPEGTables: await value(Tag.JPEGTables),
      } as never;
    },
    false,
  );
}

type ColorKind = ColorModel;

/** Statistics of one sample, with its values (finite, not NoData) from an overview, sorted. */
export interface SampleStats extends ChannelStats {
  sorted: Float32Array;
}

/** Everything the worker needs to decode and colourise one page (not sent to the UI). */
export interface Page {
  info: PageInfo;
  images: GeoTIFFImage[];
  kind: ColorKind;
  whiteIsZero: boolean;
  /** Sample indices read for display, in order (colour samples, then alpha if any). */
  samples: number[];
  alphaAssociated: boolean;
  bits: number;
  format: number;
  colorMap?: ArrayLike<number>;
  /** Statistics of the samples, by sample index, computed when a view needs them. */
  sampleStats: Map<number, SampleStats>;
  /** The three samples of an RGB page pooled. */
  jointStats?: SampleStats;
  /** Samples read whole at a reduced size, for pages without small pyramid levels (see overviewSize). */
  overview?: Overview;
  /** Tiles can be decoded at a reduced size (JPEG, JPEG 2000), which makes views of the whole page cheap. */
  scalable: boolean;
  /**
   * NoData as decoded samples hold it: cast to the sample type, as GDAL does, so
   * that float32 data tagged "-3.4028235e+38" (float32's minimum, written short) matches.
   */
  noDataSample: number | null;
  /** NoData as region results hold it: they are float32, unless 8- or 16-bit unsigned. */
  noDataValue: number | null;
  /**
   * The page's transparency mask (NewSubfileType 4, as GDAL writes them), full
   * size first, then its reduced levels. Pixels it masks (0) are read as NaN in
   * every sample: transparent, and left out of averages and statistics.
   */
  mask?: GeoTIFFImage[];
  /**
   * Where each sample is read from, for a page made of other pages' samples (the
   * channels of a plane of an OME-TIFF, each in its own IFD): a page and its sample.
   * `images` are then the first one's levels that all of them have.
   */
  planes?: { page: Page; sample: number }[];
  /** The image whose text tags the page shows (OME-XML is in the first IFD only); its first otherwise. */
  textImage?: GeoTIFFImage;
  /**
   * How much smaller than full resolution each of `images` is, where their sizes
   * do not say (Philips TIFF pads each level to whole tiles); otherwise their sizes do.
   */
  downsamples?: number[];
}

export interface OpenedTiff {
  tiff: GeoTIFF;
  info: FileInfo;
  pages: Page[];
}

async function tagValue(image: GeoTIFFImage, id: number): Promise<unknown> {
  const fd = image.getFileDirectory();
  if (!fd.hasTag(id)) {
    return undefined;
  }
  try {
    return await fd.loadValue(id);
  } catch {
    return undefined;
  }
}

/**
 * The text of a text tag, trimmed: ASCII (read as UTF-8, which is what writers
 * of non-ASCII text use), or UTF-8 bytes, as XMP is stored; of IJMetadata, its
 * Info. Undefined if the image has no such text.
 */
export async function readTextTag(image: GeoTIFFImage, tag: number): Promise<string | undefined> {
  if (tag === Tag.IJMetadata) {
    return (await readImageJExtras(image))?.info?.trim() || undefined;
  }
  const value = await tagValue(image, tag);
  let text: string | undefined;
  if (typeof value === 'string') {
    text = value;
  } else if (value instanceof Uint8Array || (Array.isArray(value) && value.every((v) => typeof v === 'number'))) {
    text = new TextDecoder().decode(value instanceof Uint8Array ? value : Uint8Array.from(value));
  }
  // NULs end ASCII values, and separate the strings of one with several.
  text = text?.replace(/\0+$/, '').replace(/\0+/g, '\n').trim();
  return text || undefined;
}

/** What ImageJ keeps in an image's IJMetadata tag, if it has one. */
async function readImageJExtras(image: GeoTIFFImage) {
  const data = await tagValue(image, Tag.IJMetadata);
  const counts = toArray(await tagValue(image, Tag.IJMetadataByteCounts));
  if (data === undefined || counts.length === 0) return undefined;
  const bytes = data instanceof Uint8Array ? data : Uint8Array.from(toArray(data));
  return readImageJMetadata(bytes, counts, (image as unknown as { littleEndian: boolean }).littleEndian);
}

function toArray(value: unknown): number[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    return [Number(value)];
  }
  return Array.from(value as ArrayLike<number>, Number);
}

function formatRational(value: unknown): string {
  const parts = toArray(value);
  if (parts.length >= 2 && parts[1]) {
    return String(Math.round((parts[0] / parts[1]) * 1000) / 1000);
  }
  return parts.length ? String(parts[0]) : '';
}

/** Opens a TIFF file; `fileName` (without its folder) tells the planes of an OME-TIFF in it from those of other files. */
export async function openTiff(source: MessageSource, fileName?: string): Promise<OpenedTiff> {
  registerDecoders();
  const tiff = await GeoTIFF.fromSource(source as never);
  const ifdCount = await tiff.getImageCount();

  const pages: Page[] = [];
  /** Masks that belong to no page: shown as pages if the file holds nothing else. */
  const strayMasks: { image: GeoTIFFImage; ifd: number; reduced: boolean }[] = [];
  let aperio = false;
  let philips = false;
  for (let ifd = 0; ifd < ifdCount; ifd++) {
    const image = await tiff.getImage(ifd);
    const subfileType = Number((await tagValue(image, Tag.NewSubfileType)) ?? 0);
    const description = await tagValue(image, Tag.ImageDescription);
    if (ifd === 0) {
      aperio = typeof description === 'string' && description.startsWith('Aperio');
      philips = isPhilips(await readTextTag(image, Tag.Software), typeof description === 'string' ? description : undefined);
    } else if ((aperio || philips) && pages.length) {
      // A whole-slide image: its pyramid levels are the other tiled images (Aperio's
      // SVS: not marked as reduced; Philips': marked, but of any shape, as they are
      // padded to whole tiles); the thumbnail, label and macro images are stripped
      // (and Philips marks them as reduced too).
      if (image.isTiled && isReducedVersion(pages[0].images[0], image, philips)) {
        pages[0].images.push(image);
      } else {
        const page = await describePage(image, ifd);
        page.info.name = philips ? philipsImageName(description) : ifd === 1 ? 'Thumbnail' : associatedImageName(description);
        pages.push(page);
      }
      continue;
    }
    const reduced = (subfileType & 1) !== 0;
    if ((subfileType & 4) !== 0) {
      if (!attachMask(pages, image, reduced)) {
        strayMasks.push({ image, ifd, reduced });
      }
      continue;
    }
    await addImage(pages, image, ifd, reduced);
  }
  if (pages.length === 0) {
    for (const { image, ifd, reduced } of strayMasks) {
      await addImage(pages, image, ifd, reduced);
    }
  }

  // Pages at once, so that the reads of their SubIFDs and strip tables go
  // together (a stack can have thousands of pages).
  await Promise.all(
    pages.map(async (page) => {
      page.images.push(...(await subIfdLevels(tiff, page)));
      page.images.sort((a, b) => b.getWidth() - a.getWidth());
      page.mask?.sort((a, b) => b.getWidth() - a.getWidth());
      for (const mask of page.mask ?? []) {
        await bitsPerSampleOf(mask); // masks are bilevel, often without the tag
      }
      for (const image of [...page.images, ...(page.mask ?? [])]) {
        await chopStrips(image);
      }
      if (page.mask) {
        page.info.hasAlpha = true;
        page.info.masked = true;
      }
      setLevels(page);
    }),
  );
  const slide = philips ? await philipsSlide(pages) : undefined;

  const stack = await readStack(pages, fileName, source.fileSize);
  const stacked = stack && stackPages(pages, stack);
  const shown = stacked?.pages ?? pages;
  const t = tiff as unknown as { bigTiff: boolean; littleEndian: boolean };
  return {
    tiff,
    pages: shown,
    info: {
      bigTiff: t.bigTiff,
      littleEndian: t.littleEndian,
      fileSize: source.fileSize,
      ifdCount,
      pages: shown.map((p) => p.info),
      ...(stacked && { stack: stacked.info }),
      ...(slide && { slide }),
    },
  };
}

/** What the info panel says of the levels of a page. */
function setLevels(page: Page): void {
  page.info.levels = page.images.map(
    (image, i): LevelInfo => ({
      ifd: -1,
      width: image.getWidth(),
      height: image.getHeight(),
      tileWidth: image.getTileWidth(),
      tileHeight: image.getTileHeight(),
      ...(page.downsamples && { downsample: page.downsamples[i] }),
    }),
  );
  page.info.levels[0].ifd = page.info.ifd;
}

/** The samples of a pixel of a block never written, where they are not zero (white, as decoded: see decodeTile). */
const blankPixels = new WeakMap<GeoTIFFImage, number[]>();

/**
 * Reads a Philips slide's XML (see philips.ts): the scale of each pyramid level
 * of its first page, from their pixel spacings, and so the size of the area all
 * levels cover (without the padding of level 0's tiles where another level has
 * less); the size of a pixel; tiles not written are white; the label and macro
 * images the XML holds become pages, unless IFDs hold them. What the info panel
 * shows of the slide.
 */
async function philipsSlide(pages: Page[]): Promise<FileInfo['slide']> {
  const [page] = pages;
  const xml = await readTextTag(page.images[0], Tag.ImageDescription);
  const metadata = xml === undefined ? undefined : readPhilips(xml);
  if (!metadata) return undefined;
  const { images } = page;
  if (metadata.downsamples.length >= images.length) {
    const downsamples = metadata.downsamples.slice(0, images.length);
    const cover = (size: (image: GeoTIFFImage) => number) =>
      Math.min(size(images[0]), Math.round(Math.min(...images.map((image, i) => size(image) * downsamples[i]))));
    page.downsamples = downsamples;
    page.info.width = cover((image) => image.getWidth());
    page.info.height = cover((image) => image.getHeight());
    setLevels(page);
  }
  if (metadata.pixelSize) page.info.pixelSize = metadata.pixelSize;
  // White, in the samples tiles decode to (YCbCr unless the browser's JPEG decoder converts them).
  const white = page.kind === 'rgb' ? [255, 255, 255] : page.kind === 'ycbcr' ? [255, 128, 128] : undefined;
  if (white && page.format === 1 && page.bits === 8 && page.info.samplesPerPixel === 3) {
    for (const image of images) blankPixels.set(image, white);
  }
  for (const { name, jpeg } of metadata.images) {
    const buffer = pages.some((p) => p.info.name === name) ? undefined : tiffOfJpeg(jpeg);
    if (!buffer) continue;
    try {
      const associated = await describePage(await (await fromArrayBuffer(buffer)).getImage(0), -1);
      associated.info.name = name;
      setLevels(associated);
      pages.push(associated);
    } catch {
      // Not a JPEG that makes an image: left out.
    }
  }
  return { format: 'Philips TIFF', items: metadata.items };
}

/** The value of a rational tag, if it has one. */
function rational(value: unknown): number | undefined {
  const [numerator, denominator] = toArray(value);
  return numerator !== undefined && denominator ? numerator / denominator : numerator;
}

/** What a file's metadata says of its hyperstacks (OME-XML, or ImageJ's description), and the pages their planes can be. */
interface Stack {
  format: StackInfo['format'];
  images: StackImage[];
  /** The page of IFD 0, whose description the metadata is. */
  first: Page;
  /** The page of each plane's IFD (ImageJ: of each image). */
  planes: Map<number, Page>;
  note?: string;
  items?: [string, string][];
}

/** The hyperstacks of a file, in the description of its first IFD; undefined if it has none. */
async function readStack(pages: Page[], fileName: string | undefined, fileSize: number): Promise<Stack | undefined> {
  const first = pages.find((page) => page.info.ifd === 0);
  const description = first && (await readTextTag(first.images[0], Tag.ImageDescription));
  if (!first || !description) {
    return undefined;
  }
  const planes = new Map(pages.map((page) => [page.info.ifd, page]));
  if (isOmeXml(description)) {
    const metadata = readOme(description, fileName);
    return (
      metadata && {
        format: 'OME-TIFF',
        images: metadata.images,
        first,
        planes,
        ...(metadata.elsewhere && {
          note: 'Some planes are in other files (a multi-file OME-TIFF), which are not read: the images they belong to are shown as the pages of this file.',
        }),
      }
    );
  }
  if (isLeica(description)) {
    const metadata = readLeica(description);
    return metadata && leicaStack(pages, first, planes, metadata);
  }
  const values = readImageJDescription(description);
  if (!values) {
    return undefined;
  }
  const image = first.images[0];
  const extras = (await readImageJExtras(image)) ?? {};
  const stack = imageJStack(values, extras, {
    samplesPerPixel: first.info.samplesPerPixel,
    rgb: first.kind === 'rgb' && first.bits === 8,
    width: first.info.width,
    height: first.info.height,
    resolution: { x: rational(await tagValue(image, Tag.XResolution)), y: rational(await tagValue(image, Tag.YResolution)) },
  });
  if (!stack) {
    return undefined;
  }
  const mode = values.get('mode');
  const items: [string, string][] = [...(mode ? [['Mode', mode] as [string, string]] : []), ...(extras.properties ?? [])];
  let note: string | undefined;
  const count = stack.ifds.length;
  if (count > 1 && pages.length === 1 && first.images.length === 1) {
    // ImageJ writes stacks of more than 4 GB with an IFD for the first image only.
    const virtual = await virtualPlanes(first, count, fileSize);
    if (virtual) {
      virtual.forEach((page, k) => planes.set(k + 1, page));
      note = 'Only the first image has an IFD (as ImageJ writes stacks of more than 4 GB): the others are read from where each one before ends.';
    }
  }
  return { format: 'ImageJ', images: [stack], first, planes, ...(note && { note }), ...(items.length && { items }) };
}

/**
 * A Leica slide's images (see leica.ts): the IFDs of each plane's reduced
 * resolutions become its pyramid levels (and no longer pages of their own),
 * where they are smaller versions of it.
 */
function leicaStack(pages: Page[], first: Page, planes: Map<number, Page>, metadata: LeicaMetadata): Stack {
  for (const image of metadata.images) {
    image.ifds.forEach((ifd, p) => {
      const page = planes.get(ifd);
      if (!page || page.images.length !== 1) return;
      for (const levelIfd of image.levels[p]) {
        const level = planes.get(levelIfd);
        if (!level || level === page || level.images.length !== 1 || !isReducedVersion(page.images[0], level.images[0], true)) continue;
        page.images.push(level.images[0]);
        planes.delete(levelIfd);
        pages.splice(pages.indexOf(level), 1);
      }
      page.images.sort((a, b) => b.getWidth() - a.getWidth());
      setLevels(page);
    });
  }
  return { format: 'Leica SCN', images: metadata.images, first, planes, ...(metadata.items.length && { items: metadata.items }) };
}

/**
 * The images of a stack after its first, where only the first has an IFD (as
 * ImageJ writes stacks over 4 GB): each is stored as the first is, right after
 * the one before. Undefined unless the first is uncompressed, in strips stored
 * one after another, and the others end within the file.
 */
async function virtualPlanes(page: Page, count: number, fileSize: number): Promise<Page[] | undefined> {
  const image = page.images[0];
  if (image.isTiled || Number((await tagValue(image, Tag.Compression)) ?? 1) !== 1) {
    return undefined;
  }
  const offsets = toArray(await tagValue(image, Tag.StripOffsets));
  const counts = toArray(await tagValue(image, Tag.StripByteCounts));
  const { width, height, samplesPerPixel, bitsPerSample } = page.info;
  const planar = image.planarConfiguration === 2;
  const bytes = planar
    ? bitsPerSample.reduce((sum, bits) => sum + Math.ceil((width * bits) / 8) * height, 0)
    : Math.ceil((width * bitsPerSample.reduce((sum, bits) => sum + bits, 0)) / 8) * height;
  const stored = counts.reduce((sum, c) => sum + c, 0);
  if (
    offsets.length === 0 ||
    offsets.length !== counts.length ||
    stored !== bytes ||
    offsets.some((offset, i) => i > 0 && offset !== offsets[i - 1] + counts[i - 1]) ||
    offsets[0] + count * bytes > fileSize ||
    (planar && bitsPerSample.length !== samplesPerPixel)
  ) {
    return undefined;
  }
  // A directory and an image like the first one's, but for where the strips are.
  const fd = image.getFileDirectory() as unknown as {
    constructor: new (...args: unknown[]) => unknown;
    actualizedFields: Map<number, unknown>;
    deferredFields: Map<number, unknown>;
    deferredArrays: Map<number, unknown>;
  };
  const first = image as unknown as {
    constructor: new (...args: unknown[]) => GeoTIFFImage;
    littleEndian: boolean;
    tiles: unknown;
    source: unknown;
  };
  return Array.from({ length: count - 1 }, (_, k): Page => {
    const actualized = new Map(fd.actualizedFields);
    const deferredFields = new Map(fd.deferredFields);
    const deferredArrays = new Map(fd.deferredArrays);
    for (const tag of [Tag.StripOffsets, Tag.StripByteCounts]) {
      deferredFields.delete(tag);
      deferredArrays.delete(tag);
    }
    actualized.set(Tag.StripOffsets, Float64Array.from(offsets, (offset) => offset + (k + 1) * bytes));
    actualized.set(Tag.StripByteCounts, Float64Array.from(counts));
    const directory = new fd.constructor(actualized, deferredFields, deferredArrays, 0);
    const plane = new first.constructor(directory, first.littleEndian, first.tiles !== null, first.source);
    if (choppedImages.has(image)) choppedImages.add(plane);
    return {
      ...page,
      info: { ...page.info, levels: page.info.levels.map((level) => ({ ...level })) },
      images: [plane],
      sampleStats: new Map(),
      jointStats: undefined,
      overview: undefined,
    };
  });
}

/**
 * The pages of a file with hyperstacks (OME-TIFF images, an ImageJ hyperstack):
 * those of each plane (Z section and time point) of each image, with its
 * channels, in order of time, then of Z; then the pages that no image holds. An
 * image whose planes are not all in this file, or do not match, is not shown as
 * such: its IFDs stay pages of their own.
 */
function stackPages(pages: Page[], stack: Stack): { pages: Page[]; info: StackInfo } {
  const used = new Set<Page>();
  const shown: Page[] = [];
  const series: SeriesInfo[] = [];
  let skipped = 0;
  for (const image of stack.images) {
    const planes = image.ifds.map((ifd) => stack.planes.get(ifd));
    if (planes.some((plane) => !plane || used.has(plane)) || !planesMatch(planes as Page[], image)) {
      skipped++;
      continue;
    }
    const index = series.length;
    const name = image.name ?? (stack.format === 'OME-TIFF' ? `Series ${index + 1}` : '');
    series.push({
      name,
      firstPage: shown.length,
      sizeX: image.sizeX,
      sizeY: image.sizeY,
      sizeC: image.channelNames.length,
      sizeZ: image.sizeZ,
      sizeT: image.sizeT,
      dimensionOrder: image.dimensionOrder,
      ...(image.pixelType && { pixelType: image.pixelType }),
      ...(image.physical.z && { zStep: image.physical.z }),
      ...(image.timeStep && { timeStep: image.timeStep }),
      channels: image.channelNames,
      ...(image.acquired && { acquired: image.acquired }),
      ...(image.items?.length && { items: image.items }),
    });
    const { x, y } = image.physical;
    // One contrast for the whole series, from the statistics of the first plane shown, as Z and T change.
    const stats = new Map<number, SampleStats>();
    for (let t = 0; t < image.sizeT; t++) {
      for (let z = 0; z < image.sizeZ; z++) {
        const at = image.sizeC * (z + image.sizeZ * t);
        const channels = planes.slice(at, at + image.sizeC) as Page[];
        channels.forEach((plane) => used.add(plane));
        const page = channels.length === 1 ? withBands(channels[0], image) : channelsPage(channels, image);
        const labels = [...new Set(image.labels?.slice(at, at + image.sizeC).filter((label) => label))];
        Object.assign(page.info, {
          ...(name && { name }),
          plane: { series: index, z, t },
          texts: stack.first.info.texts,
          ...((x || y) && { pixelSize: { x: x ?? y!, y: y ?? x! } }),
          ...(labels.length && { planeLabel: labels.join('\n') }),
        });
        page.textImage = stack.first.images[0];
        page.sampleStats = stats;
        shown.push(page);
      }
    }
  }
  shown.push(...pages.filter((page) => !used.has(page)));
  const note =
    stack.note ??
    (skipped
      ? stack.format === 'ImageJ'
        ? 'The images of the file do not make the hyperstack its description says: they are shown as its pages.'
        : 'Some images do not match the pages of this file: they are shown as its pages.'
      : undefined);
  return {
    pages: shown,
    info: { format: stack.format, series, ...(note && { note }), ...(stack.items && { items: stack.items }) },
  };
}

/** Whether pages can be the planes of an image: its size, the same samples, one each if there are several channels. */
function planesMatch(planes: Page[], image: StackImage): boolean {
  const [first] = planes;
  return planes.every(
    (plane) =>
      plane.info.width === image.sizeX &&
      plane.info.height === image.sizeY &&
      plane.format === first.format &&
      plane.info.bitsPerSample[0] === first.info.bitsPerSample[0] &&
      (image.sizeC === 1 || (plane.info.samplesPerPixel === 1 && plane.info.colorModel === 'gray')),
  );
}

/** The page of a plane that is a Z section of an image on its own, with what the metadata says of its samples. */
function withBands(page: Page, image: StackImage): Page {
  const { info } = page;
  if (image.bands.length === info.samplesPerPixel) {
    info.bands = image.bands.map((band, i) => ({ ...info.bands[i], ...band }));
    // Channels without a name are C1, C2, … as ImageJ calls them.
    const channels = info.samplesPerPixel > 1 && image.channelNames.length === info.samplesPerPixel;
    image.bands.forEach((band, i) => {
      if (band.name || channels) info.sampleLabels[i] = band.name ?? `C${i + 1}`;
    });
    if (info.samplesPerPixel > 1 && image.showChannels) info.preferChannels = true;
  }
  return page;
}

/** A page whose samples are the channels of a plane: the samples of other pages (one each), read together. */
function channelsPage(channels: Page[], image: StackImage): Page {
  const [first] = channels;
  // The pyramid levels that every channel has, of the same size.
  let levels = first.images.length;
  for (const channel of channels) {
    let k = 0;
    while (k < levels && k < channel.images.length && sameSize(channel.images[k], first.images[k])) k++;
    levels = k;
  }
  const bands = channels.map((channel, i) => ({ ...channel.info.bands[0], ...image.bands[i] }));
  const info: PageInfo = {
    ...first.info,
    samplesPerPixel: channels.length,
    bitsPerSample: channels.map((channel) => channel.info.bitsPerSample[0]),
    colorModel: 'gray',
    alphaSample: null,
    hasAlpha: channels.some((channel) => channel.info.hasAlpha),
    masked: channels.some((channel) => channel.info.masked) || undefined,
    levels: first.info.levels.slice(0, levels),
    sampleLabels: bands.map((band, i) => band.name ?? `C${i + 1}`),
    bands,
    gdalItems: [],
    preferChannels: image.showChannels,
    unsupported: channels.find((channel) => channel.info.unsupported)?.info.unsupported,
  };
  if (!info.masked) delete info.masked;
  if (!info.unsupported) delete info.unsupported;
  if (!info.preferChannels) delete info.preferChannels;
  return {
    info,
    images: first.images.slice(0, levels),
    kind: 'gray',
    whiteIsZero: false,
    samples: channels.map((_, i) => i),
    alphaAssociated: false,
    bits: first.bits,
    format: first.format,
    sampleStats: new Map(),
    scalable: channels.every((channel) => channel.scalable),
    noDataSample: first.noDataSample,
    noDataValue: first.noDataValue,
    planes: channels.map((page) => ({ page, sample: 0 })),
  };
}

/**
 * Adds an image of the main IFD chain: as a pyramid level of the last page if it
 * is marked as reduced and is a smaller version of it, else as a page.
 */
async function addImage(pages: Page[], image: GeoTIFFImage, ifd: number, reduced: boolean): Promise<void> {
  const last = pages[pages.length - 1];
  if (reduced && last && isReducedVersion(last.images[0], image, true)) {
    last.images.push(image);
  } else {
    pages.push(await describePage(image, ifd));
  }
}

/**
 * Adds a transparency mask (NewSubfileType 4) to the page it belongs to: a full
 * one to the latest page of its size that has none, a reduced one (5) to the
 * latest page whose mask it is a smaller version of. GDAL writes each mask after
 * the image or pyramid level it masks. Whether a page was found.
 */
function attachMask(pages: Page[], image: GeoTIFFImage, reduced: boolean): boolean {
  for (let i = pages.length - 1; i >= 0; i--) {
    const page = pages[i];
    const full = page.images[0];
    if (reduced ? page.mask && isReducedVersion(page.mask[0], image, true) : !page.mask && sameSize(full, image)) {
      (page.mask ??= []).push(image);
      return true;
    }
  }
  return false;
}

function sameSize(a: GeoTIFFImage, b: GeoTIFFImage): boolean {
  return a.getWidth() === b.getWidth() && a.getHeight() === b.getHeight();
}

/**
 * Reduced-resolution versions of a page stored in its SubIFDs (tag 330), as
 * OME-TIFF and other writers store pyramids, rather than in the main IFD chain.
 */
async function subIfdLevels(tiff: GeoTIFF, page: Page): Promise<GeoTIFFImage[]> {
  const full = page.images[0];
  const offsets = toArray(await tagValue(full, Tag.SubIFDs));
  if (offsets.length === 0) {
    return [];
  }
  const t = tiff as unknown as {
    parser: { parseFileDirectoryAt(offset: number): Promise<unknown> };
    littleEndian: boolean;
    cache: boolean;
    source: unknown;
  };
  const Image = full.constructor as new (fd: unknown, littleEndian: boolean, cache: boolean, source: unknown) => GeoTIFFImage;
  const candidates = await Promise.all(
    offsets.map(async (offset) => {
      try {
        return new Image(await t.parser.parseFileDirectoryAt(offset), t.littleEndian, t.cache, t.source);
      } catch {
        return undefined; // a broken SubIFD is skipped, not fatal
      }
    }),
  );
  const levels: GeoTIFFImage[] = [];
  for (const image of candidates) {
    if (!image) continue;
    // SubIFDs can also hold other things (thumbnails, raw data, masks): keep
    // smaller versions of the same samples, marked as reduced or with the same shape.
    const subfileType = Number((await tagValue(image, Tag.NewSubfileType)) ?? 0);
    const reduced = (subfileType & 1) !== 0;
    if ((subfileType & 4) === 0 && isReducedVersion(full, image, reduced)) {
      levels.push(image);
    }
  }
  return levels;
}

/** Whether `image` can be a reduced-resolution version of `full`: the same samples, smaller, and the same shape. */
function isReducedVersion(full: GeoTIFFImage, image: GeoTIFFImage, anyShape = false): boolean {
  const sameSamples =
    image.getSamplesPerPixel() === full.getSamplesPerPixel() &&
    image.getBitsPerSample(0) === full.getBitsPerSample(0) &&
    image.getSampleFormat(0) === full.getSampleFormat(0);
  // Smaller in one direction at least: the levels of an image one pixel high are one pixel high.
  const smaller =
    image.getWidth() <= full.getWidth() &&
    image.getHeight() <= full.getHeight() &&
    image.getWidth() * image.getHeight() < full.getWidth() * full.getHeight();
  const sameShape =
    Math.abs(image.getWidth() / full.getWidth() - image.getHeight() / full.getHeight()) <
    0.02 + 2 / Math.min(image.getWidth(), image.getHeight());
  return sameSamples && smaller && (anyShape || sameShape);
}

/** "Label" or "Macro": what a Philips slide's stripped image is, as its description starts ("Macro -offset=…"). */
function philipsImageName(description: unknown): string | undefined {
  return typeof description === 'string' ? /^(Label|Macro)\b/i.exec(description)?.[1].replace(/^./, (c) => c.toUpperCase()) : undefined;
}

/** "Label" or "Macro": an Aperio image's description says what it is on its second line ("label 415x422"). */
function associatedImageName(description: unknown): string | undefined {
  const word = typeof description === 'string' ? description.split(/\r?\n/)[1]?.trim().split(/\s+/)[0] : undefined;
  return word && /^[a-z]+$/i.test(word) ? word[0].toUpperCase() + word.slice(1).toLowerCase() : undefined;
}

/** Uncompressed strips larger than this are read in parts (see chopStrips). */
const CHOP_STRIP_BYTES = 1024 * 1024;
/**
 * Smallest size of the parts. Small parts let a zoomed-out view read only the
 * rows it samples; parts in view are contiguous, so they are read together.
 * Reads of this size or more bypass the byte block cache (MessageSource).
 */
const STRIP_PART_BYTES = 16 * 1024;
/** Images whose strips were split: their blocks are raw bytes, cheap to read many at once. */
const choppedImages = new WeakSet<GeoTIFFImage>();

/**
 * Splits large uncompressed strips into strips of a few rows, as libtiff does
 * (STRIPCHOP). Many writers (tifffile, ImageJ) store an uncompressed image as a
 * single strip, which would otherwise be read whole to show any part of it, and
 * reading only the rows that a zoomed-out view samples saves most of the work.
 * Only the loaded directory changes; geotiff.js then reads the parts as strips.
 */
async function chopStrips(image: GeoTIFFImage): Promise<void> {
  const fd = image.getFileDirectory();
  if (!fd.hasTag(Tag.StripOffsets)) {
    return; // tiled
  }
  const compression = Number((await tagValue(image, Tag.Compression)) ?? 1);
  const predictor = Number((await tagValue(image, Tag.Predictor)) ?? 1);
  const spp = image.getSamplesPerPixel();
  const bits = Array.from({ length: spp }, (_, i) => image.getBitsPerSample(i));
  const planar = image.planarConfiguration === 2;
  if (compression !== 1 || predictor !== 1 || (planar && bits.some((b) => b !== bits[0]))) {
    return;
  }
  const width = image.getWidth();
  const height = image.getHeight();
  const rows = image.getTileHeight();
  const rowBytes = Math.ceil((width * (planar ? bits[0] : bits.reduce((sum, b) => sum + b, 0))) / 8);
  if (rows * rowBytes <= CHOP_STRIP_BYTES) {
    return;
  }
  const planes = planar ? spp : 1;
  const stripsPerPlane = Math.ceil(height / rows);
  const offsets = toArray(await tagValue(image, Tag.StripOffsets));
  const counts = toArray(await tagValue(image, Tag.StripByteCounts));
  if (offsets.length < stripsPerPlane * planes || counts.length < stripsPerPlane * planes) {
    return; // malformed: left to fail or work as it did
  }
  let part = Math.min(rows, Math.ceil(STRIP_PART_BYTES / rowBytes));
  while (stripsPerPlane > 1 && rows % part !== 0) {
    part--; // a part must not cross from one strip into the next
  }
  const partsPerPlane = Math.ceil(height / part);
  const partOffsets = new Float64Array(partsPerPlane * planes);
  const partCounts = new Float64Array(partsPerPlane * planes);
  for (let p = 0; p < planes; p++) {
    for (let j = 0; j < partsPerPlane; j++) {
      const y = j * part;
      const strip = p * stripsPerPlane + Math.floor(y / rows);
      const start = (y % rows) * rowBytes;
      partOffsets[p * partsPerPlane + j] = offsets[strip] + start;
      // Truncated strips stay truncated.
      partCounts[p * partsPerPlane + j] = Math.max(0, Math.min(Math.min(part, height - y) * rowBytes, counts[strip] - start));
    }
  }
  const dir = fd as unknown as {
    actualizedFields: Map<number, unknown>;
    deferredFields: Map<number, unknown>;
    deferredArrays: Map<number, unknown>;
  };
  for (const [tag, value] of [
    [Tag.RowsPerStrip, part],
    [Tag.StripOffsets, partOffsets],
    [Tag.StripByteCounts, partCounts],
  ] as const) {
    dir.deferredFields.delete(tag);
    dir.deferredArrays.delete(tag);
    dir.actualizedFields.set(tag, value);
  }
  choppedImages.add(image);
}

/** The bits of each sample of an image. BitsPerSample defaults to 1 (bilevel) when absent: geotiff.js, which requires the tag, is given it then. */
async function bitsPerSampleOf(image: GeoTIFFImage): Promise<number[]> {
  const bitsPerSample = toArray(await tagValue(image, Tag.BitsPerSample));
  if (bitsPerSample.length === 0) {
    bitsPerSample.push(...new Array<number>(image.getSamplesPerPixel()).fill(1));
    (image.getFileDirectory().actualizedFields as Map<number, unknown>).set(Tag.BitsPerSample, Uint16Array.from(bitsPerSample));
  }
  return bitsPerSample;
}

async function describePage(image: GeoTIFFImage, ifd: number): Promise<Page> {
  const spp = image.getSamplesPerPixel();
  const bitsPerSample = await bitsPerSampleOf(image);
  const bits = bitsPerSample[0];
  const format = toArray(await tagValue(image, Tag.SampleFormat))[0] ?? 1;
  const photometric = Number((await tagValue(image, Tag.Photometric)) ?? (spp >= 3 ? 2 : 1));
  const compression = Number((await tagValue(image, Tag.Compression)) ?? 1);
  const planar = Number((await tagValue(image, Tag.PlanarConfiguration)) ?? 1);
  const extraSamples = toArray(await tagValue(image, Tag.ExtraSamples));
  const tiled = image.getFileDirectory().hasTag(Tag.TileWidth);

  let kind: ColorKind;
  let colorSamples: number[];
  let colorMap: ArrayLike<number> | undefined;
  let labels: string[];
  switch (photometric) {
    case 2:
      kind = spp >= 3 ? 'rgb' : 'gray';
      break;
    case 3:
      colorMap = (await tagValue(image, Tag.ColorMap)) as ArrayLike<number> | undefined;
      kind = colorMap ? 'palette' : 'gray';
      break;
    case 5:
      kind = spp >= 4 ? 'cmyk' : 'gray';
      break;
    case 6:
      // The native JPEG decoder and the JPEG 2000 decoder already convert YCbCr to RGB.
      kind =
        spp >= 3 ? ((compression === 7 && usesNativeJpeg(6, spp)) || JPEG2000_COMPRESSIONS.has(compression) ? 'rgb' : 'ycbcr') : 'gray';
      break;
    case 8:
      kind = spp >= 3 ? 'lab' : 'gray';
      break;
    case 0:
    case 1:
    case 4:
      kind = 'gray';
      break;
    default:
      kind = spp >= 3 ? 'rgb' : 'gray';
  }
  switch (kind) {
    case 'rgb':
      colorSamples = [0, 1, 2];
      labels = ['R', 'G', 'B'];
      break;
    case 'cmyk':
      colorSamples = [0, 1, 2, 3];
      labels = ['C', 'M', 'Y', 'K'];
      break;
    case 'ycbcr':
      colorSamples = [0, 1, 2];
      labels = ['Y', 'Cb', 'Cr'];
      break;
    case 'lab':
      colorSamples = [0, 1, 2];
      labels = ['L*', 'a*', 'b*'];
      break;
    case 'palette':
      colorSamples = [0];
      labels = ['Index'];
      break;
    default:
      colorSamples = [0];
      labels = ['Value'];
  }
  const alphaType = extraSamples[0];
  const alphaIndex = colorSamples.length;
  const hasAlpha = (alphaType === 1 || alphaType === 2) && spp > alphaIndex;
  const samples = hasAlpha ? [...colorSamples, alphaIndex] : colorSamples;
  for (let i = labels.length; i < spp; i++) {
    labels.push(i === alphaIndex && hasAlpha ? 'A' : `S${i}`);
  }
  const gdal = readGdalMetadata(await readTextTag(image, Tag.GdalMetadata), spp);
  gdal.bands.forEach((band, i) => {
    if (band.name) labels[i] = band.name;
  });

  const noData = image.getGDALNoData();

  const texts: TextTagInfo[] = [];
  for (const [tag, label] of TEXT_TAGS) {
    const text = await readTextTag(image, tag);
    if (text !== undefined) {
      const kind = textKind(text);
      texts.push({
        tag,
        label,
        kind,
        ...(kind !== 'text' && { root: rootElementName(text) }),
        length: text.length,
        preview: text.length > MAX_TAG_TEXT ? `${text.slice(0, MAX_TAG_TEXT)}…` : text,
      });
    }
  }
  const tags: [string, string][] = [];
  const xRes = await tagValue(image, Tag.XResolution);
  if (xRes !== undefined) {
    const yRes = await tagValue(image, Tag.YResolution);
    const unit = Number((await tagValue(image, Tag.ResolutionUnit)) ?? 2);
    const unitName = unit === 2 ? ' dpi' : unit === 3 ? ' px/cm' : '';
    tags.push(['Resolution', `${formatRational(xRes)} × ${formatRational(yRes ?? xRes)}${unitName}`]);
  }
  const predictor = Number((await tagValue(image, Tag.Predictor)) ?? 1);
  if (predictor !== 1) {
    tags.push(['Predictor', predictor === 2 ? 'Horizontal differencing' : predictor === 3 ? 'Floating point' : String(predictor)]);
  }
  const fd = image.getFileDirectory();
  const geo = await readGeo(image);

  const compressionName = COMPRESSION_NAMES[compression] ?? `Unknown (${compression})`;
  const info: PageInfo = {
    ifd,
    width: image.getWidth(),
    height: image.getHeight(),
    samplesPerPixel: spp,
    bitsPerSample,
    sampleFormatCode: format,
    sampleFormat: SAMPLE_FORMAT_NAMES[format] ?? String(format),
    photometric: PHOTOMETRIC_NAMES[photometric] ?? `Unknown (${photometric})`,
    colorModel: kind,
    alphaSample: hasAlpha ? alphaIndex : null,
    compression: compressionName,
    planar: planar === 2 ? 'Separate planes' : 'Contiguous (chunky)',
    layout: tiled
      ? `Tiles ${image.getTileWidth()} × ${image.getTileHeight()}`
      : `Strips of ${image.getTileHeight()} row${image.getTileHeight() === 1 ? '' : 's'}`,
    hasAlpha: hasAlpha || noData !== null || format === 3,
    noData,
    levels: [],
    averaged: kind !== 'palette',
    sampleLabels: labels,
    bands: gdal.bands,
    gdalItems: gdal.items,
    geo,
    texts,
    tags,
  };
  const unsupportedSamples = describeUnsupportedSamples(format, bitsPerSample);
  if (!SUPPORTED_COMPRESSIONS.has(compression)) {
    info.unsupported = `${compressionName} compression is not supported.`;
  } else if (unsupportedSamples) {
    info.unsupported = unsupportedSamples;
  } else if (JPEGXL_COMPRESSIONS.has(compression)) {
    info.unsupported = describeUnsupportedJpegXl(format, bitsPerSample[0], image.planarConfiguration === 2 ? 1 : spp);
  } else if (photometric === 6 && compression !== 7 && fd.hasTag(530)) {
    const subsampling = toArray(await tagValue(image, 530));
    if (subsampling.some((v) => v !== 1)) {
      info.unsupported = 'Uncompressed chroma-subsampled YCbCr is not supported.';
    }
  }

  return {
    info,
    images: [image],
    kind,
    whiteIsZero: photometric === 0,
    samples,
    alphaAssociated: hasAlpha && alphaType === 1,
    bits,
    format,
    colorMap,
    sampleStats: new Map(),
    noDataSample: noData === null ? null : format === 3 && bits === 32 ? Math.fround(noData) : noData,
    noDataValue: noData === null ? null : Math.fround(noData),
    scalable:
      tiled &&
      (JPEG2000_COMPRESSIONS.has(compression) || (compression === 7 && usesNativeJpeg(photometric, spp) && canDecodeJpegScaled())),
  };
}

// ---------------------------------------------------------------------------
// Georeferencing (GeoTIFF)
// ---------------------------------------------------------------------------

const enum GeoKey {
  ModelType = 1024,
  RasterType = 1025,
  Citation = 1026,
  GeographicType = 2048,
  GeogCitation = 2049,
  GeogAngularUnits = 2054,
  ProjectedCSType = 3072,
  PCSCitation = 3073,
  ProjLinearUnits = 3076,
}

/** The GeoKeyDirectory (tag 34735) as key → value; values stored in other tags are looked up. */
async function readGeoKeys(image: GeoTIFFImage): Promise<GeoKeys> {
  const keys: GeoKeys = new Map();
  const directory = toArray(await tagValue(image, Tag.GeoKeyDirectory));
  const count = Math.min(directory[3] ?? 0, Math.floor((directory.length - 4) / 4));
  let doubles: number[] | undefined;
  let ascii: string | undefined;
  for (let i = 0; i < count; i++) {
    const [key, location, length, offset] = directory.slice(4 + i * 4, 8 + i * 4);
    if (location === 0) {
      keys.set(key, offset);
    } else if (location === Tag.GeoDoubleParams) {
      doubles ??= toArray(await tagValue(image, Tag.GeoDoubleParams));
      // Several values (e.g. the shift to WGS 84) are kept as a list.
      if (offset < doubles.length) keys.set(key, length > 1 ? doubles.slice(offset, offset + length) : doubles[offset]);
    } else if (location === Tag.GeoAsciiParams) {
      const text = await tagValue(image, Tag.GeoAsciiParams);
      ascii ??= typeof text === 'string' ? text : '';
      // Strings end with "|".
      keys.set(key, ascii.slice(offset, offset + length).replace(/\|$/, '').trim());
    }
  }
  return keys;
}

const UNITS: Record<number, GeoInfo['units']> = { 9001: 'metre', 9002: 'foot', 9003: 'US survey foot', 9102: 'degree' };

/** The affine transform from image to map coordinates, and the coordinate system, of a GeoTIFF page. */
async function readGeo(image: GeoTIFFImage): Promise<GeoInfo | null> {
  const transformation = toArray(await tagValue(image, Tag.ModelTransformation));
  const tiepoint = toArray(await tagValue(image, Tag.ModelTiepoint));
  const scale = toArray(await tagValue(image, Tag.ModelPixelScale));
  let t: GeoInfo['transform'];
  if (transformation.length >= 16) {
    t = [transformation[3], transformation[0], transformation[1], transformation[7], transformation[4], transformation[5]];
  } else if (tiepoint.length >= 6 && scale.length >= 2) {
    // Raster point (I, J) is at map point (X, Y); several tiepoints without a scale (control points) are not used.
    const [i, j, , x, y] = tiepoint;
    t = [x - i * scale[0], scale[0], 0, y + j * scale[1], 0, -scale[1]];
  } else {
    return null;
  }
  if (!t.every(Number.isFinite) || t[1] * t[5] - t[2] * t[4] === 0) {
    return null;
  }
  let keys: GeoKeys = new Map();
  try {
    keys = await readGeoKeys(image);
  } catch {
    // A malformed key directory: the transform is still useful.
  }
  if (keys.get(GeoKey.RasterType) === 2) {
    // PixelIsPoint: map coordinates refer to pixel centres. Shift them to the
    // corner of the first pixel, as GDAL does.
    t[0] -= 0.5 * (t[1] + t[2]);
    t[3] -= 0.5 * (t[4] + t[5]);
  }
  const code = (key: number) => {
    const value = keys.get(key);
    return typeof value === 'number' && value > 0 && value < 32767 ? value : 0;
  };
  const model = keys.get(GeoKey.ModelType);
  const geographic = model === 2 || (model === undefined && !keys.has(GeoKey.ProjectedCSType) && code(GeoKey.GeographicType) > 0);
  const epsg = geographic ? code(GeoKey.GeographicType) : code(GeoKey.ProjectedCSType) || (model === undefined ? code(GeoKey.GeographicType) : 0);
  const text = (key: number) => (typeof keys.get(key) === 'string' ? (keys.get(key) as string) : '');
  const unitKey = keys.get(geographic ? GeoKey.GeogAngularUnits : GeoKey.ProjLinearUnits);
  let latLon: LatLonConversion | null = null;
  try {
    latLon = latLonConversion(keys, geographic);
  } catch {
    // Keys that do not make a usable system: map coordinates only.
  }
  const unit = latLon?.kind === 'projected' ? latLon.unit : latLon?.kind === 'webMercator' ? 1 : undefined;
  return {
    transform: t,
    crs: epsg ? `EPSG:${epsg}` : '',
    crsName: (geographic ? text(GeoKey.GeogCitation) || text(GeoKey.Citation) : text(GeoKey.PCSCitation) || text(GeoKey.Citation)).slice(0, 200),
    units:
      typeof unitKey === 'number'
        ? (UNITS[unitKey] ?? '')
        : geographic
          ? 'degree'
          : unit === 1
            ? 'metre'
            : unit === 0.3048
              ? 'foot'
              : unit === 1200 / 3937 || unit === 0.30480060960121924
                ? 'US survey foot'
                : '',
    latLon,
  };
}

/** Why samples of this format and size cannot be shown, if they cannot. */
function describeUnsupportedSamples(format: number, bitsPerSample: number[]): string | undefined {
  const bits = bitsPerSample[0];
  const kind = ({ 1: 'unsigned integer', 2: 'signed integer', 3: 'floating point' } as Record<number, string>)[format];
  if (!kind) {
    return `Sample format ${SAMPLE_FORMAT_NAMES[format] ?? format} is not supported.`;
  }
  const supported =
    format === 1
      ? (bits >= 1 && bits <= 32) || bits === 64
      : format === 2
        ? [8, 16, 24, 32, 64].includes(bits)
        : [16, 32, 64].includes(bits);
  if (!supported) {
    return `${bits}-bit ${kind} samples are not supported.`;
  }
  // geotiff.js unpacks samples that do not fill whole bytes using the first sample's size.
  if (bitsPerSample.some((b) => b !== bits) && bitsPerSample.some((b) => b % 8 !== 0)) {
    return 'Samples of different sizes that do not fill whole bytes are not supported.';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Region reading
// ---------------------------------------------------------------------------

export class CancelledError extends Error {
  constructor() {
    super('cancelled');
  }
}

/**
 * A region is read in batches of tiles, two at a time: one is resampled while
 * the next is read and decoded. A batch holds up to this many bytes of decoded
 * tiles (a region read, twice that).
 */
const BATCH_BYTES = 32 * 1024 * 1024;
/** Tiles in a batch, when they are large. */
const MAX_BATCH_TILES = 8;
/** Small blocks (parts of strips) are read this many bytes at a time, so that one round trip reads many. */
const SMALL_BATCH_BYTES = 8 * 1024 * 1024;
/** Recently decoded tiles are kept, since neighbouring display tiles often share them. */
const TILE_CACHE_BYTES = 192 * 1024 * 1024;
/**
 * Decoder threads sum the blocks they decode when each output pixel averages
 * at least this many of their pixels (see readRegion): the sums are then a
 * fraction of the block's size.
 */
const BLOCKWISE_FACTOR = 4;

export interface RegionResult {
  data: Sample[];
  width: number;
  height: number;
}

export interface RegionOptions {
  isCancelled?: () => boolean;
  /** Awaited before each batch of tiles; lets a paused read wait. */
  waitTurn?: () => Promise<void> | undefined;
  /** Urgency of this read's tile decodes (lower first) when many reads compete. */
  priority?: () => number;
  onProgress?: (done: number, total: number) => void;
  /** Called whenever more output rows are final; `snapshot()` returns rows [0, rows). */
  onRows?: (rows: number, snapshot: () => Sample[]) => void;
}

/** The level of a page's mask that masks `image` (a level of the page): the one of its size. */
function maskOf(page: Page, image: GeoTIFFImage): GeoTIFFImage | undefined {
  return page.mask?.find((mask) => sameSize(mask, image));
}

/**
 * Which pixels of a block of an image its mask leaves (non-zero) or masks (0),
 * at the size the block is decoded at (1/`reduction`), each from the mask pixel
 * at its centre, as readRegion places them. The mask's blocks need not be the
 * image's; where they are, at full size, the mask's block is used as it is.
 */
async function maskBlock(
  mask: GeoTIFFImage,
  tileX: number,
  tileY: number,
  tw: number,
  blockHeight: number,
  reduction: number,
  priority?: () => number,
): Promise<Uint8Array> {
  const rtw = tw / reduction;
  const rh = Math.ceil(blockHeight / reduction);
  const mtw = mask.getTileWidth();
  const mth = mask.getTileHeight();
  const read = async (bx: number, by: number) => new Uint8Array((await readTiles(mask, bx, by, [0], 1, priority)).data[0]);
  if (reduction === 1 && mtw === tw && tileX % mtw === 0 && tileY % mth === 0 && blockHeight <= mth) {
    const block = await read(tileX / mtw, tileY / mth);
    return block.length >= rtw * rh ? block : Uint8Array.from({ length: rtw * rh }, (_, i) => block[i] ?? 0);
  }
  const shift = Math.log2(reduction);
  const half = reduction >> 1;
  const xs = Int32Array.from({ length: rtw }, (_, k) => Math.min(mask.getWidth() - 1, tileX + (k << shift) + half));
  const ys = Int32Array.from({ length: rh }, (_, r) => Math.min(mask.getHeight() - 1, tileY + (r << shift) + half));
  const bx0 = Math.floor(xs[0] / mtw);
  const bx1 = Math.floor(xs[rtw - 1] / mtw);
  const by0 = Math.floor(ys[0] / mth);
  const by1 = Math.floor(ys[rh - 1] / mth);
  const blocks: Uint8Array[][] = await Promise.all(
    Array.from({ length: by1 - by0 + 1 }, (_, j) => Promise.all(Array.from({ length: bx1 - bx0 + 1 }, (_, i) => read(bx0 + i, by0 + j)))),
  );
  const column = Int32Array.from(xs, (x) => Math.floor(x / mtw) - bx0);
  const offset = Int32Array.from(xs, (x) => x % mtw);
  const valid = new Uint8Array(rtw * rh);
  for (let r = 0; r < rh; r++) {
    const row = blocks[Math.floor(ys[r] / mth) - by0];
    const start = (ys[r] % mth) * mtw;
    for (let k = 0; k < rtw; k++) valid[r * rtw + k] = row[column[k]][start + offset[k]] ?? 0;
  }
  return valid;
}

/** Whether a full-resolution pixel of a page is masked (see Page.mask). */
export async function isMasked(page: Page, x: number, y: number): Promise<boolean> {
  if (page.planes) {
    return (await Promise.all(page.planes.map((plane) => isMasked(plane.page, x, y)))).some(Boolean);
  }
  const mask = page.mask?.[0];
  if (!mask) return false;
  // The pointer readout goes ahead of rendering work.
  return (await maskBlock(mask, x, y, 1, 1, 1, () => -1))[0] === 0;
}

/**
 * Picks the smallest pyramid level that still has at least the requested
 * resolution and maps the full-resolution window into it.
 */
export function chooseLevel(page: Page, window: PixelWindow, outWidth: number): { image: GeoTIFFImage; window: PixelWindow } {
  const scale = outWidth / (window[2] - window[0]);
  let level = 0;
  page.images.forEach((candidate, i) => {
    // A masked page's levels without a mask of their own are not used (GDAL masks every level).
    if (levelScale(page, i)[0] >= scale * 0.98 && (!page.mask || maskOf(page, candidate))) {
      level = i;
    }
  });
  const image = page.images[level];
  if (level === 0) {
    return { image, window };
  }
  const [fx, fy] = levelScale(page, level);
  const x0 = Math.min(image.getWidth() - 1, Math.floor(window[0] * fx));
  const y0 = Math.min(image.getHeight() - 1, Math.floor(window[1] * fy));
  const x1 = Math.max(x0 + 1, Math.min(image.getWidth(), Math.ceil(window[2] * fx)));
  const y1 = Math.max(y0 + 1, Math.min(image.getHeight(), Math.ceil(window[3] * fy)));
  return { image, window: [x0, y0, x1, y1] };
}

/** How a pyramid level of a page scales full-resolution pixels, across and down. */
function levelScale(page: Page, level: number): [number, number] {
  const downsample = page.downsamples?.[level];
  if (downsample) return [1 / downsample, 1 / downsample];
  const image = page.images[level];
  const full = page.images[0];
  return [image.getWidth() / full.getWidth(), image.getHeight() / full.getHeight()];
}

// ---------------------------------------------------------------------------
// Overviews of pages without small pyramid levels
// ---------------------------------------------------------------------------

/** Longest side of a page's overview. */
const OVERVIEW_SIZE = 2048;
/**
 * Most tiles an overview may read. Larger pages show coarse levels sampled
 * from fewer tiles first, as they would take long to read whole.
 */
const OVERVIEW_MAX_TILES = 4096;
/** Overview data kept, in bytes, for all pages: the least recently used samples go first. */
const OVERVIEW_BYTES = 96 * 1024 * 1024;

/**
 * Samples of a whole page read at a reduced size: averaged (or sampled, as
 * readRegion reads them). Views of the page at that resolution or less are
 * made from it, and its statistics come from it.
 */
export interface Overview {
  width: number;
  height: number;
  data: Map<number, Sample>;
}

/** Overview samples of all pages, least recently used first. */
const overviewUse = new Map<Sample, { page: Page; sample: number }>();
let overviewBytes = 0;

/**
 * The size of the overview a page needs, if any. Seeing the whole of a page
 * whose smallest level is large reads every one of its tiles, again for each
 * level of detail on the way (and for the statistics of its contrast): an
 * overview read once serves them all. Not for tiles decoded at a reduced size
 * (JPEG, JPEG 2000), nor for large uncompressed strips, whose sampled views read
 * only the rows they need (see chopStrips): a view with less detail costs them less.
 */
export function overviewSize(page: Page): { width: number; height: number } | undefined {
  const smallest = page.images[page.images.length - 1];
  if (Math.max(smallest.getWidth(), smallest.getHeight()) <= OVERVIEW_SIZE || page.scalable) {
    return undefined;
  }
  if (choppedImages.has(smallest)) {
    // Uncompressed strips: averaged views read every row; sampled ones only some.
    if (!page.info.averaged || smallest.getWidth() * smallest.getHeight() > AVERAGE_LIMIT) return undefined;
  } else if (
    Math.ceil(smallest.getWidth() / smallest.getTileWidth()) * Math.ceil(smallest.getHeight() / smallest.getTileHeight()) >
    OVERVIEW_MAX_TILES
  ) {
    return undefined;
  }
  const { width, height } = page.info;
  const f = OVERVIEW_SIZE / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * f)), height: Math.max(1, Math.round(height * f)) };
}

/** Whether the overview has the detail of a view of `window` at `outWidth` pixels across. */
export function overviewServes(page: Page, window: PixelWindow, outWidth: number): boolean {
  const size = overviewSize(page);
  return size !== undefined && outWidth / (window[2] - window[0]) <= (size.width / page.info.width) * 1.001;
}

/** Keeps the overview of `samples` (as readRegion returned them), within the memory allowed for overviews. */
export function keepOverview(page: Page, samples: readonly number[], data: Sample[], width: number, height: number): void {
  if (!page.overview || page.overview.width !== width || page.overview.height !== height) {
    dropOverview(page);
    page.overview = { width, height, data: new Map() };
  }
  samples.forEach((sample, s) => {
    const old = page.overview!.data.get(sample);
    if (old && overviewUse.delete(old)) overviewBytes -= (old as Uint8Array).byteLength;
    page.overview!.data.set(sample, data[s]);
    overviewUse.set(data[s], { page, sample });
    overviewBytes += (data[s] as Uint8Array).byteLength;
  });
  for (const [array, { page: owner, sample }] of overviewUse) {
    if (overviewBytes <= OVERVIEW_BYTES) break;
    if (owner.overview?.data.get(sample) === array) owner.overview.data.delete(sample);
    overviewUse.delete(array);
    overviewBytes -= (array as Uint8Array).byteLength;
  }
}

/** Drops a page's overview (or every page's), e.g. while the viewer is hidden. */
export function dropOverview(page?: Page): void {
  for (const [array, entry] of overviewUse) {
    if (page && entry.page !== page) continue;
    overviewUse.delete(array);
    overviewBytes -= (array as Uint8Array).byteLength;
    entry.page.overview = undefined;
  }
  if (page) page.overview = undefined;
}

/**
 * `samples` of `window` at outWidth × outHeight from an overview (the page's, or
 * one being read, whose rows past its data are not read yet), which must have
 * at least that detail: each output pixel averages the overview pixels whose
 * centres fall in it, or, for pages whose values cannot be averaged, takes the
 * one nearest its centre. Undefined if the overview lacks one of the samples.
 */
export function readOverview(
  page: Page,
  overview: Overview,
  window: PixelWindow,
  outWidth: number,
  outHeight: number,
  samples: readonly number[],
): Sample[] | undefined {
  const planes = samples.map((s) => overview.data.get(s));
  if (planes.some((p) => !p)) {
    return undefined;
  }
  for (const plane of planes) {
    // Recently used: kept longest.
    const entry = overviewUse.get(plane!);
    if (entry) {
      overviewUse.delete(plane!);
      overviewUse.set(plane!, entry);
    }
  }
  const [x0, y0, x1, y1] = window;
  const { width: ow, height: oh } = overview;
  const fx = ow / page.info.width;
  const fy = oh / page.info.height;
  const n = outWidth * outHeight;
  const out = samples.map(() => new Float32Array(n));
  const first = planes[0]!;
  const available = first.length;
  const noData = page.noDataValue;

  if (!page.info.averaged) {
    out.forEach((plane) => plane.fill(NaN));
    const cols = Int32Array.from({ length: outWidth }, (_, i) => Math.min(ow - 1, Math.floor((x0 + ((i + 0.5) * (x1 - x0)) / outWidth) * fx)));
    for (let j = 0; j < outHeight; j++) {
      const row = Math.min(oh - 1, Math.floor((y0 + ((j + 0.5) * (y1 - y0)) / outHeight) * fy)) * ow;
      for (let i = 0; i < outWidth; i++) {
        const p = row + cols[i];
        if (p >= available) continue;
        for (let s = 0; s < planes.length; s++) out[s][j * outWidth + i] = planes[s]![p];
      }
    }
    return out;
  }

  // The output pixel of each overview column and row whose centre is in the window (-1 if none).
  const at = (start: number, end: number, scale: number, size: number, cells: number) => {
    const from = Math.max(0, Math.floor(start * scale));
    const to = Math.min(size, Math.ceil(end * scale));
    const map = new Int32Array(Math.max(0, to - from));
    for (let k = from; k < to; k++) {
      const centre = (k + 0.5) / scale;
      map[k - from] = centre >= start && centre < end ? Math.min(cells - 1, Math.floor(((centre - start) * cells) / (end - start))) : -1;
    }
    return { first: from, map };
  };
  const cols = at(x0, x1, fx, ow, outWidth);
  const rows = at(y0, y1, fy, oh, outHeight);
  const counts = new Uint32Array(n);
  for (let r = 0; r < rows.map.length; r++) {
    const oy = rows.map[r];
    if (oy < 0) continue;
    const base = (rows.first + r) * ow + cols.first;
    if (base >= available) break;
    for (let c = 0; c < cols.map.length; c++) {
      const ox = cols.map[c];
      const p = base + c;
      const v = first[p];
      if (ox < 0 || v !== v || v === noData) continue;
      const o = oy * outWidth + ox;
      counts[o]++;
      out[0][o] += v;
      for (let s = 1; s < planes.length; s++) out[s][o] += planes[s]![p];
    }
  }
  for (let o = 0; o < n; o++) {
    const c = counts[o];
    for (let s = 0; s < out.length; s++) out[s][o] = c ? out[s][o] / c : NaN;
  }
  return out;
}

/** Contiguous runs of tile indices [start, end) that contain at least one of the coordinates. */
function tileSpans(coords: Int32Array | null, start: number, end: number, tileSize: number): [number, number][] {
  if (!coords) {
    return [[Math.floor(start / tileSize), Math.ceil(end / tileSize)]];
  }
  const spans: [number, number][] = [];
  for (let i = 0; i < coords.length; i++) {
    const tile = Math.floor(coords[i] / tileSize);
    const last = spans[spans.length - 1];
    if (last && tile < last[1]) {
      continue;
    }
    if (last && tile === last[1]) {
      last[1]++;
    } else {
      spans.push([tile, tile + 1]);
    }
  }
  return spans;
}

function lowerBound(values: Int32Array, target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

type NumericArray = Uint8Array | Uint16Array | Uint32Array | Int8Array | Int16Array | Int32Array | Float32Array | Float64Array;

/** Random access to one sample of a decoded tile: value = array[pixel * stride + offset]. */
interface Plane {
  array: NumericArray;
  stride: number;
  offset: number;
}

/** Where and how the values of one sample are stored in a decoded tile or strip. */
interface SampleLayout {
  /** 1: unsigned integer, 2: signed integer, 3: floating point. */
  format: number;
  /** Bytes per value. */
  bytes: number;
  /** Bytes from one pixel's value to the next. */
  pixelStride: number;
  /** Byte offset of the value within a pixel. */
  byteOffset: number;
  /** Byte order of the decoded data, which is not always the file's (see layoutOf). */
  littleEndian: boolean;
  read: (view: DataView, offset: number) => number;
}

const TYPED_ARRAYS: Record<number, Record<number, new (buffer: ArrayBufferLike, offset: number, length: number) => NumericArray>> = {
  1: { 1: Uint8Array, 2: Uint16Array, 4: Uint32Array },
  2: { 1: Int8Array, 2: Int16Array, 4: Int32Array },
  3: { 4: Float32Array, 8: Float64Array },
};

const layouts = new WeakMap<GeoTIFFImage, Promise<SampleLayout[]>>();

/** 64-bit integers, which geotiff.js cannot unpack: their tiles are decoded here (decodeWide). */
function isWide(image: GeoTIFFImage): boolean {
  const format = image.getSampleFormat(0);
  return (format === 1 || format === 2) && image.getBitsPerSample(0) === 64;
}

/** How each sample of `image` is stored in its decoded tiles. */
function layoutOf(image: GeoTIFFImage): Promise<SampleLayout[]> {
  let layout = layouts.get(image);
  if (!layout) {
    layout = (async () => {
      const spp = image.getSamplesPerPixel();
      const formats = Array.from({ length: spp }, (_, i) => image.getSampleFormat(i));
      const bits = Array.from({ length: spp }, (_, i) => image.getBitsPerSample(i));
      const compression = Number((await tagValue(image, Tag.Compression)) ?? 1);
      const predictor = Number((await tagValue(image, Tag.Predictor)) ?? 1);
      // geotiff.js unpacks samples that do not fill whole bytes into 8, 16 or 32-bit values.
      const unpacked = formats[0] === 1 && bits[0] % 8 !== 0 && bits[0] < 32;
      const sizes = bits.map((b) => (unpacked ? (bits[0] <= 8 ? 1 : bits[0] <= 16 ? 2 : 4) : b / 8));
      // Decoding leaves these in the platform's byte order: unpacked values, LERC, JPEG 2000,
      // JPEG XL, the floating point predictor, and horizontal differencing (see decoderSpec).
      const hostOrder =
        unpacked ||
        compression === LERC ||
        JPEG2000_COMPRESSIONS.has(compression) ||
        JPEGXL_COMPRESSIONS.has(compression) ||
        predictor === 3 ||
        (predictor === 2 && sizes[0] > 1);
      const littleEndian = hostOrder ? PLATFORM_LITTLE_ENDIAN : image.littleEndian;
      const planar = image.planarConfiguration === 2;
      const pixelBytes = sizes.reduce((sum, size) => sum + size, 0);
      return sizes.map((bytes, s) => ({
        format: formats[s],
        bytes,
        pixelStride: planar ? bytes : pixelBytes,
        byteOffset: planar ? 0 : sizes.slice(0, s).reduce((sum, size) => sum + size, 0),
        littleEndian,
        read: valueReader(formats[s], bytes, littleEndian),
      }));
    })();
    layouts.set(image, layout);
  }
  return layout;
}

function valueReader(format: number, bytes: number, le: boolean): (view: DataView, offset: number) => number {
  if (format === 3) {
    if (bytes === 2) return (v, o) => float16(v.getUint16(o, le));
    return bytes === 4 ? (v, o) => v.getFloat32(o, le) : (v, o) => v.getFloat64(o, le);
  }
  const signed = format === 2;
  switch (bytes) {
    case 1:
      return signed ? (v, o) => v.getInt8(o) : (v, o) => v.getUint8(o);
    case 2:
      return signed ? (v, o) => v.getInt16(o, le) : (v, o) => v.getUint16(o, le);
    case 3: {
      const u24 = le
        ? (v: DataView, o: number) => v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getUint8(o + 2) << 16)
        : (v: DataView, o: number) => (v.getUint8(o) << 16) | (v.getUint8(o + 1) << 8) | v.getUint8(o + 2);
      return signed ? (v, o) => (u24(v, o) << 8) >> 8 : u24;
    }
    case 4:
      return signed ? (v, o) => v.getInt32(o, le) : (v, o) => v.getUint32(o, le);
    default:
      return signed ? (v, o) => Number(v.getBigInt64(o, le)) : (v, o) => Number(v.getBigUint64(o, le));
  }
}

function float16(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 0x1f) return fraction ? NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/** A SampleLayout without its reader: what a decoder thread is sent. */
type PlaneLayout = Omit<SampleLayout, 'read'>;

function planeLayout({ format, bytes, pixelStride, byteOffset, littleEndian }: SampleLayout): PlaneLayout {
  return { format, bytes, pixelStride, byteOffset, littleEndian };
}

/** One sample of every pixel of a decoded tile, viewed in place when the layout allows it. */
function samplePlane(layout: PlaneLayout, buffer: ArrayBufferLike, pixels: number): Plane {
  const { format, bytes, pixelStride, byteOffset, littleEndian } = layout;
  const Ctor = TYPED_ARRAYS[format]?.[bytes];
  if (
    Ctor &&
    (bytes === 1 || littleEndian === PLATFORM_LITTLE_ENDIAN) &&
    pixelStride % bytes === 0 &&
    byteOffset % bytes === 0
  ) {
    return {
      array: new Ctor(buffer, 0, Math.floor(buffer.byteLength / bytes)),
      stride: pixelStride / bytes,
      offset: byteOffset / bytes,
    };
  }
  // Other byte order, float16, 24- or 64-bit integers: convert through a DataView.
  const view = new DataView(buffer as ArrayBuffer);
  const read = valueReader(format, bytes, littleEndian);
  const available = Math.floor((buffer.byteLength - byteOffset - bytes) / pixelStride) + 1;
  const count = Math.max(0, Math.min(pixels, available));
  const array = new Float64Array(count);
  for (let i = 0, offset = byteOffset; i < count; i++, offset += pixelStride) {
    array[i] = read(view, offset);
  }
  return { array, stride: 1, offset: 0 };
}

/** One sample of one pixel of a decoded tile. */
function sampleAt(layout: SampleLayout, buffer: ArrayBufferLike, pixel: number): number {
  const offset = pixel * layout.pixelStride + layout.byteOffset;
  return offset + layout.bytes <= buffer.byteLength ? layout.read(new DataView(buffer as ArrayBuffer), offset) : NaN;
}

// ---------------------------------------------------------------------------
// Box filter
// ---------------------------------------------------------------------------

/**
 * A block's part in the box filter of a region (see readRegion), in a form
 * that can be sent with the block to a decoder thread, to sum it there.
 */
export interface SumRequest {
  /** The region: `window` (x0, y0, x1, y1) of the image read, resampled to ow × oh. */
  window: PixelWindow;
  ow: number;
  oh: number;
  /** The block: its top left pixel, width (a tile's) and height, at full size. */
  tileX: number;
  tileY: number;
  tw: number;
  blockHeight: number;
  /** It was decoded at 1/reduction of its size (1, 2, 4 or 8). */
  reduction: number;
  /** The samples summed, in order: where each is in the block (in a block of its own, for separate planes). */
  layouts: PlaneLayout[];
  /** Pixels whose first sample is NoData (or NaN) are left out. */
  noData: number | null;
}

/** A block's sums: for each output pixel it covers (a rectangle), the sum of each sample over its pixels there, and their count. */
export interface BlockSums {
  ox: number;
  oy: number;
  width: number;
  height: number;
  sums: Float32Array[];
  counts: Uint32Array;
}

/** Where sums go: arrays of `stride` values per row, whose first is output pixel (ox, oy). */
interface SumTarget {
  sums: Float32Array[];
  counts: Uint32Array;
  stride: number;
  ox: number;
  oy: number;
}

/** The output column (or row) of the pixel `i` pixels into a window `size` pixels wide, resampled to `out`. */
function outIndex(i: number, size: number, out: number): number {
  return Math.min(out - 1, Math.floor((i * out) / size));
}

/** The pixels of a block in its region, [cx0, cy0, cx1, cy1]; undefined if none. */
function blockClip({ window: [x0, y0, x1, y1], tileX, tileY, tw, blockHeight }: SumRequest): PixelWindow | undefined {
  const cx0 = Math.max(x0, tileX);
  const cx1 = Math.min(x1, tileX + tw);
  const cy0 = Math.max(y0, tileY);
  const cy1 = Math.min(y1, tileY + blockHeight);
  return cx1 > cx0 && cy1 > cy0 ? [cx0, cy0, cx1, cy1] : undefined;
}

/** What adding the pixels of a block takes, worked out once per block (see sumPixels). */
interface BlockPass {
  planes: Plane[];
  /** The output column of each column of the block as decoded, from its first in the region. */
  columns: Int32Array;
  cols: number;
  /** The block's rows (as decoded) in the region, and the output row of each. */
  ry0: number;
  rows: Int32Array;
  /** First column of the block in the region, and pixels per row (as decoded). */
  rx0: number;
  rtw: number;
  noData: number | null;
}

let columnsScratch = new Int32Array(512);
let rowsScratch = new Int32Array(512);

/** The pixels of a block in its region, and the output pixel each goes to: that of its centre. */
function blockPass(request: SumRequest, buffers: ArrayBufferLike[], [cx0, cy0, cx1, cy1]: PixelWindow): BlockPass {
  const { window: [x0, y0, x1, y1], ow, oh, tileX, tileY, tw, blockHeight, reduction, noData } = request;
  const shift = Math.log2(reduction);
  const half = reduction >> 1;
  const rtw = tw / reduction;
  const pixels = rtw * Math.ceil(blockHeight / reduction);
  const planes = request.layouts.map((layout, s) => samplePlane(layout, buffers.length === 1 ? buffers[0] : buffers[s], pixels));
  const rx0 = (cx0 - tileX) >> shift;
  const cols = ((cx1 - tileX + reduction - 1) >> shift) - rx0;
  const ry0 = (cy0 - tileY) >> shift;
  const count = ((cy1 - tileY + reduction - 1) >> shift) - ry0;
  if (columnsScratch.length < cols) columnsScratch = new Int32Array(cols);
  if (rowsScratch.length < count) rowsScratch = new Int32Array(count);
  for (let k = 0; k < cols; k++) {
    columnsScratch[k] = outIndex(Math.min(cx1 - 1, Math.max(cx0, tileX + ((rx0 + k) << shift) + half)) - x0, x1 - x0, ow);
  }
  for (let r = 0; r < count; r++) {
    rowsScratch[r] = outIndex(Math.min(cy1 - 1, Math.max(cy0, tileY + ((ry0 + r) << shift) + half)) - y0, y1 - y0, oh);
  }
  return { planes, columns: columnsScratch, cols, ry0, rows: rowsScratch.subarray(0, count), rx0, rtw, noData };
}

/**
 * Adds the pixels of a block to the output pixels they go to in `target`, row
 * after row, but for pixels whose first sample is NaN or NoData. (readRegion
 * does the same in place, in its own loops: the order is the same.)
 */
function sumPixels(pass: BlockPass, target: SumTarget): void {
  const { planes, columns, cols, rows, ry0, rx0, rtw, noData } = pass;
  const { sums, counts: cnt, stride, ox, oy } = target;
  const { array: a0, stride: s0, offset: o0 } = planes[0];
  const sum0 = sums[0];
  // Up to two more samples (RGB) in local variables; any others through the arrays.
  const { array: a1, stride: s1, offset: o1 } = planes[1] ?? planes[0];
  const { array: a2, stride: s2, offset: o2 } = planes[2] ?? planes[0];
  const sum1 = sums[1] ?? sum0;
  const sum2 = sums[2] ?? sum0;
  const more = planes.length;
  for (let r = 0; r < rows.length; r++) {
    const base = (rows[r] - oy) * stride - ox;
    const p0 = (ry0 + r) * rtw + rx0;
    if (more === 1) {
      for (let k = 0, i = p0 * s0 + o0; k < cols; k++, i += s0) {
        const v = a0[i];
        if (v !== v || v === noData) continue;
        const o = base + columns[k];
        cnt[o]++;
        sum0[o] += v;
      }
    } else if (more === 3) {
      for (let k = 0, p = p0; k < cols; k++, p++) {
        const v = a0[p * s0 + o0];
        if (v !== v || v === noData) continue;
        const o = base + columns[k];
        cnt[o]++;
        sum0[o] += v;
        sum1[o] += a1[p * s1 + o1];
        sum2[o] += a2[p * s2 + o2];
      }
    } else {
      for (let k = 0, p = p0; k < cols; k++, p++) {
        const v = a0[p * s0 + o0];
        if (v !== v || v === noData) continue;
        const o = base + columns[k];
        cnt[o]++;
        sum0[o] += v;
        for (let s = 1; s < more; s++) {
          const plane = planes[s];
          sums[s][o] += plane.array[p * plane.stride + plane.offset];
        }
      }
    }
  }
}

/** The sums of a decoded block over its part of a region (on a decoder thread); undefined if it has none. */
export function sumBlock(request: SumRequest, buffers: ArrayBufferLike[]): BlockSums | undefined {
  const clip = blockClip(request);
  if (!clip) return undefined;
  const pass = blockPass(request, buffers, clip);
  const { columns, cols, rows } = pass;
  const ox = columns[0];
  const oy = rows[0];
  const width = columns[cols - 1] + 1 - ox;
  const height = rows[rows.length - 1] + 1 - oy;
  const sums = request.layouts.map(() => new Float32Array(width * height));
  const counts = new Uint32Array(width * height);
  sumPixels(pass, { sums, counts, stride: width, ox, oy });
  return { ox, oy, width, height, sums, counts };
}

/** Adds a block's sums to those of its region. */
function addSums(block: BlockSums, target: SumTarget): void {
  const { width, height } = block;
  for (let r = 0; r < height; r++) {
    const o = (block.oy + r - target.oy) * target.stride + block.ox - target.ox;
    const p = r * width;
    for (let c = 0; c < width; c++) target.counts[o + c] += block.counts[p + c];
    for (let s = 0; s < target.sums.length; s++) {
      const to = target.sums[s];
      const from = block.sums[s];
      for (let c = 0; c < width; c++) to[o + c] += from[p + c];
    }
  }
}

// ---------------------------------------------------------------------------
// Tile access
// ---------------------------------------------------------------------------

/** Tile reads and decodes in flight at once, across all region reads. */
const MAX_TILE_READS = 96;
let tileReads = 0;
const tileReadWaiters: { priority: () => number; start: () => void }[] = [];

/** Waits for a free tile read slot; the most urgent waiter gets the next one. */
function acquireTileRead(priority: () => number): Promise<void> {
  if (tileReads < MAX_TILE_READS) {
    tileReads++;
    return Promise.resolve();
  }
  return new Promise((start) => tileReadWaiters.push({ priority, start }));
}

function releaseTileRead(): void {
  if (tileReadWaiters.length === 0) {
    tileReads--;
    return;
  }
  let best = 0;
  let bestPriority = tileReadWaiters[0].priority();
  for (let i = 1; i < tileReadWaiters.length; i++) {
    const priority = tileReadWaiters[i].priority();
    if (priority < bestPriority) {
      best = i;
      bestPriority = priority;
    }
  }
  tileReadWaiters.splice(best, 1)[0].start();
}

const imageIds = new WeakMap<GeoTIFFImage, number>();
let nextImageId = 1;

function imageId(image: GeoTIFFImage): number {
  let id = imageIds.get(image);
  if (id === undefined) {
    id = nextImageId++;
    imageIds.set(image, id);
  }
  return id;
}

const decoders = new WeakMap<GeoTIFFImage, Promise<ImageDecoding>>();
const tileCache = new Map<string, ArrayBufferLike>();
const tilesDecoding = new Map<string, Promise<ArrayBufferLike>>();
let tileCacheBytes = 0;
/**
 * Decoded blocks larger than this (huge compressed strips) are kept apart:
 * one would otherwise empty the cache, then be dropped itself, and be decoded
 * again for every display tile that needs it.
 */
const LARGE_BLOCK_BYTES = TILE_CACHE_BYTES / 2;
let largeBlock: { key: string; data: ArrayBufferLike } | undefined;

/** Drops decoded tiles, e.g. while the viewer is hidden. */
export function clearTileCache(): void {
  tileCache.clear();
  tileCacheBytes = 0;
  largeBlock = undefined;
}

/**
 * How the blocks of an image are decoded, in a form that can be sent to another
 * thread (a structured clone) to make the same decoder there: the compression,
 * geotiff.js' decoder parameters, and the predictor to undo after decoding.
 */
export interface DecoderSpec {
  compression: number;
  parameters: Record<string, unknown>;
  /** Undone by undoPredictor; otherwise `parameters.predictor` is left to geotiff.js. */
  predictor?: { predictor: number; rowValues: number; samples: number; bytes: number; swap: boolean };
}

/** Decodes the blocks (tiles or strips) of an image. */
export interface BlockDecoder {
  /** Whether decodeScaled() reduces the size while decoding (JPEG, JPEG 2000). */
  readonly scalable: boolean;
  decode(buffer: ArrayBufferLike): Promise<ArrayBufferLike>;
  /** Decodes at 1/`reduction` of the size (2, 4 or 8), when `scalable`. */
  decodeScaled(buffer: ArrayBufferLike, reduction: number): Promise<ArrayBufferLike>;
}

/** The decoder of an image, and what makes the same one on a decoder thread. */
interface ImageDecoding {
  /** Names the image to decoder threads, which keep the decoders they made. */
  key: string;
  spec: DecoderSpec;
  local: BlockDecoder;
}

async function decoderSpec(image: GeoTIFFImage): Promise<DecoderSpec> {
  const compression = Number((await tagValue(image, Tag.Compression)) ?? 1);
  const parameters = (await getDecoderParameters(compression, image.getFileDirectory())) as unknown as Record<string, unknown>;
  for (const [name, value] of Object.entries(parameters)) {
    // Arrays of a tag may view a larger buffer (a block of the file), which a structured clone would copy whole.
    if (ArrayBuffer.isView(value) && !(value instanceof DataView)) parameters[name] = (value as Uint8Array).slice();
  }
  const bits = toArray(parameters.bitsPerSample);
  const bytes = bits[0] / 8;
  const predictor = Number(parameters.predictor);
  // Predictors are undone here rather than by geotiff.js, which handles neither
  // big-endian data nor 64-bit samples, and whose floating point predictor is slow.
  if (
    (predictor === 2 || predictor === 3) &&
    bits.every((b) => b === bits[0]) &&
    (predictor === 2 ? [1, 2, 4, 8] : [2, 4, 8]).includes(bytes)
  ) {
    const samples = parameters.planarConfiguration === 2 ? 1 : image.getSamplesPerPixel();
    const swap = predictor === 2 && bytes > 1 && image.littleEndian !== PLATFORM_LITTLE_ENDIAN;
    return { compression, parameters, predictor: { predictor, rowValues: Number(parameters.tileWidth) * samples, samples, bytes, swap } };
  }
  return { compression, parameters };
}

/** Makes the decoder that `spec` describes (as decoder threads do, from the spec they are sent). */
export async function createBlockDecoder(spec: DecoderSpec): Promise<BlockDecoder> {
  registerDecoders();
  const { compression, parameters, predictor } = spec;
  type Inner = BaseDecoder & { scalable?: boolean; decodeScaled?(buffer: ArrayBufferLike, reduction: number): Promise<ArrayBufferLike> };
  const inner = (await getDecoder(compression, (predictor ? { ...parameters, predictor: 1 } : parameters) as never)) as Inner;
  if (predictor) {
    const decode = async (buffer: ArrayBufferLike) =>
      undoPredictor(await inner.decode(buffer as ArrayBuffer), predictor.predictor, predictor.rowValues, predictor.samples, predictor.bytes, predictor.swap);
    return { scalable: false, decode, decodeScaled: decode };
  }
  const scalable = Boolean(inner.scalable) && typeof inner.decodeScaled === 'function';
  return {
    scalable,
    decode: (buffer) => inner.decode(buffer as ArrayBuffer),
    decodeScaled: (buffer, reduction) => (scalable && reduction !== 1 ? inner.decodeScaled!(buffer, reduction) : inner.decode(buffer as ArrayBuffer)),
  };
}

function decoderFor(image: GeoTIFFImage): Promise<ImageDecoding> {
  let decoder = decoders.get(image);
  if (!decoder) {
    decoder = (async () => {
      const spec = await decoderSpec(image);
      return { key: String(imageId(image)), spec, local: await createBlockDecoder(spec) };
    })();
    decoders.set(image, decoder);
  }
  return decoder;
}

/** Blocks for a decoder thread: a tile or strip, or the planes of several samples of one (separate planes). */
export interface DecodeTask {
  /** The image (see ImageDecoding), whose decoder `spec` makes. */
  key: string;
  spec: DecoderSpec;
  /** The compressed blocks; copied to the thread, so that they can still be decoded here. */
  buffers: ArrayBuffer[];
  reduction: number;
  /** Urgency (lower first) among the tasks waiting for a thread. */
  priority: () => number;
  /** The blocks' sums for a region, to make once they are decoded. */
  sums?: SumRequest;
}

/** Decoded blocks, one per compressed block, and their sums if they were asked for and made with them. */
export interface DecodedBlocks {
  data: ArrayBufferLike[];
  sums?: BlockSums;
}

/** Decoder threads (see pool.ts). */
export interface DecodeThreads {
  /** Decodes blocks on a thread, or with `here` (this thread's decoder, without sums) when none can take them. */
  decode(task: DecodeTask, here: () => Promise<ArrayBufferLike[]>): Promise<DecodedBlocks>;
}

let decodeThreads: DecodeThreads | undefined;

/** Decodes blocks on these threads from now on; undefined: on this one. */
export function setDecodeThreads(threads: DecodeThreads | undefined): void {
  decodeThreads = threads;
}

/** Larger compressed blocks (huge strips) are decoded here: a copy for a thread would hold them twice. */
const MAX_THREAD_BLOCK_BYTES = 128 * 1024 * 1024;

/**
 * Decodes blocks of an image (a tile or strip, or the planes of several samples
 * of one), on a decoder thread if there are any, which then makes their `sums` too.
 */
async function decodeBlocks(
  decoding: ImageDecoding,
  buffers: ArrayBufferLike[],
  reduction: number,
  priority: () => number,
  sums?: SumRequest,
): Promise<DecodedBlocks> {
  const here = () =>
    Promise.all(buffers.map((buffer) => (reduction === 1 ? decoding.local.decode(buffer) : decoding.local.decodeScaled(buffer, reduction))));
  // Uncompressed blocks need no decoding; empty ones (never written) neither.
  if (
    !decodeThreads ||
    decoding.spec.compression === 1 ||
    buffers.some((buffer) => buffer.byteLength === 0) ||
    buffers.reduce((bytes, buffer) => bytes + buffer.byteLength, 0) > MAX_THREAD_BLOCK_BYTES
  ) {
    return { data: await here() };
  }
  return decodeThreads.decode({ key: decoding.key, spec: decoding.spec, buffers: buffers as ArrayBuffer[], reduction, priority, sums }, here);
}

/**
 * Whether geotiff.js unpacks decoded blocks of `image` (samples of unusual
 * sizes, e.g. 12 bits) after decoding: decoder threads then have not seen
 * their values, and cannot sum them.
 */
function unpackedAfterDecoding(image: GeoTIFFImage): boolean {
  if (isWide(image)) {
    return false; // decoded here, not by geotiff.js (decodeWide)
  }
  const format = image.getSampleFormat(0);
  const bits = image.getBitsPerSample(0);
  return !(((format === 1 || format === 2) && bits <= 32 && bits % 8 === 0) || (format === 3 && (bits === 16 || bits === 32 || bits === 64)));
}

/**
 * Undoes a predictor on a decoded block, in place, and leaves its values in the
 * platform's byte order. Rows hold `rowValues` values, `samples` per pixel (1 for
 * separate planes) of `bytes` bytes; a partial last row is left as it is.
 *
 * Predictor 2 (horizontal differencing) differences each value from the one a
 * pixel before; the values are in the file's byte order (`swap` if not the
 * platform's). Predictor 3 (floating point) splits each row into planes of the
 * values' bytes, most significant first, and differences those bytes.
 */
function undoPredictor(block: ArrayBufferLike, predictor: number, rowValues: number, samples: number, bytes: number, swap: boolean): ArrayBufferLike {
  const rowBytes = rowValues * bytes;
  const rows = Math.floor(block.byteLength / rowBytes);
  const values = rows * rowValues;
  const data = new Uint8Array(block, 0, rows * rowBytes);
  if (predictor === 3) {
    const row = new Uint8Array(rowBytes);
    // Four-byte values are put together whole (the usual float32 case).
    const words = bytes === 4 && PLATFORM_LITTLE_ENDIAN ? new Uint32Array(block, 0, values) : null;
    for (let r = 0, base = 0; r < rows; r++, base += rowBytes) {
      // The row's bytes, summed back (into `row`, from which the values are put together).
      if (samples === 1) {
        for (let i = 0, sum = 0; i < rowBytes; i++) {
          sum = (sum + data[base + i]) & 0xff;
          row[i] = sum;
        }
      } else {
        for (let i = 0; i < samples; i++) row[i] = data[base + i];
        for (let i = samples; i < rowBytes; i++) row[i] = row[i - samples] + data[base + i];
      }
      if (words) {
        const w = rowValues;
        for (let i = 0, o = r * rowValues; i < w; i++, o++) {
          words[o] = (row[i] << 24) | (row[w + i] << 16) | (row[2 * w + i] << 8) | row[3 * w + i];
        }
      } else {
        for (let i = 0; i < rowValues; i++) {
          for (let b = 0; b < bytes; b++) {
            data[base + i * bytes + (PLATFORM_LITTLE_ENDIAN ? bytes - 1 - b : b)] = row[b * rowValues + i];
          }
        }
      }
    }
    return block;
  }
  if (swap) {
    for (let i = 0; i < data.length; i += bytes) {
      for (let lo = i, hi = i + bytes - 1; lo < hi; lo++, hi--) {
        const t = data[lo];
        data[lo] = data[hi];
        data[hi] = t;
      }
    }
  }
  if (bytes === 8) {
    const a = new BigUint64Array(block, 0, values);
    for (let row = 0; row < values; row += rowValues) {
      for (let i = row + samples; i < row + rowValues; i++) a[i] += a[i - samples];
    }
  } else {
    const a = bytes === 1 ? data : bytes === 2 ? new Uint16Array(block, 0, values) : new Uint32Array(block, 0, values);
    for (let row = 0; row < values; row += rowValues) {
      for (let i = row + samples; i < row + rowValues; i++) a[i] += a[i - samples];
    }
  }
  return block;
}

/** Decodes a tile of 64-bit integers, which geotiff.js' getTileOrStrip cannot unpack. */
async function decodeWide(
  image: GeoTIFFImage,
  ty: number,
  data: ArrayBuffer,
  decode: (buffer: ArrayBufferLike) => Promise<ArrayBufferLike>,
): Promise<ArrayBufferLike> {
  if (data.byteLength === 0) {
    // Tiles that were never written (sparse files) read as zero.
    const pixelBytes = image.planarConfiguration === 2 ? 8 : 8 * image.getSamplesPerPixel();
    return new ArrayBuffer(image.getTileWidth() * image.getBlockHeight(ty) * pixelBytes);
  }
  return decode(data);
}

function tileKey(image: GeoTIFFImage, tx: number, ty: number, sample: number, reduction: number): string {
  return `${imageId(image)}/${tx}/${ty}/${sample}/${reduction}`;
}

/** A decoded block from the cache, if it is there. */
function cachedTile(key: string): ArrayBufferLike | undefined {
  const cached = tileCache.get(key);
  if (cached) {
    tileCache.delete(key);
    tileCache.set(key, cached);
    return cached;
  }
  return largeBlock?.key === key ? largeBlock.data : undefined;
}

/** Keeps a decoded block in the cache. */
function keepTile(key: string, data: ArrayBufferLike): void {
  if (data.byteLength > LARGE_BLOCK_BYTES) {
    largeBlock = { key, data };
  } else if (!tileCache.has(key)) {
    tileCache.set(key, data);
    tileCacheBytes += data.byteLength;
    for (const [oldKey, oldData] of tileCache) {
      if (tileCacheBytes <= TILE_CACHE_BYTES) break;
      tileCache.delete(oldKey);
      tileCacheBytes -= oldData.byteLength;
    }
  }
}

/**
 * Decodes the blocks of `samples` of a tile or strip: the one block, or one per
 * sample when samples are in separate planes; optionally at 1/`reduction` of
 * their size. Recently decoded blocks come from a cache, and blocks being
 * decoded for another read are waited for. Blocks decoded on a decoder thread
 * for this call come with their `sums` when asked for (see readRegion); the
 * planes of several samples are then decoded together, on one thread, which
 * sums them all. Otherwise the sums are left to the caller.
 */
async function readTiles(
  image: GeoTIFFImage,
  tx: number,
  ty: number,
  samples: number[],
  reduction: number,
  priority: () => number = () => 0,
  sums?: SumRequest,
): Promise<DecodedBlocks> {
  const keys = samples.map((sample) => tileKey(image, tx, ty, sample, reduction));
  if (keys.length > 1) {
    // Together only if none of the planes is decoded yet, or being decoded for another read.
    const together =
      sums && new Set(keys).size === keys.length && keys.every((key) => !tileCache.has(key) && largeBlock?.key !== key && !tilesDecoding.has(key));
    if (!together) {
      const blocks = await Promise.all(samples.map((sample) => readTiles(image, tx, ty, [sample], reduction, priority)));
      return { data: blocks.map((block) => block.data[0]) };
    }
  } else {
    const cached = cachedTile(keys[0]);
    if (cached) return { data: [cached] };
  }
  const joined = keys.length === 1 ? tilesDecoding.get(keys[0]) : undefined;
  let own: Promise<DecodedBlocks> | undefined;
  let pending: Promise<ArrayBufferLike>[];
  if (joined) {
    pending = [joined];
  } else {
    // Parts of uncompressed strips need no decoding: they are not held back by
    // the limit on decodes in flight, so that a batch of them is one round trip.
    const limited = !choppedImages.has(image);
    own = (async () => {
      if (limited) await acquireTileRead(priority);
      try {
        return await (keys.length > 1
          ? decodeTogether(image, tx, ty, samples, reduction, priority, sums!)
          : decodeTile(image, tx, ty, samples[0], reduction, priority, sums));
      } finally {
        if (limited) releaseTileRead();
      }
    })();
    pending = keys.map((key, i) => {
      const block = own!.then((decoded) => decoded.data[i]);
      tilesDecoding.set(key, block);
      return block;
    });
  }
  try {
    const data = await Promise.all(pending);
    keys.forEach((key, i) => keepTile(key, data[i]));
    return own ? { data, sums: (await own).sums } : { data };
  } finally {
    for (const key of keys) tilesDecoding.delete(key);
  }
}

/** Decodes one tile or strip, or the plane of one sample of it (see readTiles). */
async function decodeTile(
  image: GeoTIFFImage,
  tx: number,
  ty: number,
  sample: number,
  reduction: number,
  priority: () => number,
  sums?: SumRequest,
): Promise<DecodedBlocks> {
  const decoding = await decoderFor(image);
  let made: BlockSums | undefined;
  const decode = async (buffer: ArrayBufferLike) => {
    const block = await decodeBlocks(decoding, [buffer], reduction, priority, sums);
    made = block.sums;
    return block.data[0];
  };
  let data: ArrayBufferLike;
  const blank = blankPixels.get(image);
  const range = reduction !== 1 || blank ? await tileRange(image, tx, ty, sample) : undefined;
  if (range?.length === 0) {
    // A block never written (a sparse file): zero, as geotiff.js and GDAL read it, or white (Philips).
    const pixels = Math.ceil(image.getTileWidth() / reduction) * Math.ceil(image.getBlockHeight(ty) / reduction);
    const bytes = image.planarConfiguration === 2 ? Math.ceil(image.getBitsPerSample(sample) / 8) : image.getBytesPerPixel();
    const block = new Uint8Array(pixels * bytes);
    if (blank && image.planarConfiguration === 1 && bytes === blank.length) {
      for (let i = 0; i < block.length; i += bytes) block.set(blank, i);
    }
    return { data: [block.buffer] };
  }
  if (reduction !== 1) {
    data = await decode((await fetchRanges(image, [range!]))[0]);
  } else if (isWide(image)) {
    data = await decodeWide(image, ty, await readTileBytes(image, tx, ty, sample), decode);
  } else {
    // geotiff.js reads the block, and unpacks samples of unusual sizes (e.g. 12 bits) once decoded.
    data = (await image.getTileOrStrip(tx, ty, sample, { decode } as never)).data;
  }
  return { data: [data], sums: made };
}

/**
 * Decodes the planes of several samples of a tile (separate planes) together:
 * on one decoder thread, which makes their sums. Only for images whose decoded
 * values geotiff.js leaves as they are (see unpackedAfterDecoding).
 */
async function decodeTogether(
  image: GeoTIFFImage,
  tx: number,
  ty: number,
  samples: number[],
  reduction: number,
  priority: () => number,
  sums: SumRequest,
): Promise<DecodedBlocks> {
  const ranges = await Promise.all(samples.map((sample) => tileRange(image, tx, ty, sample)));
  if (ranges.some((range) => range.length === 0)) {
    // Blocks never written (sparse files) read as geotiff.js reads them; the caller sums them.
    const blocks = await Promise.all(samples.map((sample) => decodeTile(image, tx, ty, sample, reduction, priority)));
    return { data: blocks.map((block) => block.data[0]) };
  }
  return decodeBlocks(await decoderFor(image), await fetchRanges(image, ranges), reduction, priority, sums);
}

/** Where the compressed bytes of a tile are in the file (the plane of `sample`, when samples are in separate planes). */
async function tileRange(image: GeoTIFFImage, tx: number, ty: number, sample: number): Promise<ByteRange> {
  const perRow = Math.ceil(image.getWidth() / image.getTileWidth());
  const perColumn = Math.ceil(image.getHeight() / image.getTileHeight());
  const index = (image.planarConfiguration === 2 ? sample * perRow * perColumn : 0) + ty * perRow + tx;
  const fd = image.getFileDirectory() as unknown as { loadValueIndexed(name: string, index: number): Promise<number | bigint> };
  const offsets = image.isTiled ? 'TileOffsets' : 'StripOffsets';
  const counts = image.isTiled ? 'TileByteCounts' : 'StripByteCounts';
  const [offset, length] = (await Promise.all([fd.loadValueIndexed(offsets, index), fd.loadValueIndexed(counts, index)])).map(Number);
  return { offset, length };
}

function fetchRanges(image: GeoTIFFImage, ranges: ByteRange[]): Promise<ArrayBuffer[]> {
  return (image as unknown as { source: { fetch(ranges: ByteRange[]): Promise<ArrayBuffer[]> } }).source.fetch(ranges);
}

/** The compressed bytes of a tile (what geotiff.js' getTileOrStrip reads before decoding). */
async function readTileBytes(image: GeoTIFFImage, tx: number, ty: number, sample: number): Promise<ArrayBuffer> {
  return (await fetchRanges(image, [await tileRange(image, tx, ty, sample)]))[0];
}

/**
 * How much smaller than full size tiles of `image` can be decoded when each
 * output pixel spans `step` source pixels: 1, 2, 4 or 8.
 */
async function tileReduction(image: GeoTIFFImage, step: number): Promise<number> {
  if (!((await decoderFor(image)).local.scalable && image.isTiled)) {
    return 1;
  }
  const tw = image.getTileWidth();
  const th = image.getTileHeight();
  let reduction = 1;
  while (reduction < 8 && reduction * 2 <= step && tw % (reduction * 2) === 0 && th % (reduction * 2) === 0) {
    reduction *= 2;
  }
  return reduction;
}

// ---------------------------------------------------------------------------

/**
 * Reads `samples` of `window` of `image` resampled to outWidth × outHeight.
 *
 * Tiles (or strips) are decoded in bounded batches, so memory use stays small
 * for huge images, and values are taken straight from the decoded tiles.
 * Downsampling averages pixels (box filter) when affordable; otherwise it picks
 * the nearest pixel and skips tiles that contain no sample point. JPEG tiles
 * are decoded at reduced size when that still gives enough resolution.
 */
export async function readRegion(
  page: Page,
  image: GeoTIFFImage,
  window: PixelWindow,
  outWidth: number,
  outHeight: number,
  options: RegionOptions = {},
  samples: number[] = page.samples,
): Promise<RegionResult> {
  if (page.planes) {
    return readPlanes(page, image, window, outWidth, outHeight, options, samples);
  }
  const [x0, y0, x1, y1] = window;
  const ww = x1 - x0;
  const wh = y1 - y0;
  const ow = outWidth;
  const oh = outHeight;
  const n = ow * oh;
  const exact = ow === ww && oh === wh;
  const average = !exact && page.info.averaged && ww * wh <= AVERAGE_LIMIT;
  const noData = page.noDataSample;
  const mask = maskOf(page, image);

  // Averaging: the output pixel of each column and row of the window. Sampling: the image pixel of each output column and row.
  let srcX: Int32Array | null = null;
  let srcY: Int32Array | null = null;
  let dstX: Int32Array | null = null;
  let dstY: Int32Array | null = null;
  if (average) {
    dstX = new Int32Array(ww);
    dstY = new Int32Array(wh);
    for (let i = 0; i < ww; i++) dstX[i] = outIndex(i, ww, ow);
    for (let i = 0; i < wh; i++) dstY[i] = outIndex(i, wh, oh);
  } else {
    srcX = new Int32Array(ow);
    srcY = new Int32Array(oh);
    for (let i = 0; i < ow; i++) srcX[i] = Math.min(x1 - 1, x0 + Math.floor(((i + 0.5) * ww) / ow));
    for (let i = 0; i < oh; i++) srcY[i] = Math.min(y1 - 1, y0 + Math.floor(((i + 0.5) * wh) / oh));
  }

  const tw = image.getTileWidth();
  const th = image.getTileHeight();
  const colSpans = tileSpans(average || exact ? null : srcX, x0, x1, tw);
  const rowSpans = tileSpans(average || exact ? null : srcY, y0, y1, th);
  const tileCols = colSpans.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i));
  const tileRows = rowSpans.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i));
  const total = tileCols.length * tileRows.length;

  const reduction = exact ? 1 : await tileReduction(image, Math.min(ww / ow, wh / oh));
  const shift = Math.log2(reduction);
  const half = reduction >> 1;
  const rtw = tw / reduction;
  const planar = image.planarConfiguration;
  // Averaging: decoder threads make the sums of the compressed blocks they decode
  // (the planes of a tile's samples together, when they are separate), when each
  // output pixel averages several pixels of a block (adding the sums is then
  // little work); not where geotiff.js unpacks the decoded values. The region's
  // sums are the same either way (see processTile), and whether threads are on or off.
  // (Not with a mask, which the threads do not read.)
  const sumOnThreads =
    !mask &&
    average &&
    ww * wh >= BLOCKWISE_FACTOR * reduction * reduction * ow * oh &&
    !unpackedAfterDecoding(image) &&
    (await decoderFor(image)).spec.compression !== 1;
  const tileBytes = (tw * th * image.getBytesPerPixel()) / (reduction * reduction);
  const batchSize = Math.max(
    1,
    Math.min(Math.max(MAX_BATCH_TILES * reduction, Math.floor(SMALL_BATCH_BYTES / tileBytes)), Math.floor(BATCH_BYTES / tileBytes)),
  );

  const layout = await layoutOf(image);
  // Masked pixels are NaN, which only floats hold.
  const nearestType = (s: number): new (length: number) => Sample => {
    const { format, bytes } = layout[samples[s]];
    return mask ? Float32Array : format === 1 && bytes === 1 ? Uint8Array : format === 1 && bytes === 2 ? Uint16Array : Float32Array;
  };
  // Sampled values, or (averaging) the sums of each sample and how many pixels each output pixel has.
  const out: Sample[] = average ? [] : samples.map((_, s) => new (nearestType(s))(n));
  const sums = average ? samples.map(() => new Float32Array(n)) : [];
  const counts = new Uint32Array(average ? n : 0);
  const target: SumTarget = { sums, counts, stride: ow, ox: 0, oy: 0 };
  /** Sums of output pixels a block shares with blocks before it, put aside while it is added. */
  let aside = samples.map(() => new Float32Array(0));
  const layouts = samples.map((sample) => planeLayout(layout[sample]));
  const sumRequest = (tx: number, ty: number): SumRequest => ({
    window,
    ow,
    oh,
    tileX: tx * tw,
    tileY: ty * th,
    tw,
    blockHeight: image.getBlockHeight(ty),
    reduction,
    layouts,
    noData,
  });
  /** Per tile: the output column of each tile column (averaging), or the reverse (sampling). */
  const columns = new Int32Array(Math.max(rtw, ow) + 1);

  /** `valid`: which pixels of the block (as decoded) the page's mask leaves, if it has one (see maskBlock). */
  const processTile = (tx: number, ty: number, buffers: ArrayBufferLike[], made: BlockSums | undefined, valid?: Uint8Array) => {
    if (made) {
      addSums(made, target);
      return;
    }
    const tileX = tx * tw;
    const tileY = ty * th;
    const blockHeight = image.getBlockHeight(ty);
    const cx0 = Math.max(x0, tileX);
    const cx1 = Math.min(x1, tileX + tw);
    const cy0 = Math.max(y0, tileY);
    const cy1 = Math.min(y1, tileY + blockHeight);
    if (cx1 <= cx0 || cy1 <= cy0) return;
    const pixels = rtw * Math.ceil(blockHeight / reduction);
    const planes = layouts.map((plane, s) => samplePlane(plane, planar === 1 ? buffers[0] : buffers[s], pixels));

    if (average) {
      // Each (possibly reduced) tile pixel goes to the output pixel of its centre.
      const rx0 = (cx0 - tileX) >> shift;
      const rx1 = (cx1 - tileX + reduction - 1) >> shift;
      const ry0 = (cy0 - tileY) >> shift;
      const ry1 = (cy1 - tileY + reduction - 1) >> shift;
      const cols = rx1 - rx0;
      // The output column of each tile column, worked out once per tile.
      for (let k = 0; k < cols; k++) {
        columns[k] = dstX![Math.min(cx1 - 1, Math.max(cx0, tileX + ((rx0 + k) << shift) + half)) - x0];
      }
      const rowOf = (ry: number) => dstY![Math.min(cy1 - 1, Math.max(cy0, tileY + (ry << shift) + half)) - y0];
      // Where decoder threads sum tiles (sumOnThreads), each output pixel gets the sum of
      // a tile's pixels in it in one addition, as from sumBlock and addSums, so that the
      // sums do not depend on where each tile was summed: output pixels the tile shares
      // with tiles before it (its first row and column, above and on the left) have their
      // sums so far put aside, and added back once the tile's are made; the others are
      // its alone.
      const firstColumn = columns[0];
      const firstRow = rowOf(ry0);
      const shareLeft = sumOnThreads && tileX > x0 && dstX![Math.max(x0, tileX - reduction + half) - x0] === firstColumn;
      const shareTop = sumOnThreads && tileY > y0 && dstY![Math.max(y0, tileY - reduction + half) - y0] === firstRow;
      const topWidth = shareTop ? columns[cols - 1] - firstColumn + 1 : 0;
      const leftHeight = shareLeft ? rowOf(ry1 - 1) - firstRow + 1 - (shareTop ? 1 : 0) : 0;
      const topIndex = firstRow * ow + firstColumn;
      const leftIndex = topIndex + (shareTop ? ow : 0);
      if (topWidth + leftHeight > aside[0].length) aside = samples.map(() => new Float32Array(topWidth + leftHeight));
      for (let s = 0; s < sums.length && topWidth + leftHeight > 0; s++) {
        const sum = sums[s];
        const kept = aside[s];
        for (let c = 0; c < topWidth; c++) {
          kept[c] = sum[topIndex + c];
          sum[topIndex + c] = 0;
        }
        for (let r = 0, o = leftIndex; r < leftHeight; r++, o += ow) {
          kept[topWidth + r] = sum[o];
          sum[o] = 0;
        }
      }
      const cnt = counts;
      const { array: a0, stride: s0, offset: o0 } = planes[0];
      const sum0 = sums[0];
      // Up to two more samples (RGB) in local variables; any others through the arrays.
      const { array: a1, stride: s1, offset: o1 } = planes[1] ?? planes[0];
      const { array: a2, stride: s2, offset: o2 } = planes[2] ?? planes[0];
      const sum1 = sums[1] ?? sum0;
      const sum2 = sums[2] ?? sum0;
      const more = planes.length;
      for (let ry = ry0; ry < ry1; ry++) {
        const oyBase = rowOf(ry) * ow;
        const p0 = ry * rtw + rx0;
        if (more === 1) {
          for (let k = 0, i = p0 * s0 + o0; k < cols; k++, i += s0) {
            const v = a0[i];
            if (v !== v || v === noData || (valid && valid[p0 + k] === 0)) continue;
            const o = oyBase + columns[k];
            cnt[o]++;
            sum0[o] += v;
          }
        } else if (more === 3) {
          for (let k = 0, p = p0; k < cols; k++, p++) {
            const v = a0[p * s0 + o0];
            if (v !== v || v === noData || (valid && valid[p] === 0)) continue;
            const o = oyBase + columns[k];
            cnt[o]++;
            sum0[o] += v;
            sum1[o] += a1[p * s1 + o1];
            sum2[o] += a2[p * s2 + o2];
          }
        } else {
          for (let k = 0, p = p0; k < cols; k++, p++) {
            const v = a0[p * s0 + o0];
            if (v !== v || v === noData || (valid && valid[p] === 0)) continue;
            const o = oyBase + columns[k];
            cnt[o]++;
            sum0[o] += v;
            for (let s = 1; s < more; s++) {
              const plane = planes[s];
              sums[s][o] += plane.array[p * plane.stride + plane.offset];
            }
          }
        }
      }
      for (let s = 0; s < sums.length && topWidth + leftHeight > 0; s++) {
        const sum = sums[s];
        const kept = aside[s];
        for (let c = 0; c < topWidth; c++) sum[topIndex + c] = kept[c] + sum[topIndex + c];
        for (let r = 0, o = leftIndex; r < leftHeight; r++, o += ow) sum[o] = kept[topWidth + r] + sum[o];
      }
      return;
    }

    // Sampling: the value of the image pixel nearest each output pixel's centre.
    const ox0 = lowerBound(srcX!, cx0);
    const ox1 = lowerBound(srcX!, cx1);
    const oy0 = lowerBound(srcY!, cy0);
    const oy1 = lowerBound(srcY!, cy1);
    const cols = ox1 - ox0;
    // The tile column of each output column; at full size they follow one another.
    for (let k = 0; k < cols; k++) columns[k] = (srcX![ox0 + k] - tileX) >> shift;
    const consecutive = cols > 0 && columns[cols - 1] - columns[0] === cols - 1;
    for (let s = 0; s < planes.length; s++) {
      const { array, stride, offset } = planes[s];
      const dst = out[s];
      for (let oy = oy0; oy < oy1; oy++) {
        const rowBase = ((srcY![oy] - tileY) >> shift) * rtw;
        const dstBase = oy * ow + ox0;
        if (consecutive && stride === 1) {
          // A run of values, copied at once (a short one, at the end of a cut-off block, below).
          const start = rowBase + columns[0] + offset;
          const run = array.subarray(start, start + cols);
          if (run.length === cols) {
            (dst as NumericArray).set(run, dstBase);
            continue;
          }
        }
        for (let k = 0; k < cols; k++) {
          dst[dstBase + k] = array[(rowBase + columns[k]) * stride + offset];
        }
      }
    }
    if (valid) {
      for (let oy = oy0; oy < oy1; oy++) {
        const rowBase = ((srcY![oy] - tileY) >> shift) * rtw;
        const dstBase = oy * ow + ox0;
        for (let k = 0; k < cols; k++) {
          if (valid[rowBase + columns[k]] === 0) for (const dst of out) dst[dstBase + k] = NaN;
        }
      }
    }
  };

  const finish = (rows: number): Sample[] => {
    if (!average) {
      return out.map((a) => (a as Float32Array).subarray(0, rows * ow));
    }
    return sums.map((acc) => {
      const result = new Float32Array(rows * ow);
      for (let i = 0; i < result.length; i++) {
        const c = counts[i];
        result[i] = c ? acc[i] / c : NaN;
      }
      return result;
    });
  };

  // Blocks in row order. A batch may span rows of blocks: a strip image has a
  // single block per row, and reading them one row at a time would be slow.
  const blocks = tileRows.flatMap((ty) => tileCols.map((tx) => [tx, ty] as const));
  const startBatch = (i: number) => {
    const batch = blocks.slice(i, i + batchSize);
    const decoded = batch.map(([tx, ty]) =>
      readTiles(image, tx, ty, planar === 1 ? [0] : samples, reduction, options.priority, sumOnThreads ? sumRequest(tx, ty) : undefined),
    );
    const masks = mask && batch.map(([tx, ty]) => maskBlock(mask, tx * tw, ty * th, tw, image.getBlockHeight(ty), reduction, options.priority));
    // Failures surface where awaited, below.
    for (const p of [...decoded, ...(masks ?? [])]) p.catch(() => undefined);
    return { batch, decoded, masks };
  };
  let next: ReturnType<typeof startBatch> | undefined;
  let done = 0;
  let rowsReported = 0;
  for (let i = 0; i < blocks.length; i += batchSize) {
    await options.waitTurn?.();
    if (options.isCancelled?.()) {
      throw new CancelledError();
    }
    // Decoded together, used in order: sums of float values (averages over tile
    // edges) then do not depend on which decode finishes first. The next batch
    // is read and decoded meanwhile.
    const { batch, decoded, masks } = next ?? startBatch(i);
    next = i + batchSize < blocks.length ? startBatch(i + batchSize) : undefined;
    for (let k = 0; k < batch.length; k++) {
      const block = await decoded[k];
      processTile(batch[k][0], batch[k][1], block.data, block.sums, await masks?.[k]);
      options.onProgress?.(++done, total);
    }
    const fullRows = Math.floor(Math.min(blocks.length, i + batchSize) / tileCols.length);
    if (options.onRows && fullRows > rowsReported) {
      rowsReported = fullRows;
      const ty = tileRows[fullRows - 1];
      const bottom = Math.min(y1, ty * th + image.getBlockHeight(ty));
      const rows = average ? (bottom >= y1 ? oh : dstY![bottom - y0]) : lowerBound(srcY!, bottom);
      options.onRows(rows, () => finish(rows));
    }
  }

  return { data: average ? finish(oh) : out, width: ow, height: oh };
}

/**
 * `samples` of a page made of other pages' samples (see Page.planes), from the
 * same level of each: the samples of each page read together, at once.
 */
async function readPlanes(
  page: Page,
  image: GeoTIFFImage,
  window: PixelWindow,
  outWidth: number,
  outHeight: number,
  options: RegionOptions,
  samples: number[],
): Promise<RegionResult> {
  const level = page.images.indexOf(image);
  if (level < 0) {
    throw new Error('The image is not a level of the page.');
  }
  const groups = new Map<Page, { samples: number[]; at: number[] }>();
  samples.forEach((sample, i) => {
    const { page: source, sample: own } = page.planes![sample];
    const group = groups.get(source) ?? { samples: [], at: [] };
    group.samples.push(own);
    group.at.push(i);
    groups.set(source, group);
  });
  // Progress and partial results of the reads, together.
  const progress = new Map<Page, [number, number]>();
  const partial = new Map<Page, { rows: number; snapshot: () => Sample[] }>();
  const assemble = (parts: Sample[][]) => {
    const data = new Array<Sample>(samples.length);
    [...groups.values()].forEach((group, k) => group.at.forEach((i, j) => (data[i] = parts[k][j])));
    return data;
  };
  const results = await Promise.all(
    [...groups].map(([source, group]) =>
      readRegion(
        source,
        source.images[level],
        window,
        outWidth,
        outHeight,
        {
          ...options,
          onProgress:
            options.onProgress &&
            ((done, total) => {
              progress.set(source, [done, total]);
              const sums = [...progress.values()].reduce((sum, [d, t]) => [sum[0] + d, sum[1] + t], [0, 0]);
              options.onProgress!(sums[0], sums[1] * (groups.size / progress.size));
            }),
          onRows:
            options.onRows &&
            ((rows, snapshot) => {
              partial.set(source, { rows, snapshot });
              if (partial.size === groups.size) {
                const ready = Math.min(...[...partial.values()].map((p) => p.rows));
                options.onRows!(ready, () => assemble([...groups.keys()].map((key) => partial.get(key)!.snapshot())));
              }
            }),
        },
        group.samples,
      ),
    ),
  );
  return { data: assemble(results.map((result) => result.data)), width: outWidth, height: outHeight };
}

/** Exact sample values of one full-resolution pixel, from the decoded tile cache. */
export async function readPixel(page: Page, x: number, y: number): Promise<number[]> {
  if (page.planes) {
    return Promise.all(page.planes.map(async (plane) => (await readPixel(plane.page, x, y))[plane.sample]));
  }
  const image = page.images[0];
  const layout = await layoutOf(image);
  const tw = image.getTileWidth();
  const th = image.getTileHeight();
  const tx = Math.floor(x / tw);
  const ty = Math.floor(y / th);
  const pixel = (y - ty * th) * tw + (x - tx * tw);
  // The pointer readout goes ahead of rendering work.
  const urgent = () => -1;
  const { data } = await readTiles(image, tx, ty, image.planarConfiguration === 2 ? layout.map((_, s) => s) : [0], 1, urgent);
  return layout.map((sample, s) => sampleAt(sample, data.length === 1 ? data[0] : data[s], pixel));
}

// ---------------------------------------------------------------------------
// Colour conversion
// ---------------------------------------------------------------------------

/** How a page is shown with a choice of bands and colour map: what to read, and how to colour it. */
export interface View {
  /** 'channels': each sample in its colour (`channelColors`), added together. */
  model: ColorKind | 'channels';
  /** The bands asked for, if the page can show them ([] for its own colours). */
  bands: number[];
  /** Samples read from the tiles: the colour samples, then alpha if any. */
  samples: number[];
  /** How many of `samples` make the colour. */
  colors: number;
  whiteIsZero: boolean;
  /** Size and format of the colour samples. */
  bits: number;
  format: number;
  /** Brings alpha samples to 0..255. */
  alphaScale: number;
  alphaAssociated: boolean;
  colorMap?: ArrayLike<number>;
  /** Colour map of a grey view; null for plain grey. */
  lut: Uint8Array | null;
  noData: number | null;
  /** The colour samples are stretched together: an RGB picture keeps its colour balance. */
  joint: boolean;
  /** The colour of each sample, where they are channels. */
  channelColors?: [number, number, number][];
}

/**
 * How to show a page: `bands` in its own colours, grey, a colour map or RGB; or,
 * given `channels` (which the page must have: see validChannels), those, each
 * in its colour.
 */
export function viewOf(page: Page, bands: readonly number[], colormap: ColormapName = 'grey', channels?: readonly ChannelSpec[]): View {
  if (channels) {
    const samples = channels.map((c) => c.sample);
    return {
      model: 'channels',
      bands: [],
      samples,
      colors: samples.length,
      whiteIsZero: false,
      bits: page.info.bitsPerSample[samples[0]] ?? page.bits,
      format: page.format,
      alphaScale: 1,
      alphaAssociated: false,
      lut: null,
      noData: page.noDataValue,
      joint: false,
      channelColors: channels.map((c) => [c.color[0], c.color[1], c.color[2]]),
    };
  }
  const valid = validBands(page.info, bands);
  const model = viewModel(page.info, valid);
  const colours = colorSamples(page.info, valid);
  const alpha = page.info.alphaSample;
  const alphaBits = alpha === null ? page.bits : (page.info.bitsPerSample[alpha] ?? page.bits);
  return {
    model,
    bands: valid,
    samples: alpha === null ? colours : [...colours, alpha],
    colors: colours.length,
    whiteIsZero: page.whiteIsZero && model === 'gray',
    bits: page.info.bitsPerSample[colours[0]] ?? page.bits,
    format: page.format,
    alphaScale: page.format === 3 ? 255 : 255 / (2 ** alphaBits - 1),
    alphaAssociated: page.alphaAssociated,
    colorMap: page.colorMap,
    lut: model === 'gray' && colormap !== 'grey' ? colormapLut(colormap) : null,
    noData: page.noDataValue,
    joint: valid.length === 0 && model === 'rgb',
  };
}

/** Values kept per sample for its statistics and histogram (an overview has fewer). */
const MAX_STATS_VALUES = 1 << 20;

function statsOf(sorted: Float32Array): SampleStats {
  if (sorted.length === 0) {
    return { sorted, min: 0, max: 1, p02: 0, p98: 1 };
  }
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  return { sorted, min: sorted[0], max: sorted[sorted.length - 1], p02: at(0.02), p98: at(0.98) };
}

/**
 * Keeps the statistics of `samples`, whose values over an overview of the
 * page are `data` (in the same order). NaN, infinities and NoData do not count.
 */
export function addStats(page: Page, samples: readonly number[], data: Sample[]): void {
  const noData = page.noDataValue;
  samples.forEach((sample, s) => {
    const band = data[s];
    if (!band || page.sampleStats.has(sample)) return;
    const step = Math.max(1, Math.ceil(band.length / MAX_STATS_VALUES));
    const values = new Float32Array(Math.ceil(band.length / step));
    let count = 0;
    for (let i = 0; i < band.length; i += step) {
      const v = band[i];
      if (v === v && v !== noData && Number.isFinite(v)) values[count++] = v;
    }
    page.sampleStats.set(sample, statsOf(values.slice(0, count).sort()));
  });
}

/**
 * Statistics of the colour samples of a view, once known: one per sample, or
 * one for samples stretched together.
 */
export function viewStats(page: Page, view: View): SampleStats[] | undefined {
  const stats = view.samples.slice(0, view.colors).map((s) => page.sampleStats.get(s));
  if (stats.some((s) => !s)) {
    return undefined;
  }
  if (!view.joint) {
    return stats as SampleStats[];
  }
  if (!page.jointStats) {
    const pooled = new Float32Array(stats.reduce((n, s) => n + s!.sorted.length, 0));
    let offset = 0;
    for (const s of stats) {
      pooled.set(s!.sorted, offset);
      offset += s!.sorted.length;
    }
    page.jointStats = statsOf(pooled.sort());
  }
  return [page.jointStats];
}

/** Counts of the values of each sample in `bins` equal bins from `lo` to `hi`. */
export function histograms(stats: readonly SampleStats[], lo: number, hi: number, bins: number): number[][] {
  const scale = hi > lo ? bins / (hi - lo) : 0;
  return stats.map(({ sorted }) => {
    const counts = new Array<number>(bins).fill(0);
    for (let i = 0; i < sorted.length; i++) {
      const v = sorted[i];
      if (v >= lo && v <= hi) counts[Math.min(bins - 1, Math.floor((v - lo) * scale))]++;
    }
    return counts;
  });
}

/** Scale factor bringing an 8-bit-or-wider sample into 0..255 (for CMYK/YCbCr/Lab). */
function byteScale(view: View): number {
  if (view.format === 3) return 255;
  if (view.bits === 8) return 1;
  return 255 / (2 ** view.bits - 1);
}

/** Black point and scale of one colour channel. */
function channelScale(range: [number, number]): [number, number, number] {
  const [lo, hi] = range;
  return hi > lo ? [lo, 255 / (hi - lo), 0] : [lo, 0, 128];
}

/**
 * Converts decoded samples (`view.samples`, in order) to RGBA. `ranges` are the
 * values shown as black and white, per colour channel (see viewRanges). `out`
 * may be larger than `n` pixels; the rest stays transparent.
 */
export function toRGBA(
  view: View,
  data: Sample[],
  n: number,
  ranges: readonly [number, number][],
  out = new Uint8ClampedArray(n * 4),
): Uint8ClampedArray {
  if (view.model === 'channels') {
    return channelsToRGBA(view, data, n, ranges, out);
  }
  const noData = view.noData;
  const [lo0, k0, m0] = channelScale(ranges[0]);
  const [lo1, k1, m1] = channelScale(ranges[1] ?? ranges[0]);
  const [lo2, k2, m2] = channelScale(ranges[2] ?? ranges[0]);
  const alpha = data.length > view.colors ? data[view.colors] : null;
  const alphaScale = view.alphaScale;
  const bs = byteScale(view);
  const lut = view.lut;
  const [c0, c1, c2, c3] = data;

  for (let i = 0, o = 0; i < n; i++, o += 4) {
    const v0 = c0[i];
    if (v0 !== v0) {
      continue; // NaN or empty cell -> transparent
    }
    let r: number;
    let g: number;
    let b: number;
    switch (view.model) {
      case 'gray': {
        if (v0 === noData) continue;
        let v = (v0 - lo0) * k0 + m0;
        if (view.whiteIsZero) v = 255 - v;
        if (lut) {
          const j = v > 0 ? (v < 255 ? Math.round(v) * 3 : 765) : 0;
          r = lut[j];
          g = lut[j + 1];
          b = lut[j + 2];
        } else {
          r = g = b = v;
        }
        break;
      }
      case 'rgb': {
        const v1 = c1[i];
        const v2 = c2[i];
        if (noData !== null && v0 === noData && v1 === noData && v2 === noData) continue;
        r = (v0 - lo0) * k0 + m0;
        g = (v1 - lo1) * k1 + m1;
        b = (v2 - lo2) * k2 + m2;
        break;
      }
      case 'palette': {
        if (v0 === noData) continue;
        const map = view.colorMap!;
        const size = map.length / 3;
        const idx = Math.max(0, Math.min(size - 1, v0 | 0));
        r = map[idx] / 257;
        g = map[size + idx] / 257;
        b = map[2 * size + idx] / 257;
        break;
      }
      case 'cmyk': {
        const kk = 1 - (c3[i] * bs) / 255;
        r = (255 - v0 * bs) * kk;
        g = (255 - c1[i] * bs) * kk;
        b = (255 - c2[i] * bs) * kk;
        break;
      }
      case 'ycbcr': {
        const y = v0 * bs;
        const cb = c1[i] * bs - 128;
        const cr = c2[i] * bs - 128;
        r = y + 1.402 * cr;
        g = y - 0.344136 * cb - 0.714136 * cr;
        b = y + 1.772 * cb;
        break;
      }
      case 'lab': {
        [r, g, b] = labToRgb(view, v0, c1[i], c2[i]);
        break;
      }
    }
    let a = 255;
    if (alpha) {
      a = alpha[i] * alphaScale;
      if (view.alphaAssociated && a > 0 && a < 255) {
        const f = 255 / a;
        r *= f;
        g *= f;
        b *= f;
      }
    }
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = a;
  }
  return out;
}

/**
 * Channels added in their colours: each brings its colour in proportion to where
 * its value is in its range (none below, all above). Values that are NaN (masked,
 * not read) or NoData bring nothing; a pixel where all are is transparent.
 */
function channelsToRGBA(view: View, data: Sample[], n: number, ranges: readonly [number, number][], out: Uint8ClampedArray): Uint8ClampedArray {
  const count = view.colors;
  const noData = view.noData;
  const low = new Float64Array(count);
  // The part of its range a unit of value is; 0 for a flat range, which shows half the colour.
  const scale = new Float64Array(count);
  const colors = new Float64Array(count * 3);
  for (let c = 0; c < count; c++) {
    const [lo, hi] = ranges[c] ?? [0, 1];
    low[c] = lo;
    scale[c] = hi > lo ? 1 / (hi - lo) : 0;
    colors.set(view.channelColors![c], c * 3);
  }
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    let r = 0;
    let g = 0;
    let b = 0;
    let shown = false;
    for (let c = 0; c < count; c++) {
      const v = data[c][i];
      if (v !== v || v === noData) continue;
      shown = true;
      const t = scale[c] === 0 ? 0.5 : (v - low[c]) * scale[c];
      if (t <= 0) continue;
      const f = t < 1 ? t : 1;
      r += f * colors[c * 3];
      g += f * colors[c * 3 + 1];
      b += f * colors[c * 3 + 2];
    }
    if (!shown) continue;
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = 255;
  }
  return out;
}

function labToRgb(view: View, l: number, a: number, b: number): [number, number, number] {
  if (view.format !== 3) {
    // 8-bit CIELab stores a* and b* as signed bytes; 16-bit as signed shorts.
    const half = 2 ** (view.bits - 1);
    const scale = view.bits === 8 ? 1 : 1 / 256;
    l = (l / (2 ** view.bits - 1)) * 100;
    a = (a >= half ? a - 2 * half : a) * scale;
    b = (b >= half ? b - 2 * half : b) * scale;
  }
  // CIELab in TIFF files (Photoshop, ICC) is relative to D50; adapt to sRGB (D65) with Bradford.
  const fy = (l + 16) / 116;
  const fx = a / 500 + fy;
  const fz = fy - b / 200;
  const f = (t: number) => (t * t * t > 0.008856 ? t * t * t : (t - 16 / 116) / 7.787);
  const x = 0.96422 * f(fx);
  const y = f(fy);
  const z = 0.82521 * f(fz);
  const gamma = (c: number) => (c > 0.0031308 ? 1.055 * c ** (1 / 2.4) - 0.055 : 12.92 * c);
  const r = gamma(3.1338561 * x - 1.6168667 * y - 0.4906146 * z);
  const g = gamma(-0.9787684 * x + 1.9161415 * y + 0.033454 * z);
  const bl = gamma(0.0719453 * x - 0.2289914 * y + 1.4052427 * z);
  return [r * 255, g * 255, bl * 255];
}
