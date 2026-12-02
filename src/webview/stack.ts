/**
 * Images of channels, Z sections and time points (hyperstacks), as OME-TIFF
 * (ome.ts), ImageJ (imagej.ts) and Leica SCN (leica.ts) describe them: each plane is an IFD of its
 * own, or the samples of one are the channels. tiff.ts shows each Z section at
 * each time point as a page, its channels joined.
 */
import type { BandInfo } from '../shared/protocol';

export interface StackImage {
  /** Its name, where the file gives one. */
  name?: string;
  sizeX: number;
  sizeY: number;
  /** Planes of a Z section at a time point: its channels, unless they are the samples of one plane. */
  sizeC: number;
  sizeZ: number;
  sizeT: number;
  /** The order of the planes in the file, fastest first: XY and C, Z and T in some order (e.g. XYCZT). */
  dimensionOrder: string;
  /** The type of its values, as the metadata names it (OME's PixelType). */
  pixelType?: string;
  /** Size of a pixel, and the distance between Z sections, in metres, where given. */
  physical: { x?: number; y?: number; z?: number };
  /** Time between time points, in seconds, where given. */
  timeStep?: number;
  /** The names of its channels ('' where not given): one per plane of a Z section, or per sample if they are the samples. */
  channelNames: string[];
  /**
   * What the metadata says of each sample of a page of the image (its channels
   * joined, or the samples of its one plane): names, colours, display ranges and
   * what the values measure. Empty if it says nothing of them (an RGB image).
   */
  bands: BandInfo[];
  /** Whether its channels are best shown each in its colour. */
  showChannels: boolean;
  /**
   * Where each plane is, at c + sizeC × (z + sizeZ × t): an IFD (ImageJ: the
   * number of the image), or -1 where it is in another file or not given.
   */
  ifds: number[];
  /** A label of each plane, at the same index, where given ('' where not). */
  labels?: string[];
  acquired?: string;
  /** What else the metadata says of the image, for the info panel (Leica's objective, illumination, …). */
  items?: [string, string][];
}

/**
 * The planes of an image in the order of the file (`dimensionOrder`: XY, then C,
 * Z and T fastest first; XYZCT if it is not such an order): `planeAt` gives the
 * plane (c + sizeC × (z + sizeZ × t)) at a position, `positionOf` the position of a plane.
 */
export function planeOrder(dimensionOrder: string, sizeC: number, sizeZ: number, sizeT: number) {
  const order = /^XY([ZCT])([ZCT])([ZCT])$/.exec(dimensionOrder.toUpperCase());
  const dims = order && new Set(order.slice(1)).size === 3 ? order.slice(1) : ['Z', 'C', 'T'];
  const sizes: Record<string, number> = { C: sizeC, Z: sizeZ, T: sizeT };
  return {
    planeAt(position: number): number {
      const at: Record<string, number> = {};
      for (const dim of dims) {
        at[dim] = position % sizes[dim];
        position = Math.floor(position / sizes[dim]);
      }
      return at.C + sizeC * (at.Z + sizeZ * at.T);
    },
    positionOf(c: number, z: number, t: number): number {
      const at: Record<string, number> = { C: c, Z: z, T: t };
      return at[dims[0]] + sizes[dims[0]] * (at[dims[1]] + sizes[dims[1]] * at[dims[2]]);
    },
  };
}

/** Metres in a unit of length: those of OME (UnitsLength), and the names ImageJ gives them. */
const METRES: Record<string, number> = {
  Ym: 1e24, Zm: 1e21, Em: 1e18, Pm: 1e15, Tm: 1e12, Gm: 1e9, Mm: 1e6, km: 1e3, hm: 1e2, dam: 10, m: 1, dm: 0.1,
  cm: 1e-2, mm: 1e-3, 'µm': 1e-6, 'μm': 1e-6, um: 1e-6, nm: 1e-9, pm: 1e-12, fm: 1e-15, am: 1e-18, zm: 1e-21, ym: 1e-24,
  'Å': 1e-10, thou: 2.54e-5, li: 2.54e-3 / 1.2, in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344,
  ua: 149597870700, ly: 9460730472580800, pc: 3.0856775814913673e16, pt: 0.0254 / 72,
  micron: 1e-6, microns: 1e-6, micrometer: 1e-6, micrometers: 1e-6, micrometre: 1e-6, micrometres: 1e-6,
  nanometer: 1e-9, nanometers: 1e-9, nanometre: 1e-9, nanometres: 1e-9,
  millimeter: 1e-3, millimeters: 1e-3, millimetre: 1e-3, millimetres: 1e-3,
  centimeter: 1e-2, centimeters: 1e-2, centimetre: 1e-2, centimetres: 1e-2,
  meter: 1, meters: 1, metre: 1, metres: 1, inch: 0.0254, inches: 0.0254, A: 1e-10, angstrom: 1e-10,
};

/** Metres in a unit of length, if it is one (a pixel is not). */
export function metresPer(unit: string | undefined): number | undefined {
  if (unit === undefined) return undefined;
  const name = unit.trim();
  return METRES[name] ?? METRES[name.toLowerCase()];
}

/** Seconds in a unit of time: those of OME (UnitsTime), and the names ImageJ gives them. */
const SECONDS: Record<string, number> = {
  Ys: 1e24, Zs: 1e21, Es: 1e18, Ps: 1e15, Ts: 1e12, Gs: 1e9, Ms: 1e6, ks: 1e3, hs: 1e2, das: 10, s: 1, ds: 0.1,
  cs: 1e-2, ms: 1e-3, 'µs': 1e-6, 'μs': 1e-6, us: 1e-6, ns: 1e-9, ps: 1e-12, fs: 1e-15, as: 1e-18, zs: 1e-21, ys: 1e-24,
  min: 60, h: 3600, d: 86400,
  sec: 1, second: 1, seconds: 1, msec: 1e-3, usec: 1e-6, nsec: 1e-9, mins: 60, minute: 60, minutes: 60,
  hr: 3600, hrs: 3600, hour: 3600, hours: 3600, day: 86400, days: 86400,
};

/** Seconds in a unit of time, if it is one. */
export function secondsPer(unit: string | undefined): number | undefined {
  if (unit === undefined) return undefined;
  const name = unit.trim();
  return SECONDS[name] ?? SECONDS[name.toLowerCase()];
}
