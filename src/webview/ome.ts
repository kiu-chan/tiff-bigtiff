/**
 * OME-TIFF: the OME-XML in the description of a file's first IFD says what its
 * images (series) are, their channels, Z sections and time points, which IFD
 * holds each plane (TiffData), the channels' names and colours, and the size of
 * a pixel. After the OME-TIFF specification and OME schema 2016-06.
 */
import { parseXml, type XmlElement, type XmlNode } from '../shared/xml';
import { metresPer, planeOrder, secondsPer, type StackImage } from './stack';

interface OmeChannel {
  name?: string;
  /** Its colour, where given (Color, a signed 32-bit RGBA integer). */
  color?: [number, number, number];
  /** 3 for RGB channels, stored as the samples of a pixel. */
  samplesPerPixel: number;
}

export interface OmeMetadata {
  images: StackImage[];
  /** Whether some planes are in other files (a multi-file OME-TIFF), or all metadata is (BinaryOnly). */
  elsewhere: boolean;
}

/** The name of an element without its namespace prefix. */
function localName(element: XmlElement): string {
  return element.name.slice(element.name.indexOf(':') + 1);
}

function elements(nodes: readonly XmlNode[], name: string): XmlElement[] {
  return nodes.filter((node): node is XmlElement => node.type === 'element' && localName(node) === name);
}

function attribute(element: XmlElement, name: string): string | undefined {
  return element.attributes.find(([key]) => key === name)?.[1];
}

function count(element: XmlElement, name: string, fallback = 1): number {
  const value = Number(attribute(element, name));
  return Number.isInteger(value) && value >= 1 ? value : fallback;
}

function index(element: XmlElement, name: string): number | undefined {
  const value = attribute(element, name);
  if (value === undefined) return undefined;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : undefined;
}

function text(element: XmlElement): string {
  return element.children.map((child) => (child.type === 'text' ? child.text : '')).join('').trim();
}

/** A length in metres, from a value and its unit (micrometres by default). */
function length(element: XmlElement, name: string): number | undefined {
  const value = Number(attribute(element, name));
  const unit = metresPer(attribute(element, `${name}Unit`) ?? 'µm');
  return Number.isFinite(value) && value > 0 && unit ? value * unit : undefined;
}

/** A time in seconds, from a value and its unit (seconds by default). */
function time(element: XmlElement, name: string): number | undefined {
  const value = Number(attribute(element, name));
  const unit = secondsPer(attribute(element, `${name}Unit`) ?? 's');
  return Number.isFinite(value) && value > 0 && unit ? value * unit : undefined;
}

/** An RGBA colour of OME (a signed 32-bit integer, red in its top byte) as red, green and blue. */
export function omeColor(value: string | undefined): [number, number, number] | undefined {
  const number = Number(value);
  if (value === undefined || value.trim() === '' || !Number.isInteger(number)) return undefined;
  const rgba = number >>> 0;
  return [(rgba >>> 24) & 255, (rgba >>> 16) & 255, (rgba >>> 8) & 255];
}

/** Whether a text is OME-XML. */
export function isOmeXml(description: string): boolean {
  return /^(?:\s*<\?xml[^>]*\?>)?\s*(?:<!--[\s\S]*?-->\s*)*<(?:\w+:)?OME[\s>]/.test(description);
}

/**
 * Reads OME-XML: its images, and where their planes are. `fileName` is the name
 * of the file (without its folder), which TiffData may name; planes of other
 * files are not mapped. Undefined if it is not OME-XML.
 */
export function readOme(xml: string, fileName?: string): OmeMetadata | undefined {
  const root = elements(parseXml(xml) ?? [], 'OME')[0];
  if (!root) return undefined;
  const uuid = attribute(root, 'UUID');
  let elsewhere = elements(root.children, 'BinaryOnly').length > 0;
  const images: StackImage[] = [];
  /** IFDs taken so far, for images that do not say where their planes are. */
  let nextIfd = 0;
  for (const image of elements(root.children, 'Image')) {
    const pixels = elements(image.children, 'Pixels')[0];
    if (!pixels) continue;
    const declaredC = count(pixels, 'SizeC');
    const channels = elements(pixels.children, 'Channel').map(
      (channel): OmeChannel => ({
        name: attribute(channel, 'Name') || undefined,
        color: omeColor(attribute(channel, 'Color')),
        samplesPerPixel: count(channel, 'SamplesPerPixel'),
      }),
    );
    // SizeC counts samples: an RGB channel is three, in one plane.
    const sizeC = channels.length && channels.reduce((sum, c) => sum + c.samplesPerPixel, 0) === declaredC ? channels.length : declaredC;
    while (channels.length < sizeC) channels.push({ samplesPerPixel: 1 });
    channels.length = sizeC;
    const sizeZ = count(pixels, 'SizeZ');
    const sizeT = count(pixels, 'SizeT');
    const dimensionOrder = attribute(pixels, 'DimensionOrder') ?? '';
    const planes = sizeC * sizeZ * sizeT;
    const { planeAt, positionOf } = planeOrder(dimensionOrder, sizeC, sizeZ, sizeT);

    const ifds = new Array<number>(planes).fill(-1);
    const tiffData = elements(pixels.children, 'TiffData');
    if (tiffData.length === 0) {
      // Not said: the planes follow those of the images before, in the dimension order.
      for (let p = 0; p < planes; p++) ifds[planeAt(p)] = nextIfd + p;
    }
    for (const data of tiffData) {
      const file = elements(data.children, 'UUID')[0];
      const here =
        !file || (uuid ? text(file) === uuid : !fileName || !attribute(file, 'FileName') || attribute(file, 'FileName') === fileName);
      const ifd = index(data, 'IFD');
      const first = positionOf(index(data, 'FirstC') ?? 0, index(data, 'FirstZ') ?? 0, index(data, 'FirstT') ?? 0);
      const planeCount = count(data, 'PlaneCount', ifd === undefined && tiffData.length === 1 ? planes : 1);
      if (!here) {
        elsewhere = true;
        continue;
      }
      for (let k = 0; k < planeCount && first + k < planes; k++) {
        ifds[planeAt(first + k)] = (ifd ?? 0) + k;
      }
    }
    nextIfd = ifds.reduce((next, ifd) => Math.max(next, ifd + 1), nextIfd);
    const acquired = elements(image.children, 'AcquisitionDate')[0];
    // The samples of a plane's page: its channels, or the samples of its one channel (RGB: nothing said of them).
    const samples = sizeC > 1 || channels[0].samplesPerPixel === 1 ? channels : [];
    images.push({
      name: attribute(image, 'Name') || undefined,
      sizeX: count(pixels, 'SizeX'),
      sizeY: count(pixels, 'SizeY'),
      sizeC,
      sizeZ,
      sizeT,
      dimensionOrder,
      pixelType: attribute(pixels, 'Type'),
      physical: { x: length(pixels, 'PhysicalSizeX'), y: length(pixels, 'PhysicalSizeY'), z: length(pixels, 'PhysicalSizeZ') },
      timeStep: time(pixels, 'TimeIncrement'),
      channelNames: channels.map((channel) => channel.name ?? ''),
      bands: samples.map((channel) => ({
        ...(channel.name && { name: channel.name }),
        ...(channel.color && { color: channel.color }),
      })),
      showChannels: true,
      ifds,
      acquired: (acquired && text(acquired)) || undefined,
    });
  }
  return { images, elsewhere };
}
