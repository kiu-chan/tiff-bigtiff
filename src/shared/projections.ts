/**
 * Map projections, from projected coordinates back to latitude and longitude,
 * and datum shifts to WGS 84. The formulas are those of IOGP's Guidance Note 7-2
 * (Coordinate Conversions and Transformations including Formulas), with
 * Krüger's series for Transverse Mercator as Karney (2011) gives them, and
 * Karney's Newton iteration from conformal to geodetic latitude.
 */

/** Which projection, with its parameters: degrees, metres (false eastings and northings) and scale factors. */
export type Projection =
  /** Transverse Mercator; south orientated when the coordinates grow westwards and southwards (method 9808). */
  | { method: 'tm'; lat0: number; lon0: number; k0: number; fe: number; fn: number; westSouth?: boolean }
  /** Mercator: variant A gives the scale k0 on the equator, variant B the standard parallel lat1. */
  | { method: 'mercator'; lon0: number; k0?: number; lat1?: number; fe: number; fn: number }
  /**
   * Lambert Conic Conformal: one standard parallel lat0 with a scale (1SP), or two,
   * lat1 and lat2, with the false origin at lat0, lon0 (2SP). West orientated: X grows westwards.
   */
  | { method: 'lcc'; lat0: number; lon0: number; k0?: number; lat1?: number; lat2?: number; fe: number; fn: number; west?: boolean }
  /** Albers Equal Area: standard parallels lat1 and lat2, false origin at lat0, lon0. */
  | { method: 'albers'; lat0: number; lon0: number; lat1: number; lat2: number; fe: number; fn: number }
  /** Lambert Azimuthal Equal Area; spherical (method 1027) computes on the sphere of the same area. */
  | { method: 'laea'; lat0: number; lon0: number; fe: number; fn: number; spherical?: boolean }
  /** Polar Stereographic: variant A gives the scale k0 at the pole lat0 (±90), variant B the standard parallel lat1. */
  | { method: 'polar'; lat0?: number; lon0: number; k0?: number; lat1?: number; fe: number; fn: number }
  /** Oblique Stereographic (the double stereographic of the Netherlands, Romania, New Brunswick). */
  | { method: 'stereo'; lat0: number; lon0: number; k0: number; fe: number; fn: number }
  /**
   * Hotine Oblique Mercator, centred at latc, lonc with the initial line at azimuth alpha
   * and the grid rotated by gamma. Variant A has its false origin at the natural origin,
   * variant B (centre) at the centre of the projection.
   */
  | {
      method: 'hotine';
      latc: number;
      lonc: number;
      alpha: number;
      gamma: number;
      kc: number;
      fe: number;
      fn: number;
      centre: boolean;
    };

/** An ellipsoid: semi-major axis (metres) and flattening (0 for a sphere). */
export interface Ellipsoid {
  a: number;
  f: number;
}

const RAD = Math.PI / 180;
const DEG = 180 / Math.PI;

/** e·atanh(e·x), which is x·e² for small e, and 0 on a sphere. */
function eatanhe(x: number, e: number): number {
  return e > 0 ? e * Math.atanh(e * x) : 0;
}

/** tan of the conformal latitude from tan of the geodetic latitude. */
function taupf(tau: number, e: number): number {
  const tau1 = Math.hypot(1, tau);
  const sig = Math.sinh(eatanhe(tau / tau1, e));
  return Math.hypot(1, sig) * tau - sig * tau1;
}

/** tan of the geodetic latitude from tan of the conformal latitude (Karney's Newton iteration). */
function tauf(taup: number, e: number): number {
  if (e === 0) return taup;
  const e2m = 1 - e * e;
  const tol = Math.sqrt(Number.EPSILON) / 10;
  let tau = Math.abs(taup) > 70 ? taup * Math.exp(eatanhe(1, e)) : taup / e2m;
  for (let i = 0; i < 6; i++) {
    const taupa = taupf(tau, e);
    const dtau = ((taup - taupa) * (1 + e2m * tau * tau)) / (e2m * Math.hypot(1, tau) * Math.hypot(1, taupa));
    tau += dtau;
    if (!(Math.abs(dtau) >= tol * Math.max(1, Math.abs(tau)))) break;
  }
  return tau;
}

/** Geodetic latitude (radians) from the isometric latitude ψ. */
function latFromIsometric(psi: number, e: number): number {
  return Math.atan(tauf(Math.sinh(psi), e));
}

/** Isometric latitude of a geodetic latitude (radians). */
function isometric(phi: number, e: number): number {
  return Math.asinh(Math.tan(phi)) - eatanhe(Math.sin(phi), e);
}

/** q of Snyder (α in the Guidance Note): the authalic function of a latitude. */
function authalicQ(sinPhi: number, e: number): number {
  if (e === 0) return 2 * sinPhi;
  const e2 = e * e;
  return (1 - e2) * (sinPhi / (1 - e2 * sinPhi * sinPhi) + Math.atanh(e * sinPhi) / e);
}

/** Geodetic latitude (radians) whose authalic q is the given one. */
function latFromAuthalicQ(q: number, e: number): number {
  const qp = authalicQ(1, e);
  const ratio = q / qp;
  if (Math.abs(ratio) >= 1) return Math.sign(ratio) * (Math.PI / 2);
  const beta = Math.asin(ratio);
  if (e === 0) return beta;
  const e2 = e * e;
  const e4 = e2 * e2;
  const e6 = e4 * e2;
  let phi =
    beta +
    (e2 / 3 + (31 * e4) / 180 + (517 * e6) / 5040) * Math.sin(2 * beta) +
    ((23 * e4) / 360 + (251 * e6) / 3780) * Math.sin(4 * beta) +
    ((761 * e6) / 45360) * Math.sin(6 * beta);
  // Newton steps (Snyder 3-16) for full precision, away from the poles.
  for (let i = 0; i < 3; i++) {
    const sin = Math.sin(phi);
    const cos = Math.cos(phi);
    if (Math.abs(cos) < 1e-10) break;
    const w = 1 - e2 * sin * sin;
    const step = ((w * w) / (2 * cos)) * (q / (1 - e2) - sin / w - Math.atanh(e * sin) / e);
    phi += step;
    if (Math.abs(step) < 1e-15) break;
  }
  return phi;
}

function asinClamped(x: number): number {
  return Math.asin(Math.max(-1, Math.min(1, x)));
}

/** cos φ / sqrt(1 − e² sin² φ) */
function mFactor(phi: number, e: number): number {
  const sin = Math.sin(phi);
  return Math.cos(phi) / Math.sqrt(1 - e * e * sin * sin);
}

/** Krüger's series to sixth order in n (Karney 2011, equations 35 and 36). */
function krugerSeries(n: number): { alpha: number[]; beta: number[]; radius: number } {
  const n2 = n * n;
  const n3 = n2 * n;
  const n4 = n3 * n;
  const n5 = n4 * n;
  const n6 = n5 * n;
  return {
    alpha: [
      n / 2 - (2 * n2) / 3 + (5 * n3) / 16 + (41 * n4) / 180 - (127 * n5) / 288 + (7891 * n6) / 37800,
      (13 * n2) / 48 - (3 * n3) / 5 + (557 * n4) / 1440 + (281 * n5) / 630 - (1983433 * n6) / 1935360,
      (61 * n3) / 240 - (103 * n4) / 140 + (15061 * n5) / 26880 + (167603 * n6) / 181440,
      (49561 * n4) / 161280 - (179 * n5) / 168 + (6601661 * n6) / 7257600,
      (34729 * n5) / 80640 - (3418889 * n6) / 1995840,
      (212378941 * n6) / 319334400,
    ],
    beta: [
      n / 2 - (2 * n2) / 3 + (37 * n3) / 96 - n4 / 360 - (81 * n5) / 512 + (96199 * n6) / 604800,
      n2 / 48 + n3 / 15 - (437 * n4) / 1440 + (46 * n5) / 105 - (1118711 * n6) / 3870720,
      (17 * n3) / 480 - (37 * n4) / 840 - (209 * n5) / 4480 + (5569 * n6) / 90720,
      (4397 * n4) / 161280 - (11 * n5) / 504 - (830251 * n6) / 7257600,
      (4583 * n5) / 161280 - (108847 * n6) / 3991680,
      (20648693 * n6) / 638668800,
    ],
    radius: 1 / (1 + n) * (1 + n2 / 4 + (n2 * n2) / 64 + (n3 * n3) / 256),
  };
}

function inverseTm(p: Extract<Projection, { method: 'tm' }>, { a, f }: Ellipsoid, x: number, y: number): [number, number] {
  const e = Math.sqrt(f * (2 - f));
  const { alpha, beta, radius } = krugerSeries(f / (2 - f));
  const scale = p.k0 * a * radius;
  // ξ of the latitude of origin on the central meridian.
  const xi0p = Math.atan(taupf(Math.tan(p.lat0 * RAD), e));
  let xi0 = xi0p;
  for (let j = 1; j <= 6; j++) xi0 += alpha[j - 1] * Math.sin(2 * j * xi0p);
  const dx = (x - p.fe) * (p.westSouth ? -1 : 1);
  const dy = (y - p.fn) * (p.westSouth ? -1 : 1);
  const xi = dy / scale + xi0;
  const eta = dx / scale;
  let xip = xi;
  let etap = eta;
  for (let j = 1; j <= 6; j++) {
    xip -= beta[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    etap -= beta[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
  }
  const taup = Math.sin(xip) / Math.hypot(Math.sinh(etap), Math.cos(xip));
  return [Math.atan(tauf(taup, e)) * DEG, p.lon0 + Math.atan2(Math.sinh(etap), Math.cos(xip)) * DEG];
}

function inverseMercator(p: Extract<Projection, { method: 'mercator' }>, { a, f }: Ellipsoid, x: number, y: number): [number, number] {
  const e = Math.sqrt(f * (2 - f));
  const k0 = p.lat1 !== undefined ? mFactor(p.lat1 * RAD, e) : (p.k0 ?? 1);
  return [latFromIsometric((y - p.fn) / (a * k0), e) * DEG, p.lon0 + ((x - p.fe) / (a * k0)) * DEG];
}

function inverseLcc(p: Extract<Projection, { method: 'lcc' }>, { a, f }: Ellipsoid, x: number, y: number): [number, number] {
  const e = Math.sqrt(f * (2 - f));
  const phi0 = p.lat0 * RAD;
  let n: number;
  let aF: number;
  if (p.lat1 !== undefined && p.lat2 !== undefined) {
    const phi1 = p.lat1 * RAD;
    const phi2 = p.lat2 * RAD;
    const psi1 = isometric(phi1, e);
    n =
      Math.abs(phi1 - phi2) < 1e-12
        ? Math.sin(phi1)
        : (Math.log(mFactor(phi1, e)) - Math.log(mFactor(phi2, e))) / (isometric(phi2, e) - psi1);
    // a F, with t^n = exp(−n ψ).
    aF = (a * mFactor(phi1, e)) / (n * Math.exp(-n * psi1));
  } else {
    n = Math.sin(phi0);
    aF = ((a * mFactor(phi0, e)) / (n * Math.exp(-n * isometric(phi0, e)))) * (p.k0 ?? 1);
  }
  const r0 = aF * Math.exp(-n * isometric(phi0, e));
  const sign = Math.sign(n) || 1;
  const dx = (x - p.fe) * (p.west ? -1 : 1);
  const dy = r0 - (y - p.fn);
  const r = sign * Math.hypot(dx, dy);
  const theta = Math.atan2(sign * dx, sign * dy);
  if (r === 0) return [sign * 90, p.lon0];
  // t' = (r'/aF)^(1/n), ψ = −ln t'.
  const psi = -Math.log(r / aF) / n;
  return [latFromIsometric(psi, e) * DEG, p.lon0 + (theta / n) * DEG];
}

function inverseAlbers(p: Extract<Projection, { method: 'albers' }>, { a, f }: Ellipsoid, x: number, y: number): [number, number] {
  const e = Math.sqrt(f * (2 - f));
  const phi1 = p.lat1 * RAD;
  const phi2 = p.lat2 * RAD;
  const m1 = mFactor(phi1, e);
  const m2 = mFactor(phi2, e);
  const q1 = authalicQ(Math.sin(phi1), e);
  const q2 = authalicQ(Math.sin(phi2), e);
  const n = Math.abs(phi1 - phi2) < 1e-12 ? Math.sin(phi1) : (m1 * m1 - m2 * m2) / (q2 - q1);
  const c = m1 * m1 + n * q1;
  const rho0 = (a * Math.sqrt(c - n * authalicQ(Math.sin(p.lat0 * RAD), e))) / n;
  const sign = Math.sign(n) || 1;
  const dx = x - p.fe;
  const dy = rho0 - (y - p.fn);
  const rho = Math.hypot(dx, dy);
  const theta = Math.atan2(sign * dx, sign * dy);
  const q = (c - (rho * rho * n * n) / (a * a)) / n;
  return [latFromAuthalicQ(q, e) * DEG, p.lon0 + (theta / n) * DEG];
}

function inverseLaea(p: Extract<Projection, { method: 'laea' }>, ellipsoid: Ellipsoid, x: number, y: number): [number, number] {
  let { a, f } = ellipsoid;
  if (p.spherical && f !== 0) {
    // The sphere of the same area, as PROJ takes it (R_A).
    const es = f * (2 - f);
    a *= 1 - es * (1 / 6 + es * (17 / 360 + (es * 67) / 3024));
    f = 0;
  }
  const e = Math.sqrt(f * (2 - f));
  const qp = authalicQ(1, e);
  const phi0 = p.lat0 * RAD;
  const dx = x - p.fe;
  const dy = y - p.fn;
  if (Math.abs(Math.abs(p.lat0) - 90) < 1e-10) {
    const north = p.lat0 > 0;
    const rho = Math.hypot(dx, dy);
    const q = (north ? 1 : -1) * (qp - (rho * rho) / (a * a));
    return [latFromAuthalicQ(q, e) * DEG, p.lon0 + Math.atan2(dx, north ? -dy : dy) * DEG];
  }
  const beta0 = Math.asin(authalicQ(Math.sin(phi0), e) / qp);
  const rq = a * Math.sqrt(qp / 2);
  const d = (a * mFactor(phi0, e)) / (rq * Math.cos(beta0));
  const rho = Math.hypot(dx / d, d * dy);
  if (rho === 0) return [p.lat0, p.lon0];
  const c = 2 * Math.asin(Math.min(1, rho / (2 * rq)));
  const sinBeta = Math.cos(c) * Math.sin(beta0) + (d * dy * Math.sin(c) * Math.cos(beta0)) / rho;
  const lon = Math.atan2(dx * Math.sin(c), d * rho * Math.cos(beta0) * Math.cos(c) - d * d * dy * Math.sin(beta0) * Math.sin(c));
  return [latFromAuthalicQ(qp * sinBeta, e) * DEG, p.lon0 + lon * DEG];
}

function inversePolar(p: Extract<Projection, { method: 'polar' }>, { a, f }: Ellipsoid, x: number, y: number): [number, number] {
  const e = Math.sqrt(f * (2 - f));
  const north = p.lat1 !== undefined ? p.lat1 > 0 : (p.lat0 ?? 90) > 0;
  // sqrt((1+e)^(1+e) (1−e)^(1−e))
  const ce = e > 0 ? Math.sqrt(Math.pow(1 + e, 1 + e) * Math.pow(1 - e, 1 - e)) : 1;
  let k0 = p.k0 ?? 1;
  if (p.lat1 !== undefined && Math.abs(Math.abs(p.lat1) - 90) > 1e-10) {
    const phiF = Math.abs(p.lat1) * RAD;
    const tF = Math.exp(-isometric(phiF, e));
    k0 = (mFactor(phiF, e) * ce) / (2 * tF);
  }
  const dx = x - p.fe;
  const dy = y - p.fn;
  const rho = Math.hypot(dx, dy);
  if (rho === 0) return [north ? 90 : -90, p.lon0];
  // t' = ρ' ce / (2 a k0), ψ = −ln t'.
  const psi = -Math.log((rho * ce) / (2 * a * k0));
  const lat = latFromIsometric(psi, e) * DEG;
  return north ? [lat, p.lon0 + Math.atan2(dx, -dy) * DEG] : [-lat, p.lon0 + Math.atan2(dx, dy) * DEG];
}

function inverseStereo(p: Extract<Projection, { method: 'stereo' }>, { a, f }: Ellipsoid, x: number, y: number): [number, number] {
  const e2 = f * (2 - f);
  const e = Math.sqrt(e2);
  const phi0 = p.lat0 * RAD;
  const sin0 = Math.sin(phi0);
  const w0 = 1 - e2 * sin0 * sin0;
  // The conformal sphere: radius R, and n, c, χ0 of the Guidance Note.
  const radius = Math.sqrt(((a * (1 - e2)) / Math.pow(w0, 1.5)) * (a / Math.sqrt(w0)));
  const n = Math.sqrt(1 + (e2 * Math.pow(Math.cos(phi0), 4)) / (1 - e2));
  const s1 = (1 + sin0) / (1 - sin0);
  const s2 = (1 - e * sin0) / (1 + e * sin0);
  const w1 = Math.pow(s1 * Math.pow(s2, e), n);
  const sinChi00 = (w1 - 1) / (w1 + 1);
  const c = ((n + sin0) * (1 - sinChi00)) / ((n - sin0) * (1 + sinChi00));
  const w2 = c * w1;
  const chi0 = Math.asin((w2 - 1) / (w2 + 1));
  const dx = x - p.fe;
  const dy = y - p.fn;
  const rk = radius * p.k0;
  const g = 2 * rk * Math.tan(Math.PI / 4 - chi0 / 2);
  const h = 4 * rk * Math.tan(chi0) + g;
  const i = Math.atan2(dx, h + dy);
  const j = Math.atan2(dx, g - dy) - i;
  const chi = chi0 + 2 * Math.atan((dy - dx * Math.tan(j / 2)) / (2 * rk));
  const bigLambda = j + 2 * i;
  const sinChi = Math.sin(chi);
  const psi = (0.5 * Math.log((1 + sinChi) / (c * (1 - sinChi)))) / n;
  return [latFromIsometric(psi, e) * DEG, p.lon0 + (bigLambda / n) * DEG];
}

function inverseHotine(p: Extract<Projection, { method: 'hotine' }>, { a, f }: Ellipsoid, x: number, y: number): [number, number] {
  const e2 = f * (2 - f);
  const e = Math.sqrt(e2);
  const phiC = p.latc * RAD;
  const alphaC = p.alpha * RAD;
  const gammaC = p.gamma * RAD;
  const sinC = Math.sin(phiC);
  const cosC = Math.cos(phiC);
  const sign = phiC < 0 ? -1 : 1;
  const b = Math.sqrt(1 + (e2 * Math.pow(cosC, 4)) / (1 - e2));
  const bigA = (a * b * p.kc * Math.sqrt(1 - e2)) / (1 - e2 * sinC * sinC);
  const t0 = Math.exp(-isometric(phiC, e));
  const d = (b * Math.sqrt(1 - e2)) / (cosC * Math.sqrt(1 - e2 * sinC * sinC));
  const d2m1 = Math.max(0, d * d - 1);
  const bigF = d + Math.sqrt(d2m1) * sign;
  const h = bigF * Math.pow(t0, b);
  const g = (bigF - 1 / bigF) / 2;
  // Clamped: with the initial line at 90° (Switzerland, Hungary), rounding can take them past 1.
  const gamma0 = asinClamped(Math.sin(alphaC) / d);
  const lambda0 = p.lonc * RAD - asinClamped(g * Math.tan(gamma0)) / b;
  let u: number;
  let v: number;
  const dx = x - p.fe;
  const dy = y - p.fn;
  v = dx * Math.cos(gammaC) - dy * Math.sin(gammaC);
  u = dy * Math.cos(gammaC) + dx * Math.sin(gammaC);
  if (p.centre) {
    const uc =
      Math.abs(Math.abs(p.alpha) - 90) < 1e-10
        ? bigA * (p.lonc * RAD - lambda0)
        : (bigA / b) * Math.atan2(Math.sqrt(d2m1), Math.cos(alphaC)) * sign;
    u += uc;
  }
  const q = Math.exp((-b * v) / bigA);
  const s = (q - 1 / q) / 2;
  const t = (q + 1 / q) / 2;
  const vv = Math.sin((b * u) / bigA);
  const uu = (vv * Math.cos(gamma0) + s * Math.sin(gamma0)) / t;
  if (Math.abs(uu) >= 1) return [uu > 0 ? 90 : -90, lambda0 * DEG];
  // t' = (H / sqrt((1 + U')/(1 − U')))^(1/B), ψ = −ln t'.
  const psi = (Math.atanh(uu) - Math.log(h)) / b;
  const lon = lambda0 - Math.atan2(s * Math.cos(gamma0) - vv * Math.sin(gamma0), Math.cos((b * u) / bigA)) / b;
  return [latFromIsometric(psi, e) * DEG, lon * DEG];
}

/**
 * Latitude and longitude (degrees, longitude from the system's prime meridian)
 * of projected coordinates in metres.
 */
export function inverseProject(projection: Projection, ellipsoid: Ellipsoid, x: number, y: number): [number, number] {
  switch (projection.method) {
    case 'tm':
      return inverseTm(projection, ellipsoid, x, y);
    case 'mercator':
      return inverseMercator(projection, ellipsoid, x, y);
    case 'lcc':
      return inverseLcc(projection, ellipsoid, x, y);
    case 'albers':
      return inverseAlbers(projection, ellipsoid, x, y);
    case 'laea':
      return inverseLaea(projection, ellipsoid, x, y);
    case 'polar':
      return inversePolar(projection, ellipsoid, x, y);
    case 'stereo':
      return inverseStereo(projection, ellipsoid, x, y);
    case 'hotine':
      return inverseHotine(projection, ellipsoid, x, y);
  }
}

export const WGS84: Ellipsoid = { a: 6378137, f: 1 / 298.257223563 };

/**
 * Latitude and longitude on WGS 84 of a point on another datum, with a Helmert
 * transformation in the position vector convention: translations in metres,
 * rotations in arc-seconds, scale in parts per million (3 or 7 values).
 */
export function helmertToWgs84([lat, lon]: [number, number], { a, f }: Ellipsoid, params: number[]): [number, number] {
  const [tx, ty, tz, rxs = 0, rys = 0, rzs = 0, ppm = 0] = params;
  // Geocentric coordinates (height 0).
  const e2 = f * (2 - f);
  const phi = lat * RAD;
  const lambda = lon * RAD;
  const sin = Math.sin(phi);
  const nu = a / Math.sqrt(1 - e2 * sin * sin);
  const x = nu * Math.cos(phi) * Math.cos(lambda);
  const y = nu * Math.cos(phi) * Math.sin(lambda);
  const z = nu * (1 - e2) * sin;
  const s = 1 + ppm * 1e-6;
  const rx = (rxs / 3600) * RAD;
  const ry = (rys / 3600) * RAD;
  const rz = (rzs / 3600) * RAD;
  const x2 = tx + s * (x - rz * y + ry * z);
  const y2 = ty + s * (rz * x + y - rx * z);
  const z2 = tz + s * (-ry * x + rx * y + z);
  // Back to latitude and longitude on WGS 84 (Bowring's formula, then refined).
  const aw = WGS84.a;
  const e2w = WGS84.f * (2 - WGS84.f);
  const p = Math.hypot(x2, y2);
  let phi2 = Math.atan2(z2, p * (1 - e2w));
  for (let i = 0; i < 5; i++) {
    const sin2 = Math.sin(phi2);
    const nu2 = aw / Math.sqrt(1 - e2w * sin2 * sin2);
    const next = Math.atan2(z2 + e2w * nu2 * sin2, p);
    if (Math.abs(next - phi2) < 1e-14) {
      phi2 = next;
      break;
    }
    phi2 = next;
  }
  return [phi2 * DEG, Math.atan2(y2, x2) * DEG];
}

/** The projection's name, for the info panel. */
export function projectionName(projection: Projection): string {
  switch (projection.method) {
    case 'tm':
      return projection.westSouth ? 'Transverse Mercator (south orientated)' : 'Transverse Mercator';
    case 'mercator':
      return 'Mercator';
    case 'lcc':
      return `Lambert Conformal Conic${projection.lat1 !== undefined ? ' (two standard parallels)' : ''}${projection.west ? ', west orientated' : ''}`;
    case 'albers':
      return 'Albers Equal Area';
    case 'laea':
      return 'Lambert Azimuthal Equal Area';
    case 'polar':
      return 'Polar Stereographic';
    case 'stereo':
      return 'Oblique Stereographic';
    case 'hotine':
      return 'Hotine Oblique Mercator';
  }
}
