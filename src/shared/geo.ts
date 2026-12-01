/** Map coordinates of GeoTIFF pages: from pixels, to latitude and longitude, as text. */
import { helmertToWgs84, inverseProject, projectionName } from './projections';
import type { Datum, GeoInfo, LatLonConversion } from './protocol';

/** Map coordinates of an image position (pixels from the top left corner of the image). */
export function pixelToMap(geo: GeoInfo, x: number, y: number): [number, number] {
  const t = geo.transform;
  return [t[0] + t[1] * x + t[2] * y, t[3] + t[4] * x + t[5] * y];
}

const DEG = 180 / Math.PI;

/** Radius of the sphere of Web Mercator (WGS 84's semi-major axis). */
const A = 6378137;

/**
 * Latitude and longitude in degrees of map coordinates, when the conversion is
 * known: on WGS 84 when the datum converts to it, otherwise on the datum of the
 * coordinates (see latLonDatum).
 */
export function mapToLatLon(conversion: LatLonConversion | null, x: number, y: number): [number, number] | null {
  let latLon: [number, number];
  let datum: Datum | null = null;
  switch (conversion?.kind) {
    case 'geographic':
      datum = conversion.datum;
      latLon = [y * conversion.unit, x * conversion.unit + (datum?.pm ?? 0)];
      break;
    case 'webMercator':
      latLon = [(2 * Math.atan(Math.exp(y / A)) - Math.PI / 2) * DEG, (x / A) * DEG];
      break;
    case 'projected': {
      datum = conversion.datum;
      const [lat, lon] = inverseProject(conversion.projection, datum, x * conversion.unit, y * conversion.unit);
      latLon = [lat, lon + datum.pm];
      break;
    }
    default:
      return null;
  }
  if (datum?.toWgs84?.length && Math.abs(latLon[0]) <= 90) {
    latLon = helmertToWgs84(latLon, datum, datum.toWgs84);
  }
  return Math.abs(latLon[0]) <= 90 && Number.isFinite(latLon[1]) ? latLon : null;
}

/** Whether the map coordinates are the latitude and longitude that mapToLatLon gives (in degrees, from Greenwich, not converted). */
export function latLonIsMap(conversion: LatLonConversion | null): boolean {
  return conversion?.kind === 'geographic' && conversion.unit === 1 && !conversion.datum?.pm && !conversion.datum?.toWgs84?.length;
}

/** The datum of the latitudes and longitudes of mapToLatLon when it is not WGS 84 (nor within a few metres of it), otherwise ''. */
export function latLonDatum(conversion: LatLonConversion | null): string {
  const datum = conversion?.kind === 'geographic' || conversion?.kind === 'projected' ? conversion.datum : null;
  return datum && datum.toWgs84 === null && datum.name !== 'WGS 84' ? datum.name : '';
}

/** What datum latitude and longitude are given on, and how they were converted, for the info panel; '' when not known. */
export function describeLatLonDatum(conversion: LatLonConversion | null): string {
  if (conversion?.kind === 'webMercator') return 'WGS 84';
  const datum = conversion?.kind === 'geographic' || conversion?.kind === 'projected' ? conversion.datum : null;
  if (!datum) return '';
  if (!datum.toWgs84) return `${datum.name} (no conversion to WGS 84 is known)`;
  if (!datum.toWgs84.length) return datum.name === 'WGS 84' ? 'WGS 84' : `WGS 84 (${datum.name} is taken as WGS 84: they differ by a few metres at most)`;
  const accuracy = datum.accuracy !== undefined ? `, accurate to about ${datum.accuracy} m` : '';
  return `WGS 84, converted from ${datum.name} (Helmert transformation${accuracy})`;
}

/** The projection of the map coordinates, for the info panel; '' for geographic coordinates. */
export function describeProjection(conversion: LatLonConversion | null): string {
  return conversion?.kind === 'projected' ? projectionName(conversion.projection) : conversion?.kind === 'webMercator' ? 'Web Mercator' : '';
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
  const conversion = geo.latLon;
  const latLon = mapToLatLon(conversion, map[0], map[1]);
  const datum = latLon && latLonDatum(conversion);
  const shown = latLon ? `${formatLatLon(latLon)}${datum ? ` (${datum})` : ''}` : '';
  if (latLon && latLonIsMap(conversion)) {
    return shown;
  }
  const unit = { metre: ' m', foot: ' ft', 'US survey foot': ' ft', degree: '°', '': '' }[geo.units];
  return latLon ? `${formatMap(geo, map)}${unit} · ${shown}` : `${formatMap(geo, map)}${unit}`;
}
