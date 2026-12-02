"""Generates TIFF test files covering the formats the viewer supports.

Requires: numpy, tifffile, imagecodecs, Pillow (with libtiff); see requirements.txt.
Usage: python3 test/make_fixtures.py
"""
import base64
import io
import lzma
import os
import struct
import zlib

import numpy as np
import tifffile
from PIL import Image

OUT = os.path.join(os.path.dirname(__file__), 'fixtures')
os.makedirs(OUT, exist_ok=True)


def path(name):
    return os.path.join(OUT, name)


h, w = 300, 400
yy, xx = np.mgrid[0:h, 0:w]
rgb8 = np.stack([(xx * 255 // (w - 1)), (yy * 255 // (h - 1)), ((xx + yy) % 256)], -1).astype(np.uint8)
rgb8[100:200, 150:250] = [255, 0, 0]
gray8 = rgb8[..., 0].copy()

tifffile.imwrite(path('rgb8_strips_none.tif'), rgb8, photometric='rgb')
tifffile.imwrite(path('rgb8_tiled_lzw_pred.tif'), rgb8, photometric='rgb', tile=(64, 64), compression='lzw', predictor=True)
tifffile.imwrite(path('rgb8_deflate_bigendian.tif'), rgb8, photometric='rgb', compression='zlib', byteorder='>')
tifffile.imwrite(path('rgb8_packbits.tif'), rgb8, photometric='rgb', compression='packbits')
tifffile.imwrite(path('rgb8_planar_separate.tif'), np.moveaxis(rgb8, -1, 0), photometric='rgb', planarconfig='separate')
tifffile.imwrite(path('rgb8_zstd.tif'), rgb8, photometric='rgb', compression='zstd', tile=(128, 128))
tifffile.imwrite(path('rgb8_jpeg_rgb.tif'), rgb8, photometric='rgb', compression='jpeg', tile=(128, 128))
tifffile.imwrite(path('bigtiff_rgb8_tiled_jpeg.tif'), rgb8, photometric='rgb', compression='jpeg', tile=(128, 128), bigtiff=True)
tifffile.imwrite(path('bigtiff_gray16_lzw.tif'), (xx * 50 + 1000).astype(np.uint16), bigtiff=True, compression='lzw')

rgba = np.dstack([rgb8, (xx * 255 // (w - 1)).astype(np.uint8)])
tifffile.imwrite(path('rgba8_unassoc_alpha.tif'), rgba, photometric='rgb', extrasamples=['unassalpha'])

gray16 = (yy * 12 + 3000).astype(np.uint16)
tifffile.imwrite(path('gray16_deflate.tif'), gray16, compression='zlib')
tifffile.imwrite(path('int16_signed.tif'), (xx - 200).astype(np.int16) * 100)

f32 = np.sin(xx / 30.0).astype(np.float32) * np.cos(yy / 25.0).astype(np.float32)
f32[0:40, 0:40] = np.nan
tifffile.imwrite(path('float32_nan_zstd_pred.tif'), f32, compression='zstd', predictor=True, tile=(64, 64))
tifffile.imwrite(path('float64_gray.tif'), f32.astype(np.float64))

# Multi-page with different sizes
with tifffile.TiffWriter(path('multipage.tif')) as tw:
    tw.write(rgb8, photometric='rgb')
    tw.write(gray8[:150, :200], photometric='minisblack')
    tw.write(gray16, compression='lzw')

# Pyramid (COG-like): full resolution + reduced-resolution overviews
big = np.tile(rgb8, (8, 8, 1))  # 2400 x 3200
with tifffile.TiffWriter(path('pyramid_bigtiff.tif'), bigtiff=True) as tw:
    tw.write(big, photometric='rgb', tile=(256, 256), compression='zlib', subfiletype=0)
    for f in (2, 4, 8):
        tw.write(big[::f, ::f], photometric='rgb', tile=(256, 256), compression='zlib', subfiletype=1)

# Pillow / libtiff produced variants
pil_rgb = Image.fromarray(rgb8)
pil_rgb.convert('P', palette=Image.ADAPTIVE, colors=64).save(path('palette8.tif'))
pil_rgb.convert('CMYK').save(path('cmyk8.tif'))
pil_rgb.save(path('ycbcr_jpeg.tif'), compression='jpeg')
pil_rgb.convert('LAB').save(path('cielab8.tif'))

doc = Image.new('1', (1700, 2200), 1)
from PIL import ImageDraw
d = ImageDraw.Draw(doc)
for i in range(40):
    d.text((100, 60 + i * 50), f'Line {i}: The quick brown fox jumps over the lazy dog 0123456789', fill=0)
d.rectangle((1200, 1500, 1600, 2000), outline=0, width=9)
d.ellipse((1250, 1550, 1550, 1950), fill=0)
doc.save(path('bilevel_none.tif'))
doc.save(path('bilevel_g4.tif'), compression='group4')
doc.save(path('bilevel_g3.tif'), compression='group3')
doc.save(path('bilevel_packbits.tif'), compression='packbits')
doc.save(path('bilevel_rle.tif'), compression='tiff_ccitt')
np.save(path('bilevel_reference.npy'), np.array(doc, dtype=np.uint8))
np.save(path('rgb8_reference.npy'), rgb8)
# Lossy files are compared with libjpeg's decoding (through tifffile / imagecodecs).
for name in ('rgb8_jpeg_rgb', 'bigtiff_rgb8_tiled_jpeg', 'ycbcr_jpeg'):
    np.save(path(name + '_reference.npy'), tifffile.imread(path(name + '.tif')))

# ---------------------------------------------------------------------------
# Sample layouts, byte orders, predictors and NoData. The reference values are
# saved as float64 so that the tests can compare any sample type.


def save_reference(name, values):
    np.save(path(name.replace('.tif', '_reference.npy')), np.asarray(values, dtype=np.float64))


def encode_samples(values, bits, byteorder):
    """Sample bytes as TIFF stores them: a bit stream (most significant bit first,
    rows padded to whole bytes) when samples do not fill whole bytes, otherwise
    whole bytes in the file's byte order."""
    h, w = values.shape
    if bits % 8:
        row_bytes = (w * bits + 7) // 8
        out = bytearray(row_bytes * h)
        for y in range(h):
            pos = y * row_bytes * 8
            for x in range(w):
                v = int(values[y, x])
                for b in range(bits - 1, -1, -1):
                    if (v >> b) & 1:
                        out[pos >> 3] |= 0x80 >> (pos & 7)
                    pos += 1
        return bytes(out)
    order = 'little' if byteorder == '<' else 'big'
    mask = (1 << bits) - 1
    return b''.join((int(v) & mask).to_bytes(bits // 8, order) for v in values.ravel())


def write_tiff(name, data, width, height, bits, byteorder='<', sample_format=1, compression=1, predictor=1):
    """Minimal single-strip greyscale TIFF, for layouts tifffile cannot write."""
    e = byteorder
    tags = [
        (256, 4, width), (257, 4, height), (258, 3, bits), (259, 3, compression),
        (262, 3, 1), (273, 4, None), (277, 3, 1), (278, 4, height), (279, 4, len(data)),
        (317, 3, predictor), (339, 3, sample_format),
    ]
    data_offset = 8 + 2 + 12 * len(tags) + 4
    out = bytearray((b'II' if e == '<' else b'MM') + struct.pack(e + 'HI', 42, 8))
    out += struct.pack(e + 'H', len(tags))
    for tag, typ, value in tags:
        value = data_offset if value is None else value
        field = struct.pack(e + 'H', value) + b'\0\0' if typ == 3 else struct.pack(e + 'I', value)
        out += struct.pack(e + 'HHI', tag, typ, 1) + field
    out += struct.pack(e + 'I', 0) + data
    with open(path(name), 'wb') as f:
        f.write(out)


eh, ew = 64, 80
ey, ex = np.mgrid[0:eh, 0:ew]

# Samples that do not fill whole bytes are a bit stream in either byte order.
grad12 = (ex * 4095) // (ew - 1)
for order, name in (('>', 'gray12_be.tif'), ('<', 'gray12_le.tif')):
    write_tiff(name, encode_samples(grad12, 12, order), ew, eh, 12, order)
    save_reference(name, grad12)

u24 = ex * 200000 + ey
write_tiff('uint24_le.tif', encode_samples(u24, 24, '<'), ew, eh, 24, '<')
save_reference('uint24_le.tif', u24)
i24 = (ex - 40) * 200000 - ey
write_tiff('int24_be.tif', encode_samples(i24, 24, '>'), ew, eh, 24, '>', sample_format=2)
save_reference('int24_be.tif', i24)

# Predictors in big-endian files.
u16 = (ex * 700 + ey * 3).astype(np.uint16)
u32 = (ex * 70000 + ey).astype(np.uint32)
f32e = (ex * 0.5 + ey * 0.25).astype(np.float32)
for name, values in (('be_u16_pred2.tif', u16), ('be_u32_pred2.tif', u32), ('be_f32_pred3.tif', f32e)):
    tifffile.imwrite(path(name), values, byteorder='>', compression='zlib', predictor=True)
    save_reference(name, values)

# 64-bit integers, with values that need more than 32 bits.
u64 = (ex * 100000 + ey + 2**40).astype(np.uint64)
tifffile.imwrite(path('uint64.tif'), u64)
save_reference('uint64.tif', u64)
i64 = ((ex - 40) * 100000 - ey - 2**40).astype(np.int64)
tifffile.imwrite(path('int64_be.tif'), i64, byteorder='>')
save_reference('int64_be.tif', i64)
# Horizontal differencing of 64-bit samples (GDAL writes it; tifffile does not).
raw = i64.view(np.uint64)
diff = raw.copy()
diff[:, 1:] = raw[:, 1:] - raw[:, :-1]
write_tiff('int64_pred2.tif', zlib.compress(diff.astype('>u8').tobytes()), ew, eh, 64, '>',
           sample_format=2, compression=8, predictor=2)
save_reference('int64_pred2.tif', i64)

# Larger than an overview (2048 pixels across) and without pyramid levels: views
# of the whole page come from an overview read once.
oy, ox = np.mgrid[0:1000, 0:3000]
wide = (ox + oy * 0.5).astype(np.float32)
wide[100:300, 200:500] = np.nan
tifffile.imwrite(path('overview_f32.tif'), wide, tile=(256, 256), compression='zlib', predictor=3)

# LZW whose code table fills up (runs of equal values, in large tiles): geotiff.js'
# decoder loops until it runs out of memory on these.
runs = np.repeat(np.random.default_rng(3).integers(0, 256, 512 * 512 // 50 + 1, dtype=np.uint8), 50)[:512 * 512]
lzw_runs = np.tile(runs.reshape(512, 512), (2, 2))
tifffile.imwrite(path('lzw_runs.tif'), lzw_runs, tile=(512, 512), compression='lzw')
save_reference('lzw_runs.tif', lzw_runs)

f16 = (np.sin(ex / 10.0) * np.cos(ey / 8.0)).astype(np.float16)
tifffile.imwrite(path('float16_le.tif'), f16)
tifffile.imwrite(path('float16_be.tif'), f16, byteorder='>')
save_reference('float16_le.tif', f16)
save_reference('float16_be.tif', f16)
i8 = (ex - 40).astype(np.int8)
tifffile.imwrite(path('int8.tif'), i8)
save_reference('int8.tif', i8)
tifffile.imwrite(path('lerc_f32.tif'), f32e, compression='lerc', tile=(32, 32))
save_reference('lerc_f32.tif', f32e)

# NoData: float32's minimum written with fewer digits than GDAL uses, and
# UINT32_MAX, which float32 cannot represent exactly.
nodata_f32 = f32e.copy()
nodata_f32[0:16, 0:16] = np.finfo(np.float32).min
for name, text in (('nodata_f32_short.tif', '-3.4028235e+38'), ('nodata_f32_gdal.tif', '-3.4028234663852886e+38')):
    tifffile.imwrite(path(name), nodata_f32, extratags=[(42113, 's', 0, text, True)])
nodata_u32 = u32.copy()
nodata_u32[0:16, 0:16] = 4294967295
tifffile.imwrite(path('nodata_u32_max.tif'), nodata_u32, extratags=[(42113, 's', 0, '4294967295', True)])

# One large compressed strip, to check that the pixel readout reuses decoded data.
noise = np.random.default_rng(1).integers(0, 256, (1024, 1024), dtype=np.uint8)
tifffile.imwrite(path('strip_cache.tif'), noise, compression='zlib', rowsperstrip=1024)
np.save(path('strip_cache_reference.npy'), noise)

# ---------------------------------------------------------------------------
# Large files. Values follow formulas that the tests recompute.

# Uncompressed, one strip per image or plane (tifffile's and ImageJ's default).
uy, ux = np.mgrid[0:1536, 0:2048]
tifffile.imwrite(path('uncompressed_u16.tif'), ((ux * 31 + uy * 17) % 65536).astype(np.uint16))
py, px = np.mgrid[0:1000, 0:1200]
planes = np.stack([(px + py) % 256, (px * 3) % 256, (py * 5) % 256]).astype(np.uint8)
tifffile.imwrite(path('uncompressed_planar.tif'), planes, photometric='rgb', planarconfig='separate')
# Compressed planes, large enough that each pixel of the fitted view averages several.
ly, lx = np.mgrid[0:1400, 0:2000]
large_planes = np.stack([(lx // 4 + ly // 3) % 256, (lx * 7 // 10) % 256, (ly * 3 // 5 + lx // 9) % 256]).astype(np.uint8)
tifffile.imwrite(path('planar_rgb8_lzw_large.tif'), large_planes, photometric='rgb', planarconfig='separate', tile=(256, 256),
                 compression='lzw', predictor=2)
# Several large strips (500 rows each).
tifffile.imwrite(path('uncompressed_strips.tif'), np.moveaxis(planes, 0, -1), photometric='rgb', rowsperstrip=500)
by, bx = np.mgrid[0:3000, 0:4000]
tifffile.imwrite(path('uncompressed_1bit.tif'), ((bx // 7 + by // 5) % 2).astype(bool))

# A compressed strip that decodes to more than the decoded tile cache holds (225 MB > 192 MiB).
large = np.empty((15000, 15000), np.uint8)
lx = np.arange(15000, dtype=np.int32)
for y in range(0, 15000, 500):
    large[y:y + 500] = (lx + 2 * np.arange(y, y + 500, dtype=np.int32)[:, None]) % 251
tifffile.imwrite(path('large_strip.tif'), large, compression='zlib', rowsperstrip=15000)
del large

# Pyramid levels in SubIFDs, as in OME-TIFF.
sub = (np.add.outer(np.arange(4096), np.arange(4096)) % 256).astype(np.uint8)
with tifffile.TiffWriter(path('subifd_pyramid.tif'), bigtiff=True) as tw:
    tw.write(sub, tile=(256, 256), compression='zlib', subifds=3)
    for f in (2, 4, 8):
        tw.write(sub[::f, ::f], tile=(256, 256), compression='zlib', subfiletype=1)


# Transparency masks as GDAL writes them in a COG: the image, its mask
# (NewSubfileType 4), then each pyramid level followed by its mask (5). The
# mask's edge is slanted, across tiles and the pixels a view averages, and the
# pixels it masks are black, as GDAL fills them: none may show, or count.
def mask_valid(height, width):
    my, mx = np.mgrid[0:height, 0:width]
    return (mx + my // 2) < int(0.6 * width)


def gdal_masked(name, data, photometric, compression='zlib', levels=(2, 4), tile=(256, 256), mask_tile=None, rowsperstrip=None):
    valid = mask_valid(*data.shape[:2])
    data = data.copy()
    data[~valid] = 0
    blocks = dict(tile=tile) if tile else dict(rowsperstrip=rowsperstrip)
    mask_blocks = dict(tile=mask_tile) if mask_tile else blocks
    with tifffile.TiffWriter(path(name)) as tw:
        tw.write(data, photometric=photometric, compression=compression, subfiletype=0, **blocks)
        tw.write(valid, photometric='minisblack', compression='zlib', subfiletype=4, **mask_blocks)
        for f in levels:
            tw.write(data[::f, ::f], photometric=photometric, compression=compression, subfiletype=1, **blocks)
            tw.write(valid[::f, ::f], photometric='minisblack', compression='zlib', subfiletype=5, **mask_blocks)


masked = (100 + np.add.outer(np.arange(1024), np.arange(1024)) % 50).astype(np.uint8)
gdal_masked('mask_gdal_gray.tif', masked, 'minisblack')
gdal_masked('mask_gdal_rgb.tif', np.stack([masked, masked, masked], -1), 'rgb')
# Strips, masked by tiles of another size.
gdal_masked('mask_strips.tif', masked[:200, :300], 'minisblack', levels=(), tile=None, rowsperstrip=16, mask_tile=(64, 64))
# Tiles decoded at a reduced size (JPEG 2000 in Node; JPEG in the browser), masked at full size.
ramp = (100 + np.add.outer(np.arange(1024), np.arange(1024)) // 32).astype(np.uint8)
gdal_masked('mask_j2k.tif', ramp, 'minisblack', compression='jpeg2000', levels=())
gdal_masked('mask_jpeg_gray.tif', np.tile(ramp, (2, 2)), 'minisblack', compression='jpeg', levels=())
tifffile.imwrite(path('mask_only.tif'), np.eye(64, dtype=bool), photometric='minisblack', subfiletype=4)
# A reduced image of another bit depth is not a pyramid level of the page before it.
with tifffile.TiffWriter(path('reduced_other_bits.tif')) as tw:
    tw.write(np.full((512, 512), 40000, np.uint16), subfiletype=0)
    tw.write(np.full((256, 256), 200, np.uint8), subfiletype=1)

# ---------------------------------------------------------------------------
# Display: bands, contrast, colour maps.

# Five bands of 16-bit data, as satellite images store them (minisblack, extra samples).
my, mx = np.mgrid[0:64, 0:80]
multiband = np.stack([mx * (k + 1) * 100 + my * 7 for k in range(5)]).astype(np.uint16)
tifffile.imwrite(path('multiband_u16.tif'), multiband, photometric='minisblack', planarconfig='separate')
# Compressed bands in separate planes, as satellite products store them: the planes of a
# tile are decoded and summed together. Pixels whose first band is NoData (0) or NaN are
# left out of averages, whatever the other bands hold.
qy, qx = np.mgrid[0:300, 0:340]
bands_u16 = np.stack([(qx * (k + 3) + qy * (k + 1) * 5) % 60000 + 1 for k in range(4)]).astype(np.uint16)
bands_u16[0, 40:90, 60:150] = 0
tifffile.imwrite(path('planar_u16_lzw_nodata.tif'), bands_u16, photometric='minisblack', planarconfig='separate',
                 tile=(64, 64), compression='lzw', predictor=2, extratags=[(42113, 's', 0, '0', True)])
bands_f32 = np.stack([np.sin(qx / 17.0 + k) * np.cos(qy / 23.0) * (k + 1) * 100 for k in range(3)]).astype(np.float32)
bands_f32[0, 100:180, 30:200] = np.nan
bands_f32[2, 10:20, 300:330] = np.nan
tifffile.imwrite(path('planar_f32_strips_nan.tif'), bands_f32, photometric='rgb', planarconfig='separate',
                 rowsperstrip=16, compression='zlib', predictor=3)
# A plane of a tile never written (sparse files: offset and byte count 0), which reads as
# zero: green, in the second tile of the second row of tiles (pixels 64 to 127).
zy, zx = np.mgrid[0:192, 0:256]
sparse = np.stack([(zx * (k + 1) + zy * 3) % 5000 + 100 for k in range(3)]).astype(np.uint16)
tifffile.imwrite(path('planar_sparse_u16.tif'), sparse, photometric='rgb', planarconfig='separate', tile=(64, 64),
                 compression='zlib')
with tifffile.TiffFile(path('planar_sparse_u16.tif'), mode='r+b') as tif:
    tags = tif.pages[0].tags
    hole = 1 * (3 * 4) + 1 * 4 + 1  # plane 1 of 3 x 4 tiles each, row 1, column 1
    for name in ('TileOffsets', 'TileByteCounts'):
        values = list(tags[name].value)
        values[hole] = 0
        tags[name].overwrite(values)
# 16-bit RGB whose channels span different ranges.
rgb16 = np.stack([1000 + mx * 10, 20000 + my * 100, 5000 + (mx + my) * 20], -1).astype(np.uint16)
tifffile.imwrite(path('rgb16_ranges.tif'), rgb16, photometric='rgb')

# ---------------------------------------------------------------------------
# Georeferencing (GeoTIFF tags: pixel scale, tiepoint, transformation, keys).


def geotiff(name, data, keys, ascii=None, scale=None, tiepoint=None, transformation=None, doubles=None):
    tags = []
    if scale is not None:
        tags.append((33550, 'd', 3, scale, True))
    if tiepoint is not None:
        tags.append((33922, 'd', 6, tiepoint, True))
    if transformation is not None:
        tags.append((34264, 'd', 16, transformation, True))
    directory = [1, 1, 0, len(keys)] + [v for key in keys for v in key]
    tags.append((34735, 'H', len(directory), directory, True))
    if doubles is not None:
        tags.append((34736, 'd', len(doubles), doubles, True))
    if ascii is not None:
        tags.append((34737, 's', 0, ascii, True))
    tifffile.imwrite(path(name), data, extratags=tags)


# Red = x, green = y (modulo 256): which pixel is drawn where on screen. The large
# one is larger than the test window at 100%, and three display tiles wide.
for name, (xy_h, xy_w) in [('xy_rgb.tif', (150, 200)), ('xy_rgb_large.tif', (800, 1200))]:
    xy_y, xy_x = np.mgrid[0:xy_h, 0:xy_w]
    tifffile.imwrite(path(name), np.stack([xy_x % 256, xy_y % 256, np.zeros_like(xy_x)], -1).astype(np.uint8),
                     photometric='rgb', compression='deflate')

geo = (mx + my).astype(np.uint8)
# WGS 84 / UTM zone 17N, 10 m pixels, top left corner at (630000, 4834000).
geotiff('geo_utm.tif', geo,
        [(1024, 0, 1, 1), (1025, 0, 1, 1), (1026, 34737, 22, 0), (3072, 0, 1, 32617)],
        ascii='WGS 84 / UTM zone 17N|', scale=(10, 10, 0), tiepoint=(0, 0, 0, 630000, 4834000, 0))
# WGS 84 longitude and latitude, PixelIsPoint: the tiepoint is the centre of the first pixel.
geotiff('geo_wgs84_point.tif', geo,
        [(1024, 0, 1, 2), (1025, 0, 1, 2), (2048, 0, 1, 4326)],
        scale=(0.01, 0.01, 0), tiepoint=(0, 0, 0, 105.0, 21.0, 0))
# Web Mercator with a rotated grid (ModelTransformation): 30 degrees, 2 m pixels.
c, s_ = 2 * np.cos(np.pi / 6), 2 * np.sin(np.pi / 6)
geotiff('geo_rotated_mercator.tif', geo,
        [(1024, 0, 1, 1), (1025, 0, 1, 1), (3072, 0, 1, 3857)],
        transformation=(c, -s_, 0, 11686000, -s_, -c, 0, 2391000, 0, 0, 0, 0, 0, 0, 0, 1))
# RGF93 v1 / Lambert-93 given by its EPSG code only, as GDAL writes it: Paris.
geotiff('geo_lambert93.tif', geo,
        [(1024, 0, 1, 1), (1025, 0, 1, 1), (1026, 34737, 23, 0), (3072, 0, 1, 2154), (3076, 0, 1, 9001)],
        ascii='RGF93 v1 / Lambert-93|', scale=(10, 10, 0), tiepoint=(0, 0, 0, 652000, 6862500, 0))
# A user-defined Transverse Mercator (VN-2000 TM-3, central meridian 105°45'): Ho Chi Minh City.
# Its parameters are in GeoDoubleParams; latitude and longitude convert to WGS 84.
geotiff('geo_vn2000_tm3.tif', geo,
        [(1024, 0, 1, 1), (1025, 0, 1, 1), (2048, 0, 1, 4756), (3072, 0, 1, 32767), (3074, 0, 1, 32767),
         (3075, 0, 1, 1), (3076, 0, 1, 9001), (3080, 34736, 1, 0), (3081, 34736, 1, 1), (3082, 34736, 1, 2),
         (3083, 34736, 1, 3), (3092, 34736, 1, 4)],
        doubles=(105.75, 0, 500000, 0, 0.9999), scale=(10, 10, 0), tiepoint=(0, 0, 0, 603000, 1192000, 0))
# NAD27 / UTM zone 15N: no conversion to WGS 84 is known without grids (Minneapolis).
geotiff('geo_nad27_utm.tif', geo,
        [(1024, 0, 1, 1), (1025, 0, 1, 1), (3072, 0, 1, 26715)],
        scale=(10, 10, 0), tiepoint=(0, 0, 0, 479000, 4981000, 0))

# ---------------------------------------------------------------------------
# JPEG 2000: lossless codestreams (tifffile writes them with OpenJPEG).


def set_compression(name, code, pages=(0,)):
    """Changes the Compression tag of pages, for the variants tifffile does not write (Aperio's)."""
    with tifffile.TiffFile(path(name), mode='r+b') as tif:
        for index in pages:
            tif.pages[index].tags['Compression'].overwrite(code)


tifffile.imwrite(path('jpeg2000_rgb.tif'), rgb8, photometric='rgb', compression='jpeg2000', tile=(128, 128))
tifffile.imwrite(path('jpeg2000_gray16.tif'), gray16, compression='jpeg2000', tile=(128, 128))
save_reference('jpeg2000_gray16.tif', gray16)
tifffile.imwrite(path('jpeg2000_planar.tif'), np.moveaxis(rgb8, -1, 0), photometric='rgb', planarconfig='separate',
                 compression='jpeg2000', tile=(128, 128))
# One wavelet decomposition only: tiles cannot be decoded at less than half size.
tifffile.imwrite(path('jpeg2000_one_level.tif'), rgb8, photometric='rgb', compression='jpeg2000', tile=(128, 128),
                 compressionargs={'resolutions': 2})
# Aperio's variants: RGB, and YCbCr components that the codestream does not convert.
tifffile.imwrite(path('aperio_33005.tif'), rgb8, photometric='rgb', compression='jpeg2000', tile=(128, 128))
set_compression('aperio_33005.tif', 33005)
fr, fg, fb = (rgb8[..., c].astype(np.float64) for c in range(3))
ycc8 = np.clip(np.round(np.stack([0.299 * fr + 0.587 * fg + 0.114 * fb,
                                  128 - 0.168736 * fr - 0.331264 * fg + 0.5 * fb,
                                  128 + 0.5 * fr - 0.418688 * fg - 0.081312 * fb], -1)), 0, 255).astype(np.uint8)
tifffile.imwrite(path('aperio_33003.tif'), ycc8, photometric='rgb', compression='jpeg2000', tile=(128, 128),
                 compressionargs={'mct': False})
set_compression('aperio_33003.tif', 33003)

# ---------------------------------------------------------------------------
# JPEG XL (compression 50002, as GDAL writes it): lossless, then lossy with
# libjxl's decoding as reference. Float, alpha and DNG's code (52546) too.
lossless = {'lossless': True, 'effort': 3}
tifffile.imwrite(path('jpegxl_rgb.tif'), rgb8, photometric='rgb', compression='jpegxl', compressionargs=lossless,
                 tile=(128, 128))
tifffile.imwrite(path('jpegxl_gray16.tif'), gray16, compression='jpegxl', compressionargs=lossless, tile=(128, 128))
save_reference('jpegxl_gray16.tif', gray16)
# Planes of 16 bits, decoded as grey; strips, the last of them shorter.
rgb16 = (rgb8.astype(np.uint16) * 257 + np.arange(3, dtype=np.uint16))
tifffile.imwrite(path('jpegxl_planar16.tif'), np.moveaxis(rgb16, -1, 0), photometric='rgb', planarconfig='separate',
                 compression='jpegxl', compressionargs=lossless, rowsperstrip=64)
save_reference('jpegxl_planar16.tif', rgb16)
tifffile.imwrite(path('jpegxl_gray8_strips.tif'), gray8, compression='jpegxl', compressionargs=lossless, rowsperstrip=128)
tifffile.imwrite(path('jpegxl_rgb_lossy.tif'), rgb8, photometric='rgb', compression='jpegxl',
                 compressionargs={'distance': 1.0}, tile=(128, 128))
np.save(path('jpegxl_rgb_lossy_reference.npy'), tifffile.imread(path('jpegxl_rgb_lossy.tif')))
tifffile.imwrite(path('jpegxl_dng.tif'), rgb8, photometric='rgb', compression='jpegxl', compressionargs=lossless,
                 tile=(128, 128))
set_compression('jpegxl_dng.tif', 52546)
tifffile.imwrite(path('jpegxl_float32.tif'), np.nan_to_num(f32), compression='jpegxl', compressionargs=lossless,
                 tile=(128, 128))
tifffile.imwrite(path('jpegxl_rgba.tif'), rgba, photometric='rgb', extrasamples=['unassalpha'], compression='jpegxl',
                 compressionargs=lossless, tile=(128, 128))

# LZMA (compression 34925): an .xz stream a block. As imagecodecs writes it (LZMA2,
# CRC-64), and as libtiff does (through Pillow: a Delta filter of the sample size
# first, no check); with a predictor, in a big-endian file.
tifffile.imwrite(path('lzma_rgb.tif'), rgb8, photometric='rgb', compression='lzma', tile=(128, 128))
pil_rgb.save(path('lzma_libtiff_rgb.tif'), compression='lzma')
Image.fromarray(gray16).save(path('lzma_libtiff16.tif'), compression='lzma')
save_reference('lzma_libtiff16.tif', gray16)
tifffile.imwrite(path('lzma_gray16_pred.tif'), gray16, compression='lzma', predictor=True, rowsperstrip=64, byteorder='>')
save_reference('lzma_gray16_pred.tif', gray16)
# Strips that use more of the format: each kind of check, two streams with stream
# padding between them, two Delta filters and other LZMA parameters, and noise,
# which LZMA2 stores uncompressed.
lzma_gray = gray8.copy()
lzma_gray[250:] = np.random.default_rng(7).integers(0, 256, (50, w), dtype=np.uint8)
lzma_strips = [lzma_gray[i:i + 50].tobytes() for i in range(0, h, 50)]


def xz(data, **args):
    return lzma.compress(data, format=lzma.FORMAT_XZ, **args)


lzma_streams = [
    xz(lzma_strips[0], check=lzma.CHECK_NONE, filters=[{'id': lzma.FILTER_DELTA, 'dist': 1}, {'id': lzma.FILTER_LZMA2}]),
    xz(lzma_strips[1], check=lzma.CHECK_CRC32),
    xz(lzma_strips[2], check=lzma.CHECK_SHA256),
    xz(lzma_strips[3][:7000]) + bytes(8) + xz(lzma_strips[3][7000:], check=lzma.CHECK_NONE),
    xz(lzma_strips[4], check=lzma.CHECK_CRC32, filters=[
        {'id': lzma.FILTER_DELTA, 'dist': 3}, {'id': lzma.FILTER_DELTA, 'dist': 1},
        {'id': lzma.FILTER_LZMA2, 'preset': 9, 'lc': 0, 'lp': 2, 'pb': 0}]),
    xz(lzma_strips[5]),
]
with tifffile.TiffWriter(path('lzma_variants.tif')) as tw:
    tw.write(iter(lzma_streams), shape=lzma_gray.shape, dtype=np.uint8, compression=34925, rowsperstrip=50)
save_reference('lzma_variants.tif', lzma_gray)

# An Aperio slide: the baseline image, a thumbnail, a reduced level, a label and a macro image.
# Levels are separate images of the main chain, not marked as reduced. (metadata=None: no
# second ImageDescription with tifffile's JSON, which readers would take for the description.)
sy, sx = np.mgrid[0:1536, 0:2048]
slide = np.stack([(sx // 64 + sy // 64) % 2 * 200 + 20, sx // 8, sy // 6], -1).astype(np.uint8)
aperio = 'Aperio Image Library v12.0.15 \r\n2048x1536 [0,0 2048x1536] (256x256) J2K/KDU Q=70|AppMag = 20|MPP = 0.5'
with tifffile.TiffWriter(path('aperio_slide.svs')) as tw:
    tw.write(slide, photometric='rgb', tile=(256, 256), compression='jpeg2000', description=aperio, metadata=None)
    tw.write(slide[::4, ::4], photometric='rgb', compression='jpeg', description=aperio + ' -> 512x384', metadata=None)
    tw.write(slide[::4, ::4], photometric='rgb', tile=(256, 256), compression='jpeg2000', description=aperio + ' -> 512x384', metadata=None)
    tw.write(np.full((200, 300, 3), 240, np.uint8), photometric='rgb', compression='lzw', subfiletype=1,
             description='Aperio Image Library v12.0.15\r\nlabel 300x200', metadata=None)
    tw.write(np.full((200, 600, 3), 90, np.uint8), photometric='rgb', compression='jpeg', subfiletype=9,
             description='Aperio Image Library v12.0.15\r\nmacro 600x200', metadata=None)
set_compression('aperio_slide.svs', 33005, pages=(0, 2))

# ---------------------------------------------------------------------------
# Decoded by the browser only (test/browser).

tifffile.imwrite(path('webp_rgb.tif'), rgb8, photometric='rgb', compression='webp', tile=(128, 128))
# YCbCr JPEG tiles without overviews: zoomed out, they are decoded at reduced size.
# tifffile takes YCbCr input for photometric='ycbcr' (JFIF conversion).
gy, gx = np.mgrid[0:4096, 0:4096].astype(np.float32)
r, g, b = gx * 255 / 4095, gy * 255 / 4095, np.full_like(gx, 128)
ycc = np.stack([0.299 * r + 0.587 * g + 0.114 * b,
                128 - 0.168736 * r - 0.331264 * g + 0.5 * b,
                128 + 0.5 * r - 0.418688 * g - 0.081312 * b], -1)
tifffile.imwrite(path('ycbcr_jpeg_tiled.tif'), np.clip(np.round(ycc), 0, 255).astype(np.uint8),
                 photometric='ycbcr', compression='jpeg', tile=(256, 256))
del gy, gx, r, g, b, ycc

# ---------------------------------------------------------------------------
# Text tags: XML, HTML and long text, as the metadata viewer shows them.

def text_tag(code, text):
    """An ASCII tag holding UTF-8 text, as writers of non-ASCII metadata store it (tifffile wants 7-bit ASCII)."""
    return (code, 's', 0, text.encode('utf-8'), True)


# OME-XML on one line, on the first of three channel pages; an annotation with
# many elements tests that matches past the first thousand are shown.
channels = [('DAPI', -16776961), ('GFP', 16711935), ('mCherry', -65281)]
ome = ('<?xml version="1.0" encoding="UTF-8"?>'
       '<OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" Creator="test &amp; fixtures">'
       '<Image ID="Image:0" Name="cells"><Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint8" '
       'SizeX="64" SizeY="48" SizeC="3" SizeZ="1" SizeT="1" PhysicalSizeX="0.325" PhysicalSizeXUnit="µm">'
       + ''.join(f'<Channel ID="Channel:0:{c}" Name="{name}" Color="{color}"/>' for c, (name, color) in enumerate(channels))
       + '<TiffData IFD="0" PlaneCount="3"/></Pixels></Image>'
       '<StructuredAnnotations><MapAnnotation ID="Annotation:0"><Value>'
       + ''.join(f'<M K="key{i}">value{i}</M>' for i in range(1500))
       + '</Value></MapAnnotation><CommentAnnotation ID="Annotation:1"><Value>Imaged at 37 °C</Value>'
       '</CommentAnnotation></StructuredAnnotations></OME>')
with tifffile.TiffWriter(path('meta_ome.tif')) as tw:
    for c in range(3):
        tw.write(np.full((48, 64), 60 * c, np.uint8), metadata=None, extratags=[text_tag(270, ome)] if c == 0 else [])

# HTML with a script, an image that runs script if it loads, a table, a list and a link.
html = ('<html><head><title>Scan report</title><script>window.__pwned = "script"</script>'
        '<style>body { color: red }</style></head><body><h1>Acquisition</h1>'
        '<p>Objective <b>40x</b>, scanned on 2026-11-30.</p><img src="x" onerror="window.__pwned = \'img\'">'
        '<table><tr><th>Exposure</th><td>12 ms</td></tr><tr><th>Gain</th><td>2.5</td></tr></table>'
        '<ul><li>First note</li><li>Second <a href="https://example.com/report">report</a></li></ul></body></html>')
tifffile.imwrite(path('meta_html.tif'), gray8, metadata=None, extratags=[text_tag(270, html)])

# XMP (UTF-8 bytes) and GDAL metadata besides a short plain description.
xmp = ('<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">'
       '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" '
       'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Größe</dc:title></rdf:Description></rdf:RDF>'
       '</x:xmpmeta>' + ' ' * 200 + '<?xpacket end="w"?>').encode('utf-8')
gdal_metadata = ('<GDALMetadata>\n  <Item name="DESCRIPTION" sample="0" role="description">Height</Item>\n'
                 '  <Item name="SCALE" sample="0" role="scale">0.01</Item>\n</GDALMetadata>')
tifffile.imwrite(path('meta_xmp_gdal.tif'), gray8, metadata=None,
                 extratags=[text_tag(270, 'A DEM'), (700, 'B', len(xmp), xmp, True), text_tag(42112, gdal_metadata)])

# A long plain description, cut in the info panel.
long_text = '\n'.join(f'line {i}: setting {i * 7} applied' for i in range(200))
tifffile.imwrite(path('meta_long_text.tif'), gray8, metadata=None, extratags=[text_tag(270, long_text)])

# GDAL metadata (tag 42112): band names, scale and offset, units, other items.
# An elevation model stored in centimetres above 100 m, as GDAL writes it.
ey, ex = np.mgrid[0:200, 0:300]
tifffile.imwrite(path('gdal_scaled_elevation.tif'), (1000 + ex * 10 + ey).astype(np.uint16), metadata=None, extratags=[text_tag(42112, (
    '<GDALMetadata>\n'
    '  <Item name="AREA_OR_POINT">Area</Item>\n'
    '  <Item name="SURVEY" domain="PROVENANCE">Flight 7</Item>\n'
    '  <Item name="SOURCE" sample="0">survey 2026</Item>\n'
    '  <Item name="STATISTICS_MINIMUM" sample="0">1000</Item>\n'
    '  <Item name="DESCRIPTION" sample="0" role="description">Elevation</Item>\n'
    '  <Item name="OFFSET" sample="0" role="offset">100</Item>\n'
    '  <Item name="SCALE" sample="0" role="scale">0.01</Item>\n'
    '  <Item name="UNITTYPE" sample="0" role="unittype">m</Item>\n'
    '</GDALMetadata>'))])
# Four named bands of reflectance, one named as GDAL before 2.3 wrote it (no role),
# an item of a domain, and an item of a band the image does not have.
reflectance = np.stack([(500 + ex * 3 + k * 1000 + ey).astype(np.uint16) for k in range(4)])
tifffile.imwrite(path('gdal_bands.tif'), reflectance, photometric='minisblack', planarconfig='separate', metadata=None, extratags=[text_tag(42112, (
    '<GDALMetadata>'
    + ''.join(f'<Item name="DESCRIPTION" sample="{k}" role="description">{name}</Item>' for k, name in enumerate(['Blue', 'Green', 'Red']))
    + '<Item name="DESCRIPTION" sample="3">NIR</Item>'
    + ''.join(f'<Item name="SCALE" sample="{k}" role="scale">0.0001</Item><Item name="OFFSET" sample="{k}" role="offset">-0.1</Item>' for k in range(4))
    + '<Item name="WAVELENGTH" sample="3" domain="IMAGERY">842</Item>'
    '<Item name="DESCRIPTION" sample="7" role="description">Nothing</Item>'
    '</GDALMetadata>'))])

# ---------------------------------------------------------------------------
# OME-TIFF: a series of 2 time points, 3 channels and 4 Z sections, each plane in an
# IFD with a reduced level in a SubIFD, the channels named and coloured, and a pixel
# of 0.5 µm; then an RGB series. Values say where they are: 10000 t + 1000 z + 100 c,
# plus (x + 2 y) mod 100.
ot, oc, oz, oy, ox = np.mgrid[0:2, 0:3, 0:4, 0:40, 0:48]
ome_values = (10000 * ot + 1000 * oz + 100 * oc + (ox + 2 * oy) % 100).astype(np.uint16)
with tifffile.TiffWriter(path('ome_czt.ome.tif'), ome=True) as tw:
    tw.write(ome_values, photometric='minisblack', tile=(16, 16), subifds=1, metadata={
        'axes': 'TCZYX', 'Name': 'Cells', 'PhysicalSizeX': 0.5, 'PhysicalSizeXUnit': 'µm', 'PhysicalSizeY': 0.5,
        'PhysicalSizeYUnit': 'µm', 'PhysicalSizeZ': 2.0, 'PhysicalSizeZUnit': 'µm',
        'Channel': {'Name': ['DAPI', 'GFP', 'RFP'], 'Color': [65535, 16711935, -16776961]}})
    tw.write(ome_values[..., ::2, ::2], subfiletype=1, tile=(16, 16))
    tw.write(rgb8[::10, ::10], photometric='rgb', metadata={'Name': 'Overview'})


def ome_xml(pixels, uuid='urn:uuid:5b6b1c2e-0000-4000-8000-000000000001'):
    return ('<?xml version="1.0" encoding="UTF-8"?><OME xmlns="http://www.openmicroscopy.org/Schemas/OME/2016-06" '
            f'UUID="{uuid}"><Image ID="Image:0" Name="Written by hand"><AcquisitionDate>2026-11-30T09:15:00</AcquisitionDate>'
            f'{pixels}</Image></OME>')


# Planes in IFDs out of order, each placed by its own TiffData, in the order C, T, Z; a pixel of 250 nm.
oz2, oy2, ox2 = np.mgrid[0:3, 0:24, 0:32]
order = [(1, 2), (0, 0), (1, 0), (0, 2), (0, 1), (1, 1)]  # (c, z) of each IFD
here = 'urn:uuid:5b6b1c2e-0000-4000-8000-000000000001'
tiffdata = ''.join(f'<TiffData IFD="{k}" FirstC="{c}" FirstZ="{z}" PlaneCount="1"><UUID FileName="ome_order.ome.tif">{here}</UUID></TiffData>'
                   for k, (c, z) in enumerate(order))
xml = ome_xml('<Pixels ID="Pixels:0" DimensionOrder="XYCTZ" Type="uint16" SizeX="32" SizeY="24" SizeC="2" SizeZ="3" SizeT="1" '
              'PhysicalSizeX="250" PhysicalSizeXUnit="nm"><Channel ID="Channel:0:0" Name="A"/><Channel ID="Channel:0:1" Name="B"/>'
              f'{tiffdata}</Pixels>')
with tifffile.TiffWriter(path('ome_order.ome.tif'), ome=False) as tw:
    for k, (c, z) in enumerate(order):
        tw.write((1000 * z + 100 * c + ox2 + oy2).astype(np.uint16)[0], description=xml if k == 0 else None, metadata=None)

# A multi-file OME-TIFF: its second channel is in another file, not read.
xml = ome_xml('<Pixels ID="Pixels:0" DimensionOrder="XYCZT" Type="uint8" SizeX="32" SizeY="24" SizeC="2" SizeZ="1" SizeT="1">'
              '<Channel ID="Channel:0:0" Name="Here"/><Channel ID="Channel:0:1" Name="There"/>'
              f'<TiffData IFD="0" FirstC="0" PlaneCount="1"><UUID FileName="ome_multifile.ome.tif">{here}</UUID></TiffData>'
              '<TiffData IFD="0" FirstC="1" PlaneCount="1"><UUID FileName="other.ome.tif">urn:uuid:5b6b1c2e-0000-4000-8000-000000000002</UUID></TiffData>'
              '</Pixels>')
tifffile.imwrite(path('ome_multifile.ome.tif'), np.full((24, 32), 7, np.uint8), description=xml, metadata=None, ome=False)

# ---------------------------------------------------------------------------
# ImageJ hyperstacks. Big-endian, as ImageJ writes them: 2 frames, 4 slices and 3
# channels, values as in ome_czt; a pixel of 0.5 micron, slices 1.5 apart,
# frames 0.25 s apart; shown as a composite, each channel in its LUT (blue,
# green, magenta) and display range; a label for each image, Info and
# Properties in IJMetadata.
ij_values = np.moveaxis(ome_values[..., :24, :32], 1, 2)  # TZCYX
lut = np.zeros((3, 3, 256), np.uint8)
ramp = np.arange(256, dtype=np.uint8)
lut[0, 2] = ramp
lut[1, 1] = ramp
lut[2, 0] = ramp
lut[2, 2] = ramp
tifffile.imwrite(path('imagej_hyperstack.tif'), ij_values, imagej=True, byteorder='>', resolution=(2.0, 2.0), metadata={
    'axes': 'TZCYX', 'mode': 'composite', 'unit': 'micron', 'spacing': 1.5, 'finterval': 0.25,
    'LUTs': list(lut), 'Ranges': (0.0, 4000.0, 100.0, 5000.0, 200.0, 6000.0),
    'Labels': [f'c{c} z{z} t{t}' for t in range(2) for z in range(4) for c in range(3)],
    'Info': 'Written for the tests\nExposure = 10 ms', 'Properties': {'Objective': '63x', 'Operator': 'Test'}})
# Two channels shown one at a time (tifffile's default mode, grayscale) in 3 slices: a plain uint8 stack, little-endian.
iz, ic, iy, ix = np.mgrid[0:3, 0:2, 0:24, 0:32]
tifffile.imwrite(path('imagej_gray.tif'), (50 * iz + 10 * ic + (ix + iy) % 10).astype(np.uint8), imagej=True, metadata={'axes': 'ZCYX'})
# Signed 16-bit values as ImageJ stores them: unsigned, calibrated by a straight line (-32768 + 1 x); a pixel of 0.25 µm
# (the unit escaped).
signed = (ix[0, 0] * 100 - iy[0, 0] * 300).astype(np.int32)
tifffile.imwrite(path('imagej_signed16.tif'), (signed + 32768).astype(np.uint16), imagej=True, resolution=(4.0, 4.0), metadata={
    'cf': 0, 'c0': -32768, 'c1': 1, 'vunit': 'Gray Value', 'unit': '\\u00B5m'})
# A stack with an IFD for its first image only, as ImageJ writes stacks of more than 4 GB: the other 4 follow its data.
vz, vy, vx = np.mgrid[0:5, 0:24, 0:32]
virtual = (1000 * vz + (vx + 2 * vy) % 100).astype('>u2')
tifffile.imwrite(path('imagej_virtual.tif'), virtual[0], byteorder='>', metadata=None,
                 description='ImageJ=1.54f\nimages=5\nslices=5\nunit=nm\nspacing=200\nloop=false\nmin=0.0\nmax=4100.0\n')
with open(path('imagej_virtual.tif'), 'ab') as f:
    f.write(virtual[1:].tobytes())
# Channels as the samples of each image (ImageJ's 16-bit RGB, Bio-Formats'), shown as a composite in their LUTs.
sy, sx = np.mgrid[0:24, 0:32]
samples = np.stack([(100 * c + sx + sy).astype(np.uint16) for c in range(3)])
rgb_lut = np.zeros((3, 3, 256), np.uint8)
for c in range(3):
    rgb_lut[c, c] = ramp
tifffile.imwrite(path('imagej_samples.tif'), samples, photometric='minisblack', planarconfig='separate', metadata=None,
                 description='ImageJ=1.54f\nchannels=3\nmode=composite\n',
                 extratags=tifffile.tifffile.imagej_metadata_tag({'LUTs': list(rgb_lut), 'Ranges': (0.0, 50.0, 100.0, 150.0, 200.0, 250.0)}, '<'))

# ---------------------------------------------------------------------------
# Philips TIFF: a BigTIFF slide whose levels are padded to whole tiles (1024 x 768,
# then 512 x 512 and 256 x 256 for an image of 1000 x 700, downsampled 2 and 4
# times: their sizes do not say their scale, their pixel spacings in the XML do),
# the top right tile of level 0 not written, a macro image as a stripped IFD that
# says it is reduced, and a label as a base64 JPEG in the XML only. Quadrants of
# the image: red, green, blue and yellow; padding white.
def philips_level(f, size):
    h, w = 700 // f, 1000 // f
    level = np.full((size[1], size[0], 3), 255, np.uint8)
    yy, xx = np.mgrid[0:h, 0:w]
    quadrant = (xx >= w // 2).astype(int) + 2 * (yy >= h // 2)
    colours = np.array([[200, 30, 30], [30, 200, 30], [30, 30, 200], [220, 220, 30]], np.uint8)
    level[:h, :w] = colours[quadrant]
    return level


def jpeg_bytes(colour, size):
    out = io.BytesIO()
    Image.new('RGB', size, colour).save(out, 'JPEG', quality=95)
    return out.getvalue()


# Base64 in lines of 76 characters, as Philips writes it (CR LF as character references).
label = base64.b64encode(jpeg_bytes((40, 160, 220), (120, 80))).decode()
label = '&#x0D;&#x0A;'.join(label[i:i + 76] for i in range(0, len(label), 76))
representations = ''.join(
    '<DataObject ObjectType="PixelDataRepresentation">'
    f'<Attribute Name="DICOM_PIXEL_SPACING" Group="0x0028" Element="0x0030" PMSVR="IDoubleArray">&quot;{0.00025 * f:g}&quot; &quot;{0.00025 * f:g}&quot;</Attribute>'
    f'<Attribute Name="PIIM_PIXEL_DATA_REPRESENTATION_COLUMNS" Group="0x2001" Element="0x115E" PMSVR="IUInt32">{w}</Attribute>'
    f'<Attribute Name="PIIM_PIXEL_DATA_REPRESENTATION_NUMBER" Group="0x1001" Element="0x8B02" PMSVR="IUInt16">{k}</Attribute>'
    f'<Attribute Name="PIIM_PIXEL_DATA_REPRESENTATION_ROWS" Group="0x2001" Element="0x115D" PMSVR="IUInt32">{h}</Attribute>'
    '</DataObject>' for k, (f, w, h) in enumerate([(1, 1024, 768), (2, 512, 512), (4, 256, 256)]))
philips_xml = (
    '<?xml version="1.0" encoding="UTF-8" ?>\n<DataObject ObjectType="DPUfsImport">'
    '<Attribute Name="DICOM_ACQUISITION_DATETIME" Group="0x0008" Element="0x002A" PMSVR="IString">20260102030405.000000</Attribute>'
    '<Attribute Name="DICOM_MANUFACTURER" Group="0x0008" Element="0x0070" PMSVR="IString">PHILIPS</Attribute>'
    '<Attribute Name="PIM_DP_SCANNED_IMAGES" Group="0x301D" Element="0x1003" PMSVR="IDataObjectArray"><Array>'
    '<DataObject ObjectType="DPScannedImage">'
    '<Attribute Name="PIM_DP_IMAGE_TYPE" Group="0x301D" Element="0x1004" PMSVR="IString">WSI</Attribute>'
    '<Attribute Name="DICOM_PIXEL_SPACING" Group="0x0028" Element="0x0030" PMSVR="IDoubleArray">&quot;0.00025&quot; &quot;0.00025&quot;</Attribute>'
    '<Attribute Name="PIIM_PIXEL_DATA_REPRESENTATION_SEQUENCE" Group="0x1001" Element="0x8B01" PMSVR="IDataObjectArray">'
    f'<Array>{representations}</Array></Attribute></DataObject>'
    '<DataObject ObjectType="DPScannedImage">'
    f'<Attribute Name="PIM_DP_IMAGE_DATA" Group="0x301D" Element="0x1005" PMSVR="IString">{label}</Attribute>'
    '<Attribute Name="PIM_DP_IMAGE_TYPE" Group="0x301D" Element="0x1004" PMSVR="IString">LABELIMAGE</Attribute>'
    '</DataObject></Array></Attribute>'
    '<Attribute Name="PIM_DP_UFS_BARCODE" Group="0x301D" Element="0x1002" PMSVR="IString">VEVTVC0x</Attribute>'
    '<Attribute Name="DICOM_SOFTWARE_VERSIONS" Group="0x0018" Element="0x1020" PMSVR="IStringArray">&quot;1.0&quot; &quot;2.0&quot;</Attribute>'
    '</DataObject>')
with tifffile.TiffWriter(path('philips.tiff'), bigtiff=True) as tw:
    for k, (f, size) in enumerate([(1, (1024, 768)), (2, (512, 512)), (4, (256, 256))]):
        tw.write(philips_level(f, size), photometric='rgb', compression=('jpeg', 95), tile=(256, 256), software='Philips DP v1.0',
                 subfiletype=0 if k == 0 else 1, description=philips_xml if k == 0 else f'level={k} mag={40 / f:g} quality=95', metadata=None)
    tw.write(np.full((100, 200, 3), (120, 40, 160), np.uint8), photometric='rgb', compression=('jpeg', 95), rowsperstrip=100,
             subfiletype=1, description='Macro', software='', metadata=None)
with tifffile.TiffFile(path('philips.tiff')) as t:
    offsets, counts = t.pages[0].tags['TileOffsets'], t.pages[0].tags['TileByteCounts']
with open(path('philips.tiff'), 'r+b') as f:
    for tag in (offsets, counts):
        size = {3: 2, 4: 4, 16: 8}[int(tag.dtype)]  # SHORT, LONG, LONG8
        f.seek(tag.valueoffset + 3 * size)  # tile (3, 0)
        f.write(bytes(size))

# ---------------------------------------------------------------------------
# Leica SCN: a BigTIFF whose XML says which IFD is which. A macro image of the
# whole slide (160 x 400, 156.25 µm a pixel) and its level; a brightfield region
# (256 x 192, 0.5 µm, at 5 mm, 20 mm) and its level; a fluorescence region of 2
# channels (DAPI blue, FITC green) and 2 focal planes 1 µm apart (128 x 96, values
# 100 z + 10 c + (x + y) mod 10), its IFDs not in the order the XML lists them.
# Nothing in the IFDs marks levels as reduced.
ly, lx = np.mgrid[0:96, 0:128]
fluorescence = {(c, z): (100 * z + 10 * c + (lx + ly) % 10).astype(np.uint8) for c in range(2) for z in range(2)}
gy, gx = np.mgrid[0:192, 0:256]
region = np.stack([(gx % 256), (gy % 256), np.full_like(gx, 77)], -1).astype(np.uint8)
mz, mx = np.mgrid[0:400, 0:160]
macro_image = np.stack([np.full_like(mx, 200), (mx + mz) % 200, np.full_like(mx, 30)], -1).astype(np.uint8)
leica_ifds = [  # (what, data), in the order written
    ('macro0', macro_image), ('macro1', macro_image[::4, ::4]),
    ('region0', region), ('region1', region[::4, ::4]),
    ('f1 c1 z0', fluorescence[1, 0][::4, ::4]), ('f0 c0 z1', fluorescence[0, 1]), ('f0 c0 z0', fluorescence[0, 0]),
    ('f0 c1 z0', fluorescence[1, 0]), ('f0 c1 z1', fluorescence[1, 1]), ('f1 c0 z0', fluorescence[0, 0][::4, ::4]),
    ('f1 c0 z1', fluorescence[0, 1][::4, ::4]), ('f1 c1 z1', fluorescence[1, 1][::4, ::4]),
]
ifd_of = {name: k for k, (name, _) in enumerate(leica_ifds)}


def leica_image(name, size, dimensions, view, illumination, objective, channels=''):
    dims = ''.join(f'<dimension sizeX="{w}" sizeY="{h}" r="{r}"{f" c={chr(34)}{c}{chr(34)}" if c is not None else ""}'
                   f'{f" z={chr(34)}{z}{chr(34)}" if z is not None else ""} ifd="{ifd}" />' for w, h, r, c, z, ifd in dimensions)
    return (f'<image name="{name}" uuid="urn:uuid:0"><creationDate>2026-11-30T10:00:00Z</creationDate>'
            '<device model="Leica SCN400F;Leica SCN" version="1.5.0 2011/09/07;1.5.0" />'
            f'<pixels sizeX="{size[0]}" sizeY="{size[1]}">{dims}</pixels>'
            f'<view sizeX="{view[0]}" sizeY="{view[1]}" offsetX="{view[2]}" offsetY="{view[3]}" spacingZ="{view[4]}" />'
            f'<scanSettings><objectiveSettings><objective>{objective}</objective></objectiveSettings>'
            f'<illuminationSettings><numericalAperture>0.4</numericalAperture><illuminationSource>{illumination}</illuminationSource>'
            f'</illuminationSettings>{channels}</scanSettings></image>')


leica_xml = ('<?xml version="1.0"?>\r\n<scn xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" uuid="urn:uuid:1" '
             'xmlns="http://www.leica-microsystems.com/scn/2010/10/01">'
             '<collection name="Test slide" uuid="urn:uuid:2" sizeX="25000000" sizeY="62500000"><barcode>U0NOLTQy</barcode>'
             + leica_image('macro', (160, 400), [(160, 400, 0, None, None, ifd_of['macro0']), (40, 100, 1, None, None, ifd_of['macro1'])],
                           (25000000, 62500000, 0, 0, 0), 'brightfield', 0.6)
             + leica_image('bright', (256, 192), [(256, 192, 0, None, None, ifd_of['region0']), (64, 48, 1, None, None, ifd_of['region1'])],
                           (128000, 96000, 5000000, 20000000, 0), 'brightfield', 20)
             + leica_image('fluo', (128, 96), [(128 if r == 0 else 32, 96 if r == 0 else 24, r, c, z, ifd_of[f'f{r} c{c} z{z}'])
                                               for r in range(2) for c in range(2) for z in range(2)],
                           (32000, 24000, 8000000, 21000000, 1000), 'fluorescence', 40,
                           '<channelSettings><channel index="0" name="DAPI|Empty" rgb="#0000ff" />'
                           '<channel index="1" name="FITC|Empty" rgb="#00ff00" /></channelSettings>')
             + '</collection></scn>')
with tifffile.TiffWriter(path('leica.scn'), bigtiff=True) as tw:
    for k, (name, data) in enumerate(leica_ifds):
        tw.write(data, photometric='rgb' if data.ndim == 3 else 'minisblack', compression='zlib', tile=(16, 16),
                 description=leica_xml if k == 0 else None, software='', metadata=None)

print('fixtures written to', OUT)
