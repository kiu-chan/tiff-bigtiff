#!/usr/bin/env python3
"""Writes src/webview/epsg-data.ts: the EPSG coordinate reference systems whose
map coordinates the viewer converts to latitude and longitude.

    pip install pyproj && python3 scripts/epsg_table.py

The data comes from the EPSG Geodetic Parameter Dataset as the PROJ database
inside pyproj holds it. It lists:

- every ellipsoid and prime meridian;
- every geographic 2D system, with its datum, ellipsoid, prime meridian and
  how it converts to WGS 84: not at all, as it is (within a few metres), or
  with the Helmert transformation that PROJ chooses when it has no grids;
- every projected system whose projection the viewer computes
  (src/shared/projections.ts), deprecated ones included, since old files use them,
  with the shift to WGS 84 that PROJ chooses for its area when that differs
  from the one for the whole area of its datum.
"""
import math
import os
import re
import sys

import pyproj
from pyproj import CRS, database
from pyproj.crs.datum import Ellipsoid, PrimeMeridian
from pyproj.transformer import AreaOfInterest, TransformerGroup

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
OUT = os.path.join(ROOT, 'src', 'webview', 'epsg-data.ts')

# EPSG method → (letter used in the table, EPSG parameter codes in order).
METHODS = {
    '9807': ('T', ['8801', '8802', '8805', '8806', '8807']),  # Transverse Mercator
    '9808': ('U', ['8801', '8802', '8805', '8806', '8807']),  # Transverse Mercator (South Orientated)
    '9804': ('M', ['8801', '8802', '8805', '8806', '8807']),  # Mercator (variant A)
    '9805': ('N', ['8823', '8802', '8806', '8807']),  # Mercator (variant B)
    '9801': ('L', ['8801', '8802', '8805', '8806', '8807']),  # Lambert Conic Conformal (1SP)
    '9826': ('W', ['8801', '8802', '8805', '8806', '8807']),  # Lambert Conic Conformal (West Orientated)
    '9802': ('K', ['8821', '8822', '8823', '8824', '8826', '8827']),  # Lambert Conic Conformal (2SP)
    '9822': ('A', ['8821', '8822', '8823', '8824', '8826', '8827']),  # Albers Equal Area
    '9820': ('Z', ['8801', '8802', '8806', '8807']),  # Lambert Azimuthal Equal Area
    '1027': ('Y', ['8801', '8802', '8806', '8807']),  # Lambert Azimuthal Equal Area (Spherical)
    '9810': ('P', ['8801', '8802', '8805', '8806', '8807']),  # Polar Stereographic (variant A)
    '9829': ('Q', ['8832', '8833', '8806', '8807']),  # Polar Stereographic (variant B)
    '9809': ('S', ['8801', '8802', '8805', '8806', '8807']),  # Oblique Stereographic
    '9812': ('H', ['8811', '8812', '8813', '8814', '8815', '8806', '8807']),  # Hotine Oblique Mercator (variant A)
    '9815': ('B', ['8811', '8812', '8813', '8814', '8815', '8816', '8817']),  # Hotine Oblique Mercator (variant B)
}

# A transformation to WGS 84 less accurate than this (metres), or one that does not
# cover the area of the system, is not used: latitude and longitude are then given
# on the system's own datum.
MAX_ACCURACY = 10


def number(value):
    """The shortest text for a number, without float noise (15 significant digits,
    so that values stay numerically equivalent to the dataset's)."""
    value = float(f'{value:.15g}')
    return str(int(value)) if value == int(value) and abs(value) < 1e15 else repr(value)


def degrees(param):
    if param.unit_category != 'angular':
        raise ValueError(param)
    if param.unit_code in ('9102', '9122'):
        return param.value
    return math.degrees(param.value * param.unit_conversion_factor)


def ellipsoid_code(ellipsoid):
    ident = ellipsoid.to_json_dict().get('id') or {}
    return ident.get('code') if ident.get('authority') == 'EPSG' else None


def ellipsoid_text(ellipsoid):
    a = ellipsoid.semi_major_metre
    invf = 0 if ellipsoid.semi_minor_metre == a else ellipsoid.inverse_flattening
    return f'{number(a)}:{number(invf)}'


def prime_meridian_degrees(pm):
    longitude = pm.get('longitude', 0)
    if isinstance(longitude, dict):
        unit = longitude.get('unit', 'degree')
        factor = math.radians(1) if unit == 'degree' else unit['conversion_factor']
        longitude = math.degrees(longitude['value'] * factor)
    return longitude


def covers(outer, inner):
    """Whether an area of use covers another, give or take a little."""
    if outer is None:
        return False
    w, s, e, n = outer.bounds
    iw, is_, ie, in_ = inner.bounds
    if e < w:
        e += 360
    if ie < iw:
        ie += 360
    if iw < w - 1e-9 and iw + 360 <= e:
        iw, ie = iw + 360, ie + 360
    tol_x = 0.1 + 0.02 * (ie - iw)
    tol_y = 0.1 + 0.02 * (in_ - is_)
    return w <= iw + tol_x and e >= ie - tol_x and s <= is_ + tol_y and n >= in_ - tol_y


def to_wgs84(crs, area=None):
    """How a geographic system converts to WGS 84 in an area (by default, its own):
    '' (no transformation known), '=' (the same within a few metres), or the
    Helmert parameters 'x,y,z[,rx,ry,rz,s]~accuracy' (position vector convention)."""
    if crs.to_epsg() == 4326:
        return '='
    try:
        group = TransformerGroup(crs, CRS.from_epsg(4326), area_of_interest=area and AreaOfInterest(*area.bounds))
    except Exception:
        return ''
    extent = area or crs.area_of_use
    for transformer in group.transformers:
        name = transformer.description
        definition = transformer.definition
        accuracy = transformer.accuracy
        if 'Ballpark' in name or accuracy is None or accuracy < 0:
            continue
        if accuracy > MAX_ACCURACY:
            continue
        identity = re.fullmatch(r'(proj=noop|proj=axisswap order=2,1)( ellps=\S+)?', definition.strip())
        if identity or ('proj=noop' in definition and 'helmert' not in definition):
            # The datum is WGS 84 within a few metres (NAD83 is, also beyond the
            # area of this transformation, in Hawaii or Puerto Rico).
            return '='
        # One transformation is used everywhere in the area: it must cover it.
        if extent and not covers(transformer.area_of_use, extent):
            continue
        steps = definition.split(' step ')
        helmerts = [s for s in steps if 'proj=helmert' in s]
        if len(helmerts) != 1 or 'grids' in definition or 'proj=hgridshift' in definition or 'proj=vgridshift' in definition:
            continue
        values = dict(re.findall(r'(\w+)=(\S+)', helmerts[0]))
        if any(key in values for key in ('dx', 'dy', 'dz', 'drx', 'dry', 'drz', 'ds', 't_epoch')):
            continue
        params = [float(values.get(key, 0)) for key in ('x', 'y', 'z', 'rx', 'ry', 'rz', 's')]
        if values.get('convention') == 'coordinate_frame':
            params[3:6] = [-v for v in params[3:6]]
        if helmerts[0].lstrip().startswith('inv '):
            # Only transformations as the dataset gives them, not inverted.
            continue
        # The pipeline converts on the source ellipsoid, then to WGS 84.
        if 'inv proj=cart ellps=WGS84' not in definition:
            continue
        if all(v == 0 for v in params[3:]):
            params = params[:3]
        return ','.join(number(v) for v in params) + '~' + number(accuracy)
    return ''


def main():
    print(f'pyproj {pyproj.__version__}, PROJ {pyproj.proj_version_str}', file=sys.stderr)

    ellipsoids = {}
    for code in sorted(database.get_codes('EPSG', 'ELLIPSOID', allow_deprecated=True), key=int):
        ellipsoids[int(code)] = ellipsoid_text(Ellipsoid.from_epsg(code))

    meridians = {}
    for code in sorted(database.get_codes('EPSG', 'PRIME_MERIDIAN', allow_deprecated=True), key=int):
        meridians[int(code)] = number(prime_meridian_degrees(PrimeMeridian.from_epsg(code).to_json_dict()))

    geographic = {}
    shifts_of = {}
    for info in sorted(database.query_crs_info(auth_name='EPSG', pj_types=['GEOGRAPHIC_2D_CRS'], allow_deprecated=True),
                       key=lambda i: int(i.code)):
        crs = CRS.from_epsg(int(info.code))
        ell = crs.ellipsoid
        code = ellipsoid_code(ell)
        if code is None:
            continue
        datum = (crs.datum.to_json_dict().get('id') or {}).get('code', '')
        longitude = prime_meridian_degrees(crs.prime_meridian.to_json_dict())
        name = crs.datum.name if not crs.name else crs.name
        shifts_of[int(info.code)] = to_wgs84(crs)
        geographic[int(info.code)] = f'{datum}:{code}:{number(longitude) if longitude else ""}:{shifts_of[int(info.code)]}:{name}'

    params = []
    param_index = {}
    units = []
    # Shifts to WGS 84 of projected systems that differ from their base system's,
    # being chosen for the projected system's smaller area.
    shifts = []
    shift_cache = {}
    projected = []
    skipped = {}
    for info in sorted(database.query_crs_info(auth_name='EPSG', pj_types=['PROJECTED_CRS'], allow_deprecated=True),
                       key=lambda i: int(i.code)):
        code = int(info.code)
        crs = CRS.from_epsg(code)
        op = crs.coordinate_operation
        method = METHODS.get(op.method_code if op else None)
        if not method:
            key = op.method_name if op else None
            skipped[key] = skipped.get(key, 0) + 1
            continue
        base = crs.geodetic_crs.to_epsg()
        if base not in geographic:
            skipped['base'] = skipped.get('base', 0) + 1
            continue
        axis = crs.axis_info[0]
        unit = axis.unit_conversion_factor
        by_code = {p.code: p for p in op.params}
        values = []
        for param_code in method[1]:
            p = by_code.get(param_code)
            if p is None:
                values = None
                break
            if p.unit_category == 'angular':
                values.append(degrees(p))
            elif p.unit_category == 'linear':
                # In the unit of the coordinates.
                values.append(p.value * p.unit_conversion_factor / unit)
            else:
                values.append(p.value * p.unit_conversion_factor)
        if values is None:
            skipped['params'] = skipped.get('params', 0) + 1
            continue
        text = method[0] + ','.join(number(v) for v in values)
        if text not in param_index:
            param_index[text] = len(params)
            params.append(text)
        unit_text = number(unit)
        if unit_text not in units:
            units.append(unit_text)
        area = crs.area_of_use
        key = (base, area and area.bounds)
        if key not in shift_cache:
            shift_cache[key] = to_wgs84(crs.geodetic_crs, area) if area else shifts_of[base]
        shift = shift_cache[key]
        if shift == shifts_of[base]:
            shift_index = ''
        else:
            if shift not in shifts:
                shifts.append(shift)
            shift_index = shifts.index(shift)
        projected.append((code, base, units.index(unit_text), param_index[text], shift_index))

    # Runs of consecutive codes on the same base system and unit, with consecutive parameter sets.
    runs = []
    for code, base, unit, param, shift in projected:
        if runs:
            first, count, b, u, p, sh = runs[-1]
            if code == first + count and b == base and u == unit and param == p + count and sh == shift:
                runs[-1][1] += 1
                continue
        runs.append([code, 1, base, unit, param, shift])

    def join(entries):
        return '\n'.join(entries)

    lines = [
        '// Generated by scripts/epsg_table.py: do not edit.',
        f'// From the EPSG Geodetic Parameter Dataset {database.get_database_metadata("EPSG.VERSION")} (https://epsg.org),',
        f'// owned by IOGP, as PROJ {pyproj.proj_version_str} holds it. See ThirdPartyNotices.txt.',
        '',
        '/** "code:a:inverse flattening" (0 for a sphere), a line each. */',
        f'export const ELLIPSOIDS = {json_string(join(f"{c}:{t}" for c, t in ellipsoids.items()))};',
        '',
        '/** "code:longitude" (degrees east of Greenwich) of prime meridians, a line each. */',
        f'export const PRIME_MERIDIANS = {json_string(join(f"{c}:{t}" for c, t in meridians.items()))};',
        '',
        '/**',
        ' * Geographic 2D systems: "code:datum:ellipsoid:prime meridian (degrees, empty for Greenwich):to WGS 84:name".',
        " * To WGS 84 is empty (not known), '=' (the same within a few metres), or Helmert",
        ' * parameters (metres, arc-seconds, ppm; position vector) then "~" and their accuracy in metres.',
        ' */',
        f'export const GEOGRAPHIC = {json_string(join(f"{c}:{t}" for c, t in geographic.items()))};',
        '',
        '/** Units of projected coordinates in metres, by index. */',
        f'export const UNITS = [{", ".join(units)}];',
        '',
        '/** Projections: a method letter and its parameters (degrees, and lengths in the unit of the coordinates), by index. */',
        f'export const PROJECTIONS = {json_string(join(params))};',
        '',
        '/** Shifts to WGS 84 for the areas of some projected systems, written as in GEOGRAPHIC, by index. */',
        f'export const SHIFTS = {json_string(join(shifts))};',
        '',
        '/**',
        ' * Projected systems: "first code,count,base geographic system,unit,first projection,shift" for',
        " * runs of codes. The shift is empty when it is the base system's.",
        ' */',
        f'export const PROJECTED = {json_string(join(",".join(str(v) for v in run) for run in runs))};',
        '',
    ]
    with open(OUT, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines))
    print(f'{len(ellipsoids)} ellipsoids, {len(geographic)} geographic, {len(projected)} projected in {len(runs)} runs, '
          f'{len(params)} projections, {len(shifts)} shifts for areas; skipped {skipped}; {os.path.getsize(OUT)} bytes', file=sys.stderr)


def json_string(text):
    import json
    return json.dumps(text, ensure_ascii=False)


if __name__ == '__main__':
    main()
