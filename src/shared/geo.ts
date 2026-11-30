/** Map coordinates of GeoTIFF pages: from pixels, to latitude and longitude, as text. */
import type { GeoInfo, LatLonConversion } from './protocol';

/** Map coordinates of an image position (pixels from the top left corner of the image). */
export function pixelToMap(geo: GeoInfo, x: number, y: number): [number, number] {
  const t = geo.transform;
  return [t[0] + t[1] * x + t[2] * y, t[3] + t[4] * x + t[5] * y];
}

const DEG = 180 / Math.PI;

/** WGS 84 (GRS 80 differs by a tenth of a millimetre at most here). */
const A = 6378137;
const F = 1 / 298.257223563;

/**
 * Latitude and longitude in degrees from UTM coordinates, with the series of
 * Krüger (as in Karney 2011, to third order: well under a millimetre within a zone).
 */
export function utmToLatLon(easting: number, northing: number, zone: number, south: boolean): [number, number] {
  const k0 = 0.9996;
  const n = F / (2 - F);
  const n2 = n * n;
  const n3 = n2 * n;
  const radius = (A / (1 + n)) * (1 + n2 / 4 + (n2 * n2) / 64);
  const beta = [n / 2 - (2 * n2) / 3 + (37 * n3) / 96, n2 / 48 + n3 / 15, (17 * n3) / 480];
  const delta = [2 * n - (2 * n2) / 3 - 2 * n3, (7 * n2) / 3 - (8 * n3) / 5, (56 * n3) / 15];
  const xi = (northing - (south ? 10000000 : 0)) / (k0 * radius);
  const eta = (easting - 500000) / (k0 * radius);
  let xi1 = xi;
  let eta1 = eta;
  for (let j = 1; j <= 3; j++) {
    xi1 -= beta[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    eta1 -= beta[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const chi = Math.asin(Math.sin(xi1) / Math.cosh(eta1));
  let lat = chi;
  for (let j = 1; j <= 3; j++) {
    lat += delta[j - 1] * Math.sin(2 * j * chi);
  }
  const lon0 = zone * 6 - 183;
  return [lat * DEG, lon0 + Math.atan2(Math.sinh(eta1), Math.cos(xi1)) * DEG];
}

/** Latitude and longitude in degrees of map coordinates, when the conversion is known. */
export function mapToLatLon(conversion: LatLonConversion | null, x: number, y: number): [number, number] | null {
  let latLon: [number, number];
  switch (conversion?.kind) {
    case 'geographic':
      latLon = [y, x];
      break;
    case 'webMercator':
      latLon = [(2 * Math.atan(Math.exp(y / A)) - Math.PI / 2) * DEG, (x / A) * DEG];
      break;
    case 'utm':
      latLon = utmToLatLon(x, y, conversion.zone, conversion.south);
      break;
    default:
      return null;
  }
  return Math.abs(latLon[0]) <= 90 && Number.isFinite(latLon[1]) ? latLon : null;
}

/** Decimals that show map coordinates to about a tenth of a pixel. */
export function mapDecimals(geo: GeoInfo): number {
  const t = geo.transform;
  const pixel = Math.min(Math.hypot(t[1], t[4]), Math.hypot(t[2], t[5]));
  return pixel > 0 ? Math.max(0, Math.min(9, Math.ceil(-Math.log10(pixel)) + 1)) : 2;
}

/** "21.028511° N, 105.804817° E" */
export function formatLatLon([lat, lon]: [number, number]): string {
  const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
  return `${Math.abs(lat).toFixed(6)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(wrapped).toFixed(6)}° ${wrapped < 0 ? 'W' : 'E'}`;
}

/** Map coordinates as the file gives them: "585123.45, 2325678.9" (X, Y). */
export function formatMap(geo: GeoInfo, [x, y]: [number, number]): string {
  const decimals = mapDecimals(geo);
  return `${x.toFixed(decimals)}, ${y.toFixed(decimals)}`;
}

/** Status bar text for the centre of pixel (x, y): map coordinates, and latitude and longitude when known. */
export function describeLocation(geo: GeoInfo, x: number, y: number): string {
  const map = pixelToMap(geo, x + 0.5, y + 0.5);
  const latLon = mapToLatLon(geo.latLon, map[0], map[1]);
  if (geo.latLon?.kind === 'geographic' && latLon) {
    return formatLatLon(latLon);
  }
  const unit = geo.units === 'metre' ? ' m' : geo.units === 'foot' || geo.units === 'US survey foot' ? ' ft' : '';
  return latLon ? `${formatMap(geo, map)}${unit} · ${formatLatLon(latLon)}` : `${formatMap(geo, map)}${unit}`;
}
