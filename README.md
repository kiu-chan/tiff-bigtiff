# TIFF/BigTIFF

View **TIFF** and **BigTIFF** images directly in VS Code, including files far larger than memory.

Open any `.tif`, `.tiff`, `.btf`, `.tf8`, `.tf2`, `.svs` (Aperio slide) or `.scn` (Leica slide) file and it opens in the viewer.

![A 4096 × 4096 shaded relief map of synthetic terrain, stored as JPEG tiles with overviews, fitted to the window; the status bar shows the map coordinates, the latitude and longitude, and the colour under the cursor](images/screenshot-relief.jpg)

## Features

- **Classic TIFF and BigTIFF** (64-bit offsets), little- and big-endian.
- **Huge images**: the image is shown as tiles, like a map. Only the tiles in view are read, at the level of detail the zoom needs: a rough overview first, then sharper tiles as they arrive. Multi-gigabyte files are never loaded whole, not even uncompressed images stored as a single strip (as tifffile and ImageJ write them), and tiles already shown are kept for panning and zooming back.
- **Large images without overviews** (e.g. a DEM written without pyramid levels) are read once into an overview, which every zoomed-out view and the contrast statistics come from. **Gigapixel images without overviews** (e.g. whole-slide scans): the overview appears within about a second, zooming into any area shows it at full resolution almost immediately, and the zoomed-out view sharpens progressively, starting from the centre.
- **Fast decoding**: compressed tiles are decoded, and averaged for zoomed-out views, on several processor cores at once (up to four). JPEG tiles are decoded by the browser's native decoder, in parallel, and at 1/2, 1/4 or 1/8 size when that is all the zoom needs; JPEG 2000 tiles at reduced size too. Deflate is inflated by the browser's zlib, and LZW and predictors by decoders of this extension, many times faster than the JavaScript ones of geotiff.js.
- **Pyramids / overviews**, as reduced-resolution images (e.g. Cloud Optimized GeoTIFF), in SubIFDs (e.g. OME-TIFF), or as the levels of an Aperio slide (SVS) or a Philips TIFF slide: the smallest level that is sharp enough is used automatically. A slide's thumbnail, label and macro images are pages of their own.
- **Leica SCN** slides (`.scn`): the XML says which IFD is which. Each region scanned is a series, with its pyramid, and the macro image another; fluorescence channels (each in its own IFD) are shown together, in the colours and with the names the slide gives, and focal planes as Z sections. Each image's pixel size gives a scale bar and positions in µm, and the info panel shows the barcode, objective, illumination and where the region is on the slide.
- **Philips TIFF** slides: each level is placed by its pixel spacing (its size is padded to whole tiles), tiles that were never written are white, and the label and macro images stored in the XML are pages too. The size of a pixel gives a scale bar and positions in µm, and the info panel shows the barcode, scanner and acquisition date.
- **Multi-page** files: switch pages from the toolbar or with <kbd>PageUp</kbd> / <kbd>PageDown</kbd>.
- **OME-TIFF**: the OME-XML says what the planes are. Each image (series) is shown with its channels together, in the colours and with the names the file gives; its Z sections and time points are chosen with sliders, or <kbd>PageUp</kbd> / <kbd>PageDown</kbd> (Z) and <kbd>Shift</kbd>+<kbd>PageUp</kbd> / <kbd>PageDown</kbd> (T), and keep one contrast. A scale bar and the position in µm come from the size of a pixel, and the info panel summarises the series. (The planes of a multi-file OME-TIFF that are in other files are not read.)
- **ImageJ hyperstacks** (ImageJ, Fiji, tifffile): channels, slices and frames are shown the same way. A composite's channels are in the colours of their LUTs and in their display ranges; the size of a pixel, the distance between slices and the time between frames come in ImageJ's units, and calibrated values (e.g. signed 16-bit images, which ImageJ stores unsigned) show as what they are. Stacks of more than 4 GB, where ImageJ writes an IFD for the first image only, are read too. Slice labels, display mode, properties and the Info text are in the info panel.
- **Compression**: none, LZW, Deflate, JPEG, JPEG 2000 (including Aperio's), JPEG XL (grey and RGB, 8 and 16 bits, as GDAL writes it, and DNG's), PackBits, Zstandard, LZMA, WebP, LERC, and CCITT fax (modified Huffman RLE, Group 3, Group 4).
- **Pixel formats**: unsigned integers of 1 to 32 or 64 bits, signed integers of 8, 16, 24, 32 or 64 bits, 16/32/64-bit floating point; either byte order, tiled or striped, chunky or planar.
- **Colour models**: grayscale (WhiteIsZero / BlackIsZero), RGB, palette, CMYK, YCbCr, CIE L\*a\*b\*, with alpha (associated or unassociated).
- **High bit depth and float data** are contrast-stretched: *min–max*, *2%–98%*, the *full range* of the data type, or a *custom* range. NaN and GDAL NoData pixels, and those a transparency mask masks (GDAL's internal masks, as in Cloud Optimized GeoTIFFs), are shown as transparent and left out of the statistics.
- **Histogram** of the values shown, with their statistics: drag across it, or type a minimum and maximum, to choose the values shown from black to white.
- **Bands**: show any band of a multi-band image (satellite imagery, fluorescence channels…) on its own, or three bands as an RGB composite.
- **Channels**: show the channels of a multi-channel image as fluorescence microscopy does, each in a colour of its own and added together. Each can be shown or hidden, given another colour, and its own range from black to its full colour, on its own histogram.
- **Colour maps** for single-band images: viridis, magma, inferno, plasma, turbo, inverted grey, and red, green, blue, cyan, magenta or yellow.
- **Pixel readout**: the status bar shows the coordinates and the raw sample values under the cursor. Right-click to copy the value or the coordinates; <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>C</kbd> copies the values.
- **GeoTIFF**: the map coordinates under the cursor, with their latitude and longitude; the coordinate system, projection, pixel size and corner in the info panel. Latitude and longitude are known for geographic coordinates and for the common projections (Transverse Mercator and UTM, Lambert Conformal Conic, Albers, Lambert Azimuthal Equal Area, Polar and Oblique Stereographic, Mercator, Hotine Oblique Mercator), whether the file gives its coordinate system as an EPSG code (5,500 of them are known) or by its parameters. They are given on WGS 84, converted from the file's datum where a conversion is known (e.g. VN-2000, OSGB36, DHDN); otherwise on the file's own datum, which the status bar names.
- **GDAL metadata** (tag 42112): band names show in the **Bands** menu, the readout and the info panel; values that GDAL scales (scale and offset, e.g. elevations stored in centimetres) show as what they measure, in their unit, in the readout, the histogram's statistics and range, and copied values; the metadata's other items are in the info panel.
- **Export View as PNG**: the area in view, at the detail shown, with transparency, and a world file (`.pgw`) when the image is georeferenced.
- **Info panel**: format, byte order, dimensions, bit depth, compression, tiling, pyramid levels, georeferencing, and tags (description, software, date, XMP, GDAL metadata, resolution, …).
- **Metadata viewer**: descriptions and other text tags written in XML or HTML (OME-XML, XMP, GDAL metadata, the reports of slide scanners and microscopes) are shown whole and readable: XML as a tree whose elements fold, HTML as its text (headings, paragraphs, lists, tables), with search. **View** in the info panel opens it; **TIFF: Open Metadata as Text** opens a text tag in an editor, XML written on one line indented. The text is read by the extension, never as markup by the browser: nothing in it is run or loaded.
- Reloads automatically when the file changes on disk, and restores the page, display and view when VS Code reopens the editor.
- Works in VS Code for the Web (vscode.dev, github.dev), where files are read whole.

![A float32 elevation model in the viridis colour map with a 2%–98% stretch: the sea is NoData and shows as transparent, the histogram panel shows the heights and the range shown, and the status bar shows the map coordinates and the height under the cursor](images/screenshot-elevation.png)

## Controls

| Action | Mouse / trackpad | Keyboard |
| --- | --- | --- |
| Zoom | <kbd>Ctrl</kbd>/<kbd>Cmd</kbd> + wheel, pinch | <kbd>+</kbd> / <kbd>-</kbd> |
| Pan | Drag, scroll | Arrow keys (<kbd>Shift</kbd> for larger steps) |
| Fit to window | Double-click, **Fit** | <kbd>0</kbd> |
| Actual size (100%) | **1:1** | <kbd>1</kbd> |
| Next / previous page | Page selector | <kbd>PageDown</kbd> / <kbd>PageUp</kbd>, <kbd>]</kbd> / <kbd>[</kbd> |
| OME-TIFF, ImageJ: series, Z section, time point | **Series**, **Z** and **T** sliders | <kbd>PageDown</kbd> / <kbd>PageUp</kbd> (Z), with <kbd>Shift</kbd> (T) |
| Bands, colour map, contrast | **Bands**, **Colours**, **Contrast** | |
| Channels: shown or hidden, colours, ranges | **Bands** › **Channels**, then the **Channels** panel | <kbd>H</kbd> |
| Histogram and contrast range | **Histogram**, drag across the histogram | <kbd>H</kbd> |
| Info panel | **Info** | <kbd>I</kbd> |
| A text tag whole (XML, HTML, long text), and searching it | **View** in the info panel | <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>F</kbd> (search), <kbd>Enter</kbd> (next match), <kbd>Esc</kbd> (close) |
| Open the text tags in an editor | **Open as Text** in the metadata viewer, or **TIFF: Open Metadata as Text** in the command palette | |
| Copy the pixel value, coordinates, map coordinates, latitude and longitude | Right-click | <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>C</kbd> (values) |
| Export the view as PNG | Right-click, or **TIFF: Export View as PNG…** in the command palette | |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `tiffBigtiff.defaultContrast` | `minmax` | Contrast stretch of images with more than 8 bits per sample, signed integers or floating point: `minmax`, `percentile` (2%–98%) or `full` (the range of the data type). |
| `tiffBigtiff.defaultColormap` | `grey` | Colour map of single-band images of that kind. |
| `tiffBigtiff.parallelDecoding` | `true` | Decode compressed tiles on several processor cores at once (up to four, besides the viewer's own thread). Turn it off to leave the other cores to other work. Applies to open viewers at once. |

Pictures with 8 bits per sample or fewer are shown as they are, in grey, until you choose otherwise in the viewer.

## Using another editor for TIFF files

This viewer is registered as the default editor for TIFF files (`.tif`, `.tiff`, `.btf`, `.tf8`, `.tf2`, `.svs` and `.scn`). To open a file with something else, right-click it and choose **Open With…**. To change the default, use the `workbench.editorAssociations` setting: for example, if you work with Godot's binary scenes, which are also `.scn` files, map `*.scn` to `default`.

## Limitations

- Not supported: old-style JPEG (compression 6), uncompressed chroma-subsampled YCbCr, JPEG 2000 with other than 1 or 3 components, and JPEG XL with floating point samples, an alpha channel or other than 1 or 3 samples per pixel.
- Whole-slide formats whose levels are separate images without a mark (other than Aperio SVS), such as Hamamatsu NDPI, show each level as a page.
- A sharp whole-image view of a huge image without pyramid levels needs every tile of the file, so zoomed all the way out it sharpens over a while (about 2 minutes for a 52-gigapixel, 9 GB slide); a rough overview is shown meanwhile. Zooming in only reads the area in view.
- ImageJ: overlays and ROIs are not shown; a channel's LUT is shown as a ramp from black to the colour it ends at (a LUT such as Fire is not), and the display range of a single-channel image is not used (the **Contrast** mode is).
- In VS Code for the Web, files are read whole (it cannot read part of a file), so files larger than the browser's memory do not open there.
- Latitude and longitude are not shown for the rarer projections (e.g. Krovak, Cassini-Soldner, Polyconic, Equal Earth): their map coordinates are. Conversions to WGS 84 use one Helmert transformation for the area of the coordinate system, as PROJ chooses it when it has no grids: within a few metres, but not the centimetres of a grid-based conversion (NADCON, OSTN15, NTv2), and none is made for datums such as NAD27 that need a grid.

## Development

```sh
npm install
npm run build          # bundle into dist/
npm run typecheck
pip install -r test/requirements.txt
python3 test/make_fixtures.py   # writes test/fixtures/
npm test               # decoder tests against the fixtures, and extension host tests
npm run test:browser   # the webview in headless Chrome (set CHROME if it is not found)
npm run package        # build tiff-bigtiff-<version>.vsix
npm run notices        # update ThirdPartyNotices.txt after changing dependencies
```

Press <kbd>F5</kbd> in VS Code to launch an Extension Development Host.

### Releasing

Set the version in `package.json` and write its section in `CHANGELOG.md`, then push a tag `v<version>`. The [release workflow](.github/workflows/release.yml) tests, packages, publishes to the Visual Studio Marketplace and Open VSX (with the repository secrets `VSCE_PAT` and `OVSX_PAT`), and makes a GitHub release with the `.vsix`.

### How it works

- `src/tiffEditor.ts`: the custom editor in the extension host. It serves byte ranges of the file with positional reads (`src/extension.ts`), or from the file read whole in VS Code for the Web (`src/extensionWeb.ts`), and runs the commands.
- `src/webview/main.ts`: the viewer UI: canvas, zoom/pan, the display tile pyramid, info panel.
- `src/webview/worker.ts`: a Web Worker that parses and decodes the TIFF with [geotiff.js](https://github.com/geotiffjs/geotiff.js), using a block-cached byte-range source (`messageSource.ts`).
- `src/webview/tiff.ts`: page/pyramid discovery, chunked region reading with box-filter or nearest-neighbour downsampling, statistics, colour conversion, and georeferencing.
- `src/webview/pool.ts`: decoder threads: workers that the worker starts from its own script, which decode compressed tiles on other cores (the bands of a tile together, where bands are stored in separate planes), and sum them for the region being read, while it reads the file and adds up the sums.
- `src/shared/display.ts`, `colormaps.ts`, `geo.ts`: what a page looks like with a choice of bands or channels, contrast and colour map; colour maps; map coordinates.
- `src/shared/projections.ts`: map projections back to latitude and longitude (the formulas of IOGP's Guidance Note 7-2), and Helmert transformations to WGS 84.
- `src/webview/crs.ts`: the coordinate system of a GeoTIFF, from its GeoKeys or its EPSG code, looked up in `epsg-data.ts`. That table is written by `scripts/epsg_table.py` from the EPSG dataset in PROJ (`pip install pyproj`).
- `src/shared/xml.ts`: a lenient XML and HTML parser for text tags, which runs in the worker as in the page; HTML made into text, XML indented.
- `src/webview/metadata.ts`: the metadata viewer: text tags as a tree that folds (XML) or as text (HTML, plain text), searched.
- `src/webview/ccitt.ts`: CCITT T.4 / T.6 fax decoder.
- `src/webview/stack.ts`: hyperstacks (channels, Z sections, time points) as OME-TIFF and ImageJ describe them, which `tiff.ts` turns into pages; units of length and time.
- `src/webview/ome.ts`: OME-XML: the images of an OME-TIFF, their channels, Z sections and time points, and which IFD holds each plane.
- `src/webview/leica.ts`: Leica SCN's XML: the regions and macro of a slide, the IFD of each resolution, channel and focal plane, and where each region is.
- `src/webview/philips.ts`: Philips TIFF's XML: the scale of each level, the size of a pixel, the label and macro JPEGs, and what the info panel shows.
- `src/webview/imagej.ts`: ImageJ's description and IJMetadata tag: the hyperstack, its calibration, and each channel's LUT and display range.
- `src/webview/lzw.ts`, `lzma.ts`: LZW and LZMA decoders (LZMA: the .xz container, LZMA2 and the Delta filter, which libtiff applies first).
- `src/webview/jpeg.ts`: JPEG tile decoding with the browser's native decoder, optionally at reduced size (geotiff.js' decoder as fallback).
- `src/webview/jpeg2000.ts`: JPEG 2000 tile decoding with OpenJPEG (WebAssembly, `dist/webview/openjpeg.wasm`), optionally at reduced size.
- `src/webview/jpegxl.ts`: JPEG XL tile decoding, by the browser for 8 bits when it can, otherwise with libjxl (WebAssembly, `dist/webview/libjxl.wasm`). Both WebAssembly modules are fetched by the page when a file needs them (`wasm.ts`).

## License

[MIT](LICENSE). Bundles [geotiff.js](https://github.com/geotiffjs/geotiff.js) (MIT), [OpenJPEG](https://github.com/uclouvain/openjpeg) (BSD 2-clause) and [libjxl](https://github.com/libjxl/libjxl) (BSD 3-clause, with Brotli, Highway and skcms), the last two built for WebAssembly by [Cornerstone](https://github.com/cornerstonejs/codecs) (MIT). The viridis, magma, inferno and plasma colour maps are by Nathaniel J. Smith, Stéfan van der Walt and Eric Firing (CC0); turbo is by Anton Mikhailov, © Google LLC (Apache License 2.0), in the approximation of [d3-scale-chromatic](https://github.com/d3/d3-scale-chromatic). The parameters of coordinate reference systems come from the [EPSG Geodetic Parameter Dataset](https://epsg.org), owned by IOGP. The licenses of all bundled code, and the terms of that data, are in [ThirdPartyNotices.txt](ThirdPartyNotices.txt).
