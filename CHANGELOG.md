# Changelog

## 0.2.0

- Big-endian files compressed with a predictor (16- and 32-bit integers, floating point) are decoded correctly; they showed noise.
- Big-endian images with 9 to 15 bits per sample (e.g. 12-bit) show the right values; their bytes were swapped.
- 64-bit and 24-bit integer samples are supported.
- NoData is matched the way GDAL matches it: float32 NoData written with fewer digits (e.g. `-3.4028235e+38`) and values float32 cannot hold exactly (e.g. `4294967295`) are now transparent, and no longer skew the contrast stretch.
- The pixel readout reuses decoded tiles; it used to decode the tile or strip under the cursor again on every move, which was slow for large strips.
- Sample formats that cannot be shown are reported when the file opens.
- A file that changes on disk while it is loading no longer fails to open: reads asked before the change could be taken as answers to reads asked after it.
- Files whose names contain `[`, `]`, `{`, `}`, `*` or `?` now reload when they change on disk.
- Uncompressed images stored as one large strip (the default of tifffile and ImageJ) are read in parts of a few rows: showing any area no longer reads the whole image, a zoomed-out view reads only the rows it samples, and images over 512 MB no longer lose their lower part.
- Pyramid levels stored in SubIFDs (OME-TIFF) are used.
- A compressed strip too large for the tile cache is decoded once, not once for every tile in view.
- A single read larger than 512 MB is reported as an error instead of being cut short.
- While its tab is hidden, the viewer stops loading and drops the decoded data it is not showing (up to several hundred MB per file), and carries on when shown again.
- The page, contrast stretch, info panel and view (zoom and position) are restored when VS Code reopens the editor.

## 0.1.0

- Tiled rendering: only the tiles in view are read, at the level of detail the zoom needs, coarse levels first; rendered tiles are kept for panning and zooming back.
- Huge single-level images (e.g. whole-slide scans) show an overview within about a second, and zooming into any area shows it at full resolution almost immediately.
- JPEG tiles are decoded with the browser's native decoder, many times faster, and at reduced size for zoomed-out views.
- Values are read directly from decoded tiles, only where they are needed.
- Loading progress is shown as a percentage in the status bar.

- First release: TIFF/BigTIFF viewer with on-demand reading of large files, pyramid support, multi-page navigation, contrast stretching for high bit depth and float data, pixel readout, info panel, and CCITT fax decoding.
