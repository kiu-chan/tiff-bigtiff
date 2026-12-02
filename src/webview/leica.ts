/**
 * Leica SCN (SCN400 and SCN400F scanners): a BigTIFF whose first IFD's
 * description is XML (namespace http://www.leica-microsystems.com/scn/2010/10/01,
 * or 2010/03/10). It describes a collection (the slide, its size in nanometres)
 * of images: a macro image of the whole slide, and the regions scanned, each
 * placed on the slide (view: size and offset in nanometres). Each image lists
 * its dimensions: a resolution (r, 0 the full one), a channel (c, for
 * fluorescence: each in its own IFD) and a focal plane (z), and the IFD that
 * holds it. Nothing in the IFDs themselves says which belongs to which.
 * After OpenSlide's notes on the format.
 */
import type { BandInfo } from '../shared/protocol';
import { parseXml, type XmlElement, type XmlNode } from '../shared/xml';
import type { StackImage } from './stack';

export interface LeicaImage extends StackImage {
  /** The IFDs of each plane's reduced resolutions (r = 1, 2, …), at the index of its IFD in `ifds`. */
  levels: number[][];
  /** Whether it is the macro image (the whole slide, at low resolution). */
  macro: boolean;
}

export interface LeicaMetadata {
  /** The regions scanned, then the macro images. */
  images: LeicaImage[];
  /** What the info panel shows of the slide: its barcode and name. */
  items: [string, string][];
}

/** Whether a description is Leica's XML. */
export function isLeica(description: string): boolean {
  return /^(?:\s*<\?xml[^>]*\?>)?\s*<(?:\w+:)?scn\b[^>]*["']http:\/\/www\.leica-microsystems\.com\/scn\/20/.test(description);
}

function localName(element: XmlElement): string {
  return element.name.slice(element.name.indexOf(':') + 1);
}

function children(element: XmlElement | undefined, name: string): XmlElement[] {
  return (element?.children ?? []).filter((node: XmlNode): node is XmlElement => node.type === 'element' && localName(node) === name);
}

function child(element: XmlElement | undefined, ...path: string[]): XmlElement | undefined {
  let at = element;
  for (const name of path) at = children(at, name)[0];
  return at;
}

function attribute(element: XmlElement | undefined, name: string): string | undefined {
  return element?.attributes.find(([key]) => key === name)?.[1];
}

function number(element: XmlElement | undefined, name: string, fallback = NaN): number {
  const value = attribute(element, name);
  return value === undefined || value.trim() === '' ? fallback : Number(value);
}

function text(element: XmlElement | undefined): string {
  return (element?.children ?? []).map((node) => (node.type === 'text' ? node.text : '')).join('').trim();
}

/** A colour written #rrggbb. */
function hexColor(value: string | undefined): [number, number, number] | undefined {
  const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value?.trim() ?? '');
  return match ? [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)] : undefined;
}

/** Reads Leica's XML; undefined if it is not that, or describes no image. */
export function readLeica(xml: string): LeicaMetadata | undefined {
  const root = (parseXml(xml) ?? []).find((node): node is XmlElement => node.type === 'element' && localName(node) === 'scn');
  const collection = child(root, 'collection');
  if (!root || !collection) return undefined;
  const slide = { width: number(collection, 'sizeX'), height: number(collection, 'sizeY') };
  const regions: LeicaImage[] = [];
  const macros: LeicaImage[] = [];
  for (const image of children(collection, 'image')) {
    const pixels = child(image, 'pixels');
    const dimensions = children(pixels, 'dimension')
      .map((dimension) => ({
        width: number(dimension, 'sizeX'),
        height: number(dimension, 'sizeY'),
        r: number(dimension, 'r', 0),
        c: number(dimension, 'c', 0),
        z: number(dimension, 'z', 0),
        ifd: number(dimension, 'ifd'),
      }))
      .filter((d) => [d.r, d.c, d.z, d.ifd].every((v) => Number.isInteger(v) && v >= 0));
    const full = dimensions.filter((d) => d.r === 0);
    if (full.length === 0) continue;
    const sizeC = Math.max(...dimensions.map((d) => d.c)) + 1;
    const sizeZ = Math.max(...dimensions.map((d) => d.z)) + 1;
    const ifds = new Array<number>(sizeC * sizeZ).fill(-1);
    const levels = Array.from({ length: sizeC * sizeZ }, () => [] as number[]);
    for (const d of full) ifds[d.c + sizeC * d.z] = d.ifd;
    for (const d of dimensions.filter((d) => d.r > 0).sort((a, b) => a.r - b.r)) levels[d.c + sizeC * d.z].push(d.ifd);
    const width = number(pixels, 'sizeX', full[0].width);
    const height = number(pixels, 'sizeY', full[0].height);

    // Where it is on the slide, in nanometres; the macro image is all of it.
    const view = child(image, 'view');
    const placed = { x: number(view, 'offsetX', 0), y: number(view, 'offsetY', 0), width: number(view, 'sizeX'), height: number(view, 'sizeY') };
    const macro = placed.x === 0 && placed.y === 0 && placed.width === slide.width && placed.height === slide.height;
    const spacingZ = number(view, 'spacingZ', 0);

    const settings = child(image, 'scanSettings');
    const illumination = child(settings, 'illuminationSettings');
    const channels = children(child(settings, 'channelSettings'), 'channel');
    const channelAt = (c: number) => channels.find((channel) => number(channel, 'index') === c);
    // "405|Empty": the fluorescence cube, then the filter.
    const channelNames = Array.from({ length: sizeC }, (_, c) => (attribute(channelAt(c), 'name') ?? '').split('|')[0].trim());
    const bands: BandInfo[] = channels.length
      ? Array.from({ length: sizeC }, (_, c) => {
          const color = hexColor(attribute(channelAt(c), 'rgb'));
          return { ...(channelNames[c] && { name: channelNames[c] }), ...(color && { color }) };
        })
      : [];

    const items: [string, string][] = [];
    const objective = Number(text(child(settings, 'objectiveSettings', 'objective')));
    if (objective > 0) items.push(['Objective', `${Number(objective.toPrecision(4))}×`]);
    const aperture = text(child(illumination, 'numericalAperture'));
    if (aperture) items.push(['Numerical aperture', aperture]);
    const source = text(child(illumination, 'illuminationSource'));
    if (source) items.push(['Illumination', source]);
    const device = child(image, 'device');
    // "Leica SCN400;Leica SCN": the scanner, then its software.
    const model = attribute(device, 'model')?.split(';')[0].trim();
    if (model) items.push(['Scanner', [model, attribute(device, 'version')?.split(';')[0].trim()].filter(Boolean).join(' ')]);
    if (!macro && Number.isFinite(placed.x) && Number.isFinite(placed.y)) {
      items.push(['Position on the slide', `${(placed.x / 1e6).toFixed(2)} mm, ${(placed.y / 1e6).toFixed(2)} mm`]);
    }

    // Metres from nanometres by dividing (500 nm: 5e-7 exactly, not 5.000000000000001e-7).
    const perPixel = (nanometres: number, pixels: number) => (nanometres > 0 && pixels > 0 ? nanometres / pixels / 1e9 : undefined);
    const entry: LeicaImage = {
      sizeX: width,
      sizeY: height,
      sizeC,
      sizeZ,
      sizeT: 1,
      dimensionOrder: 'XYCZT',
      physical: {
        x: perPixel(placed.width, width),
        y: perPixel(placed.height, height),
        z: sizeZ > 1 && spacingZ > 0 ? spacingZ / 1e9 : undefined,
      },
      channelNames,
      bands,
      showChannels: true,
      ifds,
      levels,
      macro,
      acquired: text(child(image, 'creationDate')) || undefined,
      items,
    };
    (macro ? macros : regions).push(entry);
  }
  if (regions.length + macros.length === 0) return undefined;
  regions.forEach((image, i) => (image.name = `Region ${i + 1}`));
  // A fluorescence scanner takes a brightfield macro image and a fluorescence one.
  macros.forEach((image) => {
    const fluorescence = image.items?.some(([key, value]) => key === 'Illumination' && value === 'fluorescence');
    image.name = macros.length > 1 && fluorescence ? 'Macro (fluorescence)' : 'Macro';
  });

  const items: [string, string][] = [];
  const barcode = text(child(collection, 'barcode'));
  if (barcode) {
    // Base64 in the 2010/10/01 schema.
    let decoded = barcode;
    if (/scn\/2010\/10\/01/.test(attribute(root, 'xmlns') ?? '')) {
      try {
        decoded = new TextDecoder().decode(Uint8Array.from(atob(barcode), (c) => c.charCodeAt(0)));
      } catch {
        // Not base64 after all.
      }
    }
    items.push(['Barcode', decoded]);
  }
  const name = attribute(collection, 'name');
  if (name) items.push(['Slide', name]);
  return { images: [...regions, ...macros], items };
}
