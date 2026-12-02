/**
 * ImageJ's TIFF files (and Fiji's, and tifffile's with imagej=True). The
 * description of the first IFD ("ImageJ=1.54f", then key=value lines) says how
 * its images make a hyperstack (channels, slices, frames, in the order CZT),
 * how they are shown (mode), the unit of the pixel size (XResolution) and of
 * the distance between slices (spacing), the time between frames, and how
 * values are calibrated. The IJMetadata tag (50839; the lengths of its parts
 * in 50838) holds each channel's LUT and display range, a label for each
 * image, and free text (Info, Properties). After ImageJ's FileSaver,
 * TiffEncoder and TiffDecoder, and tifffile.
 */
import type { BandInfo } from '../shared/protocol';
import { metresPer, planeOrder, secondsPer, type StackImage } from './stack';

/** The items of an ImageJ description, as key → value; undefined if the text is not one. */
export function readImageJDescription(text: string): Map<string, string> | undefined {
  if (!/^(?:ImageJ|SCIFIO)=/.test(text)) return undefined;
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) {
      // ImageJ writes characters outside printable ASCII, and backslashes, as \uXXXX.
      values.set(
        line.slice(0, at).trim(),
        line
          .slice(at + 1)
          .trim()
          .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
      );
    }
  }
  return values;
}

/** What ImageJ keeps in the IJMetadata tag. */
export interface ImageJExtras {
  info?: string;
  /** A label for each image, in the order of the file ('' where none). */
  labels?: string[];
  /** The display range of each channel, as min, max, min, max, … */
  ranges?: number[];
  /** The LUT of each channel: 256 reds, then 256 greens, then 256 blues. */
  luts?: Uint8Array[];
  properties?: [string, string][];
}

const TYPES = ['info', 'labl', 'rang', 'luts', 'plot', 'roi ', 'over', 'prop'];

/**
 * Reads the IJMetadata tag: `data` its bytes, `counts` the length of each part
 * (IJMetadataByteCounts: the header first). Its numbers and text are in the
 * file's byte order. Parts that do not fit are left out.
 */
export function readImageJMetadata(data: Uint8Array, counts: readonly number[], littleEndian: boolean): ImageJExtras {
  const result: ImageJExtras = {};
  const magic = String.fromCharCode(...data.subarray(0, 4));
  const headerSize = counts[0];
  if ((magic !== 'IJIJ' && magic !== 'JIJI') || !(headerSize >= 12 && headerSize <= data.length)) return result;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const text = new TextDecoder(littleEndian ? 'utf-16le' : 'utf-16be');
  let pos = headerSize;
  let part = 1;
  for (let h = 4; h + 8 <= headerSize; h += 8) {
    const code = String.fromCharCode(...data.subarray(h, h + 4));
    // Written in the file's byte order: reversed in a little-endian file.
    const type = TYPES.includes(code) ? code : [...code].reverse().join('');
    const count = view.getUint32(h + 4, littleEndian);
    const parts: Uint8Array[] = [];
    for (let k = 0; k < count && part < counts.length; k++, part++) {
      const end = pos + counts[part];
      if (end > data.length) return result;
      parts.push(data.subarray(pos, end));
      pos = end;
    }
    const strings = () => parts.map((bytes) => text.decode(bytes).replace(/\0+$/, ''));
    switch (type) {
      case 'info':
        result.info = strings().join('\n');
        break;
      case 'labl':
        result.labels = strings();
        break;
      case 'rang':
        result.ranges = parts.flatMap((bytes) =>
          Array.from({ length: Math.floor(bytes.length / 8) }, (_, i) => view.getFloat64(bytes.byteOffset - data.byteOffset + i * 8, littleEndian)),
        );
        break;
      case 'luts':
        result.luts = parts.filter((bytes) => bytes.length === 768);
        break;
      case 'prop': {
        const items = strings();
        result.properties = [];
        for (let i = 0; i + 1 < items.length; i += 2) result.properties.push([items[i], items[i + 1]]);
        break;
      }
    }
  }
  return result;
}

/** The colour a LUT ends at, which a channel shown in it brings at its brightest; undefined if it does not get brighter (an inverted LUT). */
export function lutColor(lut: Uint8Array): [number, number, number] | undefined {
  const end: [number, number, number] = [lut[255], lut[511], lut[767]];
  return end[0] + end[1] + end[2] > lut[0] + lut[256] + lut[512] ? end : undefined;
}

/** What the stack is made of: the first image's samples, and its resolution (pixels per unit, XResolution and YResolution). */
export interface ImageJPlane {
  samplesPerPixel: number;
  /** Whether it is an RGB picture (ImageJ's RGB type: 8 bits a sample). */
  rgb: boolean;
  width: number;
  height: number;
  resolution: { x?: number; y?: number };
}

function integer(values: Map<string, string>, key: string): number | undefined {
  const value = Number(values.get(key));
  return values.has(key) && Number.isInteger(value) ? value : undefined;
}

function number(values: Map<string, string>, key: string): number | undefined {
  const value = Number(values.get(key));
  return values.has(key) && values.get(key) !== '' && Number.isFinite(value) ? value : undefined;
}

/**
 * The hyperstack an ImageJ file holds, from its description and IJMetadata, and
 * its first image; its `ifds` are the numbers of the images, in the order of the
 * file. Undefined if the description makes no sense.
 */
export function imageJStack(values: Map<string, string>, extras: ImageJExtras, plane: ImageJPlane): StackImage | undefined {
  let channels = integer(values, 'channels') ?? 1;
  let slices = integer(values, 'slices') ?? 1;
  const frames = integer(values, 'frames') ?? 1;
  const images = integer(values, 'images') ?? 1;
  if (channels < 1 || slices < 1 || frames < 1 || images < 1) return undefined;
  // Channels may be the samples of each image: those of an RGB picture are its colours, others are channels
  // (ImageJ's 16-bit RGB, Bio-Formats').
  let samplesAreChannels = false;
  if (channels > 1 && plane.samplesPerPixel === channels) {
    if (plane.rgb) channels = 1;
    else samplesAreChannels = true;
  }
  const planesPerSlice = samplesAreChannels ? 1 : channels;
  // A plain stack: its images are slices.
  if (planesPerSlice === 1 && slices * frames === 1 && images > 1) slices = images;
  const order = (values.get('order') ?? 'czt').toLowerCase();
  const dimensionOrder = `XY${(/^(?!.*(.).*\1)[czt]{3}$/.test(order) ? order : 'czt').toUpperCase()}`;
  const planes = planesPerSlice * slices * frames;
  const { planeAt } = planeOrder(dimensionOrder, planesPerSlice, slices, frames);
  const ifds = new Array<number>(planes);
  const labels = extras.labels && new Array<string>(planes);
  for (let p = 0; p < planes; p++) {
    ifds[planeAt(p)] = p;
    if (labels) labels[planeAt(p)] = extras.labels![p] ?? '';
  }

  // Values: a straight line (calibration function 0) of the stored ones, in vunit; floating-point images give only a unit.
  const scale = number(values, 'c1');
  const offset = number(values, 'c0');
  const straight = integer(values, 'cf') === 0 && scale !== undefined && offset !== undefined;
  const value: BandInfo = straight && (scale !== 1 || offset !== 0) ? { scale, offset } : {};
  // "Gray Value" is what ImageJ calls values without a unit. Values of other functions are not worked out, nor their unit.
  const unit = values.get('vunit');
  if (unit && unit.toLowerCase() !== 'gray value' && (straight || !values.has('cf'))) value.unit = unit;
  const count = samplesAreChannels ? plane.samplesPerPixel : channels;
  const bands = plane.rgb
    ? []
    : Array.from({ length: count }, (_, c): BandInfo => {
        const color = count > 1 && extras.luts?.[c] ? lutColor(extras.luts[c]) : undefined;
        const [min, max] = extras.ranges?.slice(2 * c, 2 * c + 2) ?? [];
        return {
          ...(color && { color }),
          ...(count > 1 && Number.isFinite(min) && Number.isFinite(max) && max > min && { range: [min, max] as [number, number] }),
          ...value,
        };
      });

  // Lengths in `unit` (yunit and zunit where they differ); ImageJ calls none "pixel".
  const lengthUnit = metresPer(values.get('unit'));
  const perPixel = (resolution: number | undefined, unit: number | undefined) =>
    unit && resolution && Number.isFinite(resolution) && resolution > 0 ? unit / resolution : undefined;
  const zUnit = values.has('zunit') ? metresPer(values.get('zunit')) : lengthUnit;
  const timeUnit = secondsPer(values.get('tunit') ?? 'sec');
  const interval = number(values, 'finterval');
  const mode = values.get('mode')?.toLowerCase();
  return {
    name: values.get('name') || undefined,
    sizeX: plane.width,
    sizeY: plane.height,
    sizeC: planesPerSlice,
    sizeZ: slices,
    sizeT: frames,
    dimensionOrder,
    physical: {
      x: perPixel(plane.resolution.x, lengthUnit),
      y: perPixel(plane.resolution.y ?? plane.resolution.x, values.has('yunit') ? metresPer(values.get('yunit')) : lengthUnit),
      z: slices > 1 && zUnit ? (number(values, 'spacing') ?? 1) * zUnit : undefined,
    },
    timeStep: frames > 1 && interval && interval > 0 && timeUnit ? interval * timeUnit : undefined,
    channelNames: new Array<string>(count).fill(''),
    bands,
    showChannels: count > 1 && mode !== 'color' && mode !== 'grayscale' && mode !== 'gray',
    ifds,
    ...(labels && { labels }),
  };
}
