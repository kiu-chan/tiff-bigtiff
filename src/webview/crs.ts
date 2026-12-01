/**
 * Coordinate reference systems of GeoTIFF files: how their map coordinates
 * convert to latitude and longitude. Systems given as EPSG codes are looked
 * up in a table made from the EPSG dataset (epsg-data.ts); user-defined ones
 * are read from their GeoKeys.
 */
import type { Datum, LatLonConversion } from '../shared/protocol';
import type { Projection } from '../shared/projections';
import { ELLIPSOIDS, GEOGRAPHIC, PRIME_MERIDIANS, PROJECTED, PROJECTIONS, SHIFTS, UNITS } from './epsg-data';

export type GeoKeys = Map<number, number | string | number[]>;

const enum Key {
  GeographicType = 2048,
  GeogCitation = 2049,
  GeogGeodeticDatum = 2050,
  GeogPrimeMeridian = 2051,
  GeogAngularUnits = 2054,
  GeogAngularUnitSize = 2055,
  GeogEllipsoid = 2056,
  GeogSemiMajorAxis = 2057,
  GeogSemiMinorAxis = 2058,
  GeogInvFlattening = 2059,
  GeogAzimuthUnits = 2060,
  GeogPrimeMeridianLong = 2061,
  GeogToWgs84 = 2062,
  ProjectedCSType = 3072,
  Projection = 3074,
  ProjCoordTrans = 3075,
  ProjLinearUnits = 3076,
  ProjLinearUnitSize = 3077,
  ProjStdParallel1 = 3078,
  ProjStdParallel2 = 3079,
  ProjNatOriginLong = 3080,
  ProjNatOriginLat = 3081,
  ProjFalseEasting = 3082,
  ProjFalseNorthing = 3083,
  ProjFalseOriginLong = 3084,
  ProjFalseOriginLat = 3085,
  ProjFalseOriginEasting = 3086,
  ProjFalseOriginNorthing = 3087,
  ProjCenterLong = 3088,
  ProjCenterLat = 3089,
  ProjCenterEasting = 3090,
  ProjCenterNorthing = 3091,
  ProjScaleAtNatOrigin = 3092,
  ProjScaleAtCenter = 3093,
  ProjAzimuthAngle = 3094,
  ProjStraightVertPoleLong = 3095,
  ProjRectifiedGridAngle = 3096,
}

const USER_DEFINED = 32767;

// ---------------------------------------------------------------------------
// The EPSG table, read on first use.

interface Shift {
  toWgs84: number[] | null;
  accuracy?: number;
}

interface GeographicEntry extends Shift {
  datum: number;
  ellipsoid: number;
  pm: number;
  name: string;
}

interface Tables {
  ellipsoids: Map<number, { a: number; f: number }>;
  meridians: Map<number, number>;
  geographic: Map<number, GeographicEntry>;
  /** Datum code → the first geographic system on it. */
  byDatum: Map<number, number>;
  projections: string[];
  shifts: Shift[];
  /** Runs of projected systems: first code, count, base geographic system, unit, first projection, shift (NaN: the base system's). */
  projected: number[][];
}

let tables: Tables | undefined;

function lines(text: string): string[][] {
  return text.split('\n').map((line) => line.split(':'));
}

/** A shift to WGS 84 as the table writes it: '' (none known), '=' (none needed), or Helmert parameters "~" accuracy. */
function readShift(text: string): Shift {
  const [params, accuracy] = text.split('~');
  return {
    toWgs84: text === '=' ? [] : params ? params.split(',').map(Number) : null,
    ...(accuracy && { accuracy: +accuracy }),
  };
}

function loadTables(): Tables {
  if (tables) return tables;
  const ellipsoids = new Map<number, { a: number; f: number }>();
  for (const [code, a, invf] of lines(ELLIPSOIDS)) {
    ellipsoids.set(+code, { a: +a, f: +invf ? 1 / +invf : 0 });
  }
  const meridians = new Map<number, number>();
  for (const [code, longitude] of lines(PRIME_MERIDIANS)) meridians.set(+code, +longitude);
  const geographic = new Map<number, GeographicEntry>();
  const byDatum = new Map<number, number>();
  for (const [code, datum, ellipsoid, pm, shift, ...name] of lines(GEOGRAPHIC)) {
    geographic.set(+code, { datum: +datum, ellipsoid: +ellipsoid, pm: +pm || 0, ...readShift(shift), name: name.join(':') });
    if (datum && !byDatum.has(+datum)) byDatum.set(+datum, +code);
  }
  tables = {
    ellipsoids,
    meridians,
    geographic,
    byDatum,
    projections: PROJECTIONS.split('\n'),
    shifts: SHIFTS.split('\n').map(readShift),
    projected: PROJECTED.split('\n').map((line) => line.split(',').map((v) => (v === '' ? NaN : +v))),
  };
  return tables;
}

/** The datum of an EPSG geographic system. */
function epsgDatum(code: number): Datum | null {
  const t = loadTables();
  const entry = t.geographic.get(code);
  const ellipsoid = entry && t.ellipsoids.get(entry.ellipsoid);
  if (!entry || !ellipsoid) return null;
  return { name: entry.name, ...ellipsoid, pm: entry.pm, toWgs84: entry.toWgs84, ...(entry.accuracy !== undefined && { accuracy: entry.accuracy }) };
}

/** A projection of the table, with its lengths converted to metres. */
function tableProjection(text: string, unit: number): Projection | null {
  const v = text.slice(1).split(',').map(Number);
  const m = (value: number) => value * unit;
  switch (text[0]) {
    case 'T':
    case 'U':
      return { method: 'tm', lat0: v[0], lon0: v[1], k0: v[2], fe: m(v[3]), fn: m(v[4]), ...(text[0] === 'U' && { westSouth: true }) };
    case 'M':
      return { method: 'mercator', lon0: v[1], k0: v[2], fe: m(v[3]), fn: m(v[4]) };
    case 'N':
      return { method: 'mercator', lat1: v[0], lon0: v[1], fe: m(v[2]), fn: m(v[3]) };
    case 'L':
    case 'W':
      return { method: 'lcc', lat0: v[0], lon0: v[1], k0: v[2], fe: m(v[3]), fn: m(v[4]), ...(text[0] === 'W' && { west: true }) };
    case 'K':
      return { method: 'lcc', lat0: v[0], lon0: v[1], lat1: v[2], lat2: v[3], fe: m(v[4]), fn: m(v[5]) };
    case 'A':
      return { method: 'albers', lat0: v[0], lon0: v[1], lat1: v[2], lat2: v[3], fe: m(v[4]), fn: m(v[5]) };
    case 'Z':
    case 'Y':
      return { method: 'laea', lat0: v[0], lon0: v[1], fe: m(v[2]), fn: m(v[3]), ...(text[0] === 'Y' && { spherical: true }) };
    case 'P':
      return { method: 'polar', lat0: v[0], lon0: v[1], k0: v[2], fe: m(v[3]), fn: m(v[4]) };
    case 'Q':
      return { method: 'polar', lat1: v[0], lon0: v[1], fe: m(v[2]), fn: m(v[3]) };
    case 'S':
      return { method: 'stereo', lat0: v[0], lon0: v[1], k0: v[2], fe: m(v[3]), fn: m(v[4]) };
    case 'H':
    case 'B':
      return { method: 'hotine', latc: v[0], lonc: v[1], alpha: v[2], gamma: v[3], kc: v[4], fe: m(v[5]), fn: m(v[6]), centre: text[0] === 'B' };
  }
  return null;
}

/** An EPSG projected system: its projection, the metres in a unit of its coordinates, and its datum. */
export function epsgProjected(code: number): { projection: Projection; unit: number; datum: Datum } | null {
  const t = loadTables();
  // Binary search of the runs.
  let lo = 0;
  let hi = t.projected.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [first, count, base, unitIndex, param, shift] = t.projected[mid];
    if (code < first) {
      hi = mid - 1;
    } else if (code >= first + count) {
      lo = mid + 1;
    } else {
      const unit = UNITS[unitIndex];
      const projection = tableProjection(t.projections[param + code - first], unit);
      const datum = epsgDatum(base);
      if (!projection || !datum) return null;
      if (Number.isNaN(shift)) return { projection, unit, datum };
      // The shift chosen for the area of this system.
      const { accuracy: _, ...rest } = datum;
      return { projection, unit, datum: { ...rest, ...t.shifts[shift] } };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Reading the GeoKeys.

/** Metres per unit of the linear units of EPSG (ProjLinearUnitsGeoKey). */
const LINEAR_UNITS: Record<number, number> = {
  9001: 1,
  9002: 0.3048,
  9003: 1200 / 3937,
  9005: 0.3047972654,
  9031: 1.0000135965,
  9036: 1000,
  9037: 0.9143917962,
  9039: 0.201166195164,
  9040: 0.9143984146160287,
  9041: 0.3047994715386762,
  9042: 20.116765121552632,
  9084: 0.9143985307444408,
  9094: 0.3047997101815088,
  9098: 0.201168,
  9301: 20.116756,
};

/** Degrees per unit of the angular units of EPSG (GeogAngularUnitsGeoKey). */
const ANGULAR_UNITS: Record<number, number> = {
  9101: 180 / Math.PI,
  9102: 1,
  9103: 1 / 60,
  9104: 1 / 3600,
  9105: 0.9,
  9106: 0.9,
  9109: 180 / Math.PI / 1e6,
  9122: 1,
};

function numberKey(keys: GeoKeys, key: number): number | undefined {
  const value = keys.get(key);
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'number' && Number.isFinite(first) ? first : undefined;
}

function textKey(keys: GeoKeys, key: number): string {
  const value = keys.get(key);
  return typeof value === 'string' ? value : '';
}

/** Degrees per unit of an angular unit key, with its size key for user-defined units; undefined when unknown. */
function angularUnit(keys: GeoKeys, key: number, sizeKey: number): number | undefined {
  const code = numberKey(keys, key);
  if (code === undefined) return 1;
  if (code === USER_DEFINED) {
    const size = numberKey(keys, sizeKey);
    return size && size > 0 ? (size * 180) / Math.PI : undefined;
  }
  return ANGULAR_UNITS[code];
}

/** Metres per unit of the projected coordinates; undefined when unknown. */
function linearUnit(keys: GeoKeys): number | undefined {
  const code = numberKey(keys, Key.ProjLinearUnits);
  if (code === undefined) return 1;
  if (code === USER_DEFINED) {
    const size = numberKey(keys, Key.ProjLinearUnitSize);
    return size && size > 0 ? size : undefined;
  }
  return LINEAR_UNITS[code];
}

/** The datum of the geographic system the GeoKeys give, by code or by parts. */
function geoKeyDatum(keys: GeoKeys): Datum | null {
  const t = loadTables();
  const code = numberKey(keys, Key.GeographicType);
  let datum: Datum | null = null;
  if (code !== undefined && code !== USER_DEFINED) {
    datum = epsgDatum(code);
  }
  if (!datum) {
    const datumCode = numberKey(keys, Key.GeogGeodeticDatum);
    const byDatum = datumCode !== undefined ? t.byDatum.get(datumCode) : undefined;
    if (byDatum !== undefined) datum = epsgDatum(byDatum);
  }
  if (!datum) {
    // A user-defined datum: its ellipsoid, prime meridian, and perhaps its shift to WGS 84.
    let ellipsoid = t.ellipsoids.get(numberKey(keys, Key.GeogEllipsoid) ?? 0);
    const a = numberKey(keys, Key.GeogSemiMajorAxis);
    if (!ellipsoid && a && a > 0) {
      const invf = numberKey(keys, Key.GeogInvFlattening);
      const b = numberKey(keys, Key.GeogSemiMinorAxis);
      const f = invf !== undefined ? (invf > 0 ? 1 / invf : 0) : b && b > 0 && b <= a ? (a - b) / a : undefined;
      if (f !== undefined) ellipsoid = { a, f };
    }
    if (!ellipsoid) return null;
    const unit = angularUnit(keys, Key.GeogAngularUnits, Key.GeogAngularUnitSize) ?? 1;
    const pmCode = numberKey(keys, Key.GeogPrimeMeridian);
    const pmLong = numberKey(keys, Key.GeogPrimeMeridianLong);
    const pm = pmCode !== undefined && pmCode !== USER_DEFINED ? (t.meridians.get(pmCode) ?? 0) : (pmLong ?? 0) * unit;
    const name = textKey(keys, Key.GeogCitation).replace(/^GCS Name = |\|.*$/g, '').trim();
    datum = { name: name || 'a user-defined datum', ...ellipsoid, pm, toWgs84: null };
  }
  return withFileShift(keys, datum);
}

/** The datum with the shift to WGS 84 that the file gives itself (GeoTIFF 1.1), if it gives one. */
function withFileShift(keys: GeoKeys, datum: Datum): Datum {
  const shift = keys.get(Key.GeogToWgs84);
  const values = Array.isArray(shift) ? shift : typeof shift === 'number' ? [shift] : [];
  if ((values.length !== 3 && values.length !== 7) || !values.every(Number.isFinite)) return datum;
  const { accuracy: _, ...rest } = datum;
  return { ...rest, toWgs84: values.every((v) => v === 0) ? [] : values };
}

/** The first of these keys the file has. */
function firstKey(keys: GeoKeys, list: number[], unit: number, fallback?: number): number | undefined {
  for (const key of list) {
    const value = numberKey(keys, key);
    if (value !== undefined) return value * unit;
  }
  return fallback;
}

/** A user-defined projection: ProjCoordTransGeoKey and its parameters (libgeotiff's order of fallbacks). */
function geoKeyProjection(keys: GeoKeys, unit: number): Projection | null {
  const deg = angularUnit(keys, Key.GeogAngularUnits, Key.GeogAngularUnitSize);
  const azimuthUnit = keys.has(Key.GeogAzimuthUnits) ? angularUnit(keys, Key.GeogAzimuthUnits, Key.GeogAngularUnitSize) : deg;
  if (deg === undefined || azimuthUnit === undefined) return null;
  const angle = (list: number[], fallback?: number) => firstKey(keys, list, deg, fallback);
  const length = (list: number[]) => firstKey(keys, list, unit, 0)!;
  const lat = (...first: number[]) => angle([...first, Key.ProjNatOriginLat, Key.ProjFalseOriginLat, Key.ProjCenterLat], 0)!;
  const lon = (...first: number[]) => angle([...first, Key.ProjNatOriginLong, Key.ProjFalseOriginLong, Key.ProjCenterLong], 0)!;
  const fe = length([Key.ProjFalseEasting, Key.ProjFalseOriginEasting, Key.ProjCenterEasting]);
  const fn = length([Key.ProjFalseNorthing, Key.ProjFalseOriginNorthing, Key.ProjCenterNorthing]);
  const scale = (...list: number[]) => firstKey(keys, list, 1, 1)!;
  switch (numberKey(keys, Key.ProjCoordTrans)) {
    case 1: // Transverse Mercator
    case 27: // Transverse Mercator (South Orientated)
      return {
        method: 'tm',
        lat0: lat(),
        lon0: lon(),
        k0: scale(Key.ProjScaleAtNatOrigin, Key.ProjScaleAtCenter),
        fe,
        fn,
        ...(numberKey(keys, Key.ProjCoordTrans) === 27 && { westSouth: true }),
      };
    case 7: {
      // Mercator: variant B when it has a standard parallel.
      const lat1 = angle([Key.ProjStdParallel1]);
      return lat1 !== undefined
        ? { method: 'mercator', lat1, lon0: lon(), fe, fn }
        : { method: 'mercator', lon0: lon(), k0: scale(Key.ProjScaleAtNatOrigin, Key.ProjScaleAtCenter), fe, fn };
    }
    case 8: // Lambert Conformal Conic (2SP)
      return {
        method: 'lcc',
        lat0: lat(Key.ProjFalseOriginLat),
        lon0: lon(Key.ProjFalseOriginLong),
        lat1: angle([Key.ProjStdParallel1], 0)!,
        lat2: angle([Key.ProjStdParallel2, Key.ProjStdParallel1], 0)!,
        fe: length([Key.ProjFalseOriginEasting, Key.ProjFalseEasting, Key.ProjCenterEasting]),
        fn: length([Key.ProjFalseOriginNorthing, Key.ProjFalseNorthing, Key.ProjCenterNorthing]),
      };
    case 9: // Lambert Conformal Conic (1SP)
      return { method: 'lcc', lat0: lat(), lon0: lon(), k0: scale(Key.ProjScaleAtNatOrigin, Key.ProjScaleAtCenter), fe, fn };
    case 10: // Lambert Azimuthal Equal Area
      return { method: 'laea', lat0: lat(Key.ProjCenterLat), lon0: lon(Key.ProjCenterLong), fe, fn };
    case 11: // Albers Equal Area
      return {
        method: 'albers',
        lat0: lat(),
        lon0: lon(),
        lat1: angle([Key.ProjStdParallel1], 0)!,
        lat2: angle([Key.ProjStdParallel2, Key.ProjStdParallel1], 0)!,
        fe,
        fn,
      };
    case 15: {
      // Polar Stereographic: variant A at a pole, otherwise variant B with that latitude as its standard parallel.
      const latitude = angle([Key.ProjNatOriginLat, Key.ProjStdParallel1, Key.ProjFalseOriginLat, Key.ProjCenterLat], 90)!;
      const lon0 = angle([Key.ProjStraightVertPoleLong, Key.ProjNatOriginLong, Key.ProjFalseOriginLong, Key.ProjCenterLong], 0)!;
      return Math.abs(Math.abs(latitude) - 90) < 1e-9
        ? { method: 'polar', lat0: latitude, lon0, k0: scale(Key.ProjScaleAtNatOrigin, Key.ProjScaleAtCenter), fe, fn }
        : { method: 'polar', lat1: latitude, lon0, fe, fn };
    }
    case 16: // Oblique Stereographic
      return { method: 'stereo', lat0: lat(), lon0: lon(), k0: scale(Key.ProjScaleAtNatOrigin, Key.ProjScaleAtCenter), fe, fn };
    case 3: // Hotine Oblique Mercator (variant A)
    case 9815: {
      // libgeotiff's code for variant B (azimuth at the centre)
      const alpha = firstKey(keys, [Key.ProjAzimuthAngle], azimuthUnit, 90)!;
      return {
        method: 'hotine',
        latc: lat(Key.ProjCenterLat),
        lonc: lon(Key.ProjCenterLong),
        alpha,
        gamma: firstKey(keys, [Key.ProjRectifiedGridAngle], azimuthUnit, alpha)!,
        kc: scale(Key.ProjScaleAtCenter, Key.ProjScaleAtNatOrigin),
        fe: length([Key.ProjFalseEasting, Key.ProjCenterEasting, Key.ProjFalseOriginEasting]),
        fn: length([Key.ProjFalseNorthing, Key.ProjCenterNorthing, Key.ProjFalseOriginNorthing]),
        centre: numberKey(keys, Key.ProjCoordTrans) === 9815,
      };
    }
  }
  return null;
}

/** Web Mercator, under its EPSG code and the codes used before it had one. */
const WEB_MERCATOR = [3857, 3785, 900913, 102100, 102113];

/** How the map coordinates of a file convert to latitude and longitude, when they can. */
export function latLonConversion(keys: GeoKeys, geographic: boolean): LatLonConversion | null {
  if (geographic) {
    const unit = angularUnit(keys, Key.GeogAngularUnits, Key.GeogAngularUnitSize);
    if (unit === undefined) return null;
    return { kind: 'geographic', unit, datum: geoKeyDatum(keys) };
  }
  const pcs = numberKey(keys, Key.ProjectedCSType);
  if (pcs !== undefined && WEB_MERCATOR.includes(pcs)) {
    return { kind: 'webMercator' };
  }
  if (pcs !== undefined && pcs !== USER_DEFINED) {
    const system = epsgProjected(pcs);
    return system && { kind: 'projected', ...system, datum: withFileShift(keys, system.datum) };
  }
  // A user-defined system.
  const unit = linearUnit(keys);
  const datum = geoKeyDatum(keys);
  if (unit === undefined || !datum) return null;
  const projectionCode = numberKey(keys, Key.Projection);
  let projection: Projection | null = null;
  if (projectionCode !== undefined && projectionCode >= 16001 && projectionCode <= 16160 && projectionCode % 100 >= 1 && projectionCode % 100 <= 60) {
    // An EPSG UTM zone, north (160zz) or south (161zz).
    const zone = projectionCode % 100;
    const south = projectionCode > 16100;
    projection = { method: 'tm', lat0: 0, lon0: zone * 6 - 183, k0: 0.9996, fe: 500000, fn: south ? 10000000 : 0 };
  } else {
    projection = geoKeyProjection(keys, unit);
  }
  return projection ? { kind: 'projected', projection, unit, datum } : null;
}
