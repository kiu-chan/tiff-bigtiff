/**
 * Philips TIFF: whole-slide images exported by Philips' IntelliSite (and others'
 * slides converted through it). The Software tag starts with "Philips", and the
 * description of the first IFD is XML: a DataObject of type DPUfsImport, whose
 * attributes are named after DICOM's. Its pyramid levels are the tiled IFDs of
 * the main chain, each as many tiles as cover it: their sizes include the
 * padding of the last column and row of tiles, so a level's scale comes from its
 * pixel spacing (PixelDataRepresentation), not its size. The label and macro
 * images are base64 JPEGs in the XML (DPScannedImage), or IFDs whose
 * description starts with "Label" or "Macro". Tiles not written (TileByteCounts
 * 0) are white, as the slide's lower levels show them. After OpenSlide's notes
 * on the format.
 */
import { parseXml, type XmlElement, type XmlNode } from '../shared/xml';

export interface PhilipsMetadata {
  /** The size of a pixel of the full-resolution level, in metres. */
  pixelSize?: { x: number; y: number };
  /** The downsample of each level (in the order of the file), from their pixel spacings; [] if not given. */
  downsamples: number[];
  /** Images stored in the XML, as JPEG. */
  images: { name: 'Label' | 'Macro'; jpeg: Uint8Array }[];
  /** What the info panel shows of the slide: barcode, scanner, date, software. */
  items: [string, string][];
}

/** Whether a file is Philips TIFF, from its first IFD's Software and description. */
export function isPhilips(software: string | undefined, description: string | undefined): boolean {
  return (
    !!software?.startsWith('Philips') &&
    !!description &&
    /^(?:\s*<\?xml[^>]*\?>)?\s*<DataObject\s[^>]*ObjectType\s*=\s*["']DPUfsImport["']/.test(description)
  );
}

function children(nodes: readonly XmlNode[], name: string): XmlElement[] {
  return nodes.filter((node): node is XmlElement => node.type === 'element' && node.name === name);
}

function attribute(element: XmlElement, name: string): string | undefined {
  return element.attributes.find(([key]) => key === name)?.[1];
}

function text(element: XmlElement): string {
  return element.children.map((child) => (child.type === 'text' ? child.text : '')).join('');
}

/** The attributes of a DataObject, by name. */
function attributes(object: XmlElement): Map<string, XmlElement> {
  return new Map(children(object.children, 'Attribute').map((element) => [attribute(element, 'Name') ?? '', element]));
}

/** The DataObjects of an attribute that is an array of them. */
function objects(element: XmlElement | undefined): XmlElement[] {
  return element ? children(children(element.children, 'Array')[0]?.children ?? [], 'DataObject') : [];
}

/** The values of an array attribute (IStringArray, IDoubleArray: "a" "b"), or the one value of another. */
function values(element: XmlElement | undefined): string[] {
  if (!element) return [];
  const value = text(element).trim();
  const quoted = [...value.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
  return quoted.length ? quoted : [value];
}

function base64(value: string): Uint8Array | undefined {
  try {
    return Uint8Array.from(atob(value.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** A DICOM date and time (YYYYMMDDHHMMSS.FFFFFF) as YYYY-MM-DD HH:MM:SS. */
function dicomDateTime(value: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})?)?/.exec(value);
  if (!match) return value;
  const [, y, mo, d, h, mi, s] = match;
  return `${y}-${mo}-${d}${h ? ` ${h}:${mi}${s ? `:${s}` : ''}` : ''}`;
}

/** Reads a Philips TIFF's XML; undefined if it is not that. */
export function readPhilips(xml: string): PhilipsMetadata | undefined {
  const root = children(parseXml(xml) ?? [], 'DataObject').find((element) => attribute(element, 'ObjectType') === 'DPUfsImport');
  if (!root) return undefined;
  const top = attributes(root);
  const scanned = objects(top.get('PIM_DP_SCANNED_IMAGES'));
  const result: PhilipsMetadata = { downsamples: [], images: [], items: [] };
  for (const image of scanned) {
    const fields = attributes(image);
    const type = values(fields.get('PIM_DP_IMAGE_TYPE'))[0];
    if (type === 'WSI' && !result.pixelSize) {
      // Rows apart, then columns apart, in millimetres.
      const [row, column] = values(fields.get('DICOM_PIXEL_SPACING')).map(Number);
      if (row > 0 && column > 0) result.pixelSize = { x: column * 1e-3, y: row * 1e-3 };
      const levels = objects(fields.get('PIIM_PIXEL_DATA_REPRESENTATION_SEQUENCE')).map((representation) => {
        const at = attributes(representation);
        return {
          number: Number(values(at.get('PIIM_PIXEL_DATA_REPRESENTATION_NUMBER'))[0]),
          spacing: Number(values(at.get('DICOM_PIXEL_SPACING'))[0]),
        };
      });
      const base = levels.find((level) => level.number === 0)?.spacing;
      const downsamples: number[] = [];
      for (const { number, spacing } of levels) {
        if (Number.isInteger(number) && number >= 0 && base && spacing > 0) downsamples[number] = spacing / base;
      }
      // Each level once, from full resolution, each smaller than the one before.
      const valid =
        downsamples.length > 0 &&
        downsamples[0] === 1 &&
        downsamples.every((downsample, i) => downsample !== undefined && (i === 0 || downsample > downsamples[i - 1]));
      if (valid) result.downsamples = downsamples;
    } else if (type === 'LABELIMAGE' || type === 'MACROIMAGE') {
      const data = fields.get('PIM_DP_IMAGE_DATA');
      const jpeg = data && base64(text(data));
      if (jpeg && jpeg.length > 4) result.images.push({ name: type === 'LABELIMAGE' ? 'Label' : 'Macro', jpeg });
    }
  }
  const value = (name: string) => values(top.get(name)).filter((v) => v.trim());
  const barcode = value('PIM_DP_UFS_BARCODE')[0];
  const decoded = barcode && base64(barcode);
  if (barcode) result.items.push(['Barcode', decoded ? new TextDecoder().decode(decoded) : barcode]);
  const acquired = value('DICOM_ACQUISITION_DATETIME')[0];
  if (acquired) result.items.push(['Acquired', dicomDateTime(acquired)]);
  const scanner = [...value('DICOM_MANUFACTURER'), ...value('DICOM_MANUFACTURERS_MODEL_NAME')].join(' ');
  if (scanner) result.items.push(['Scanner', scanner]);
  const serial = value('DICOM_DEVICE_SERIAL_NUMBER')[0];
  if (serial) result.items.push(['Serial number', serial]);
  const software = value('DICOM_SOFTWARE_VERSIONS');
  if (software.length) result.items.push(['Software versions', software.join(', ')]);
  return result;
}

/** Width, height and components of a JPEG, from its frame header; undefined if it has none. */
export function jpegSize(jpeg: Uint8Array): { width: number; height: number; components: number } | undefined {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;
  let at = 2;
  while (at + 4 <= jpeg.length) {
    if (jpeg[at] !== 0xff) return undefined;
    const marker = jpeg[at + 1];
    if (marker === 0xff) {
      at++; // fill byte
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = (jpeg[at + 2] << 8) | jpeg[at + 3];
    // Start of frame: any but DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 10 > jpeg.length) return undefined;
      return { height: (jpeg[at + 5] << 8) | jpeg[at + 6], width: (jpeg[at + 7] << 8) | jpeg[at + 8], components: jpeg[at + 9] };
    }
    at += 2 + length;
  }
  return undefined;
}

/**
 * A TIFF file of one strip that is a JPEG (grey, or YCbCr as JFIF stores it), so
 * that it is read as any page is. Undefined if it is not such a JPEG.
 */
export function tiffOfJpeg(jpeg: Uint8Array): ArrayBuffer | undefined {
  const size = jpegSize(jpeg);
  if (!size || (size.components !== 1 && size.components !== 3) || !size.width || !size.height) return undefined;
  const { width, height, components } = size;
  const entries: [number, number, number, number][] = [
    // tag, type (3 SHORT, 4 LONG), count, value
    [256, 4, 1, width],
    [257, 4, 1, height],
    [258, 3, components, components === 1 ? 8 : 0], // three SHORTs are stored after the IFD
    [259, 3, 1, 7],
    [262, 3, 1, components === 1 ? 1 : 6],
    [273, 4, 1, 0], // set below
    [277, 3, 1, components],
    [278, 4, 1, height],
    [279, 4, 1, jpeg.length],
    [284, 3, 1, 1],
  ];
  const ifdSize = 2 + entries.length * 12 + 4;
  const bitsAt = 8 + ifdSize;
  const dataAt = bitsAt + 6 + ((bitsAt + 6) % 2);
  if (components === 3) entries[2][3] = bitsAt;
  entries[5][3] = dataAt;
  const buffer = new ArrayBuffer(dataAt + jpeg.length);
  const view = new DataView(buffer);
  view.setUint16(0, 0x4949);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, entries.length, true);
  entries.forEach(([tag, type, count, value], i) => {
    const at = 10 + i * 12;
    view.setUint16(at, tag, true);
    view.setUint16(at + 2, type, true);
    view.setUint32(at + 4, count, true);
    if (type === 3 && count === 1) view.setUint16(at + 8, value, true);
    else view.setUint32(at + 8, value, true);
  });
  for (let i = 0; i < 3; i++) view.setUint16(bitsAt + 2 * i, 8, true);
  new Uint8Array(buffer, dataAt).set(jpeg);
  return buffer;
}
