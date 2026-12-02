# Changelog

## 0.3.0

- GeoTIFFs with internal transparency masks, as GDAL writes them in Cloud Optimized GeoTIFFs: zoomed out, a single-band image showed the mask of a pyramid level instead of the image, and in other images the masks of pyramid levels showed as extra pages. Masks are now kept apart from the images and their levels.
- A reduced-resolution image of another bit depth or sample format than the image before it is shown as a page of its own, not used as a pyramid level, where its values were shown on the wrong scale.
- GDAL's internal transparency masks are applied: the pixels a mask masks are transparent, at every pyramid level (each with its own mask) and in tiles decoded at a reduced size, and are left out of zoomed-out averages, the statistics and the histogram, as NoData is; the black under them used to show, and darken the edges of what they leave. The pointer readout says when a pixel is masked, and the info panel when a page has a mask. (The tiles of masked pages are averaged by the viewer's worker, not by the decoder threads.)
- GDAL metadata (tag 42112) is read: band names show in the **Bands** menu, the readout and the info panel. Values that GDAL scales (scale and offset, e.g. elevations stored in centimetres, reflectance in ten-thousandths) show as what they measure, in their unit: in the readout (with the stored value), the histogram's statistics, the range typed or shown, and copied values. The metadata's other items (of the image and of each band, but statistics) are listed in the info panel.
- Latitude and longitude for many more GeoTIFFs: Transverse Mercator (any, as national grids use it, and south orientated), Lambert Conformal Conic (one or two standard parallels), Albers Equal Area, Lambert Azimuthal Equal Area, Polar Stereographic, Oblique Stereographic, Mercator and Hotine Oblique Mercator, computed by the extension itself. The coordinate system can be given as one of 5,500 EPSG codes (those of these projections, from the EPSG dataset), or by its parameters (GeoKeys), in any linear unit (e.g. US survey feet) and from any prime meridian. Latitude and longitude are converted to WGS 84 with the datum's Helmert transformation where one is known (e.g. VN-2000, OSGB36, DHDN, Amersfoort, CH1903+), or the one the file gives (GeogTOWGS84GeoKey); otherwise they are on the file's own datum, which the status bar names (e.g. "(NAD27)"). The info panel shows the projection, and which datum latitude and longitude are on.
- JPEG XL (compression 50002, as GDAL and tifffile write it, and 52546 of DNG): grey and RGB, 8 and 16 bits, lossless or lossy. 8-bit images are decoded by the browser where it decodes JPEG XL itself (Chromium again does; VS Code 1.148 does not yet), otherwise by libjxl in WebAssembly, which is loaded the first time a file needs it, as the JPEG 2000 decoder is. Floating point samples and alpha channels are not supported, and said so.
- LZMA (compression 34925), as libtiff (and so GDAL) and tifffile write it, is decoded by the extension itself, on the decoder threads.
- Channels: the samples of a multi-channel image can be shown as fluorescence microscopy shows them, each in a colour of its own (blue, green, red, magenta, cyan, yellow, then others; red, green and blue for an RGB image) and added together (**Bands** › **Channels**). The **Channels** panel lists them: each can be shown or hidden, given another colour, and a range of its own from black to its full colour, chosen on its histogram; the others follow the **Contrast** mode. These choices are restored with the editor.
- OME-TIFF: the OME-XML is read. Each image (series) is shown as one page per Z section and time point, its channels (one IFD each) read together and shown as channels, in the colours and with the names the file gives; the pyramid levels of each channel's IFD (SubIFDs) are used. A **Series** selector replaces the page selector, and **Z** and **T** sliders (and <kbd>PageUp</kbd> / <kbd>PageDown</kbd>, with <kbd>Shift</kbd> for T) move through the planes, keeping the view, and the contrast of the series. A scale bar, and the position in µm in the status bar, come from the size of a pixel; the info panel summarises the series (size, channels, dimension order, pixel size, Z step). The planes of a multi-file OME-TIFF that are in other files are not read: the pages of the file are shown, and the info panel says why.
- A metadata viewer shows the description and the other text tags of a page whole. XML (OME-XML, XMP, GDAL metadata, the descriptions of slide scanners) is shown as a tree whose elements fold, HTML as its text (headings, paragraphs, lists, tables), other text line by line; all of it can be searched (<kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>F</kbd>). **View** in the info panel opens it. **Open as Text** there, or **TIFF: Open Metadata as Text** in the command palette, opens a text tag in an editor, with XML written on one line indented. The text is read by the extension itself, never as markup by the browser: nothing in it is run or loaded.
- The info panel lists XMP (tag 700) and GDAL metadata (tag 42112), and shows XML and HTML as what they are (e.g. "XML, &lt;OME&gt;, 40,523 characters"). Long text there is cut as before, and **View** shows the rest.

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
- Multi-band images: any band can be shown alone, in grey or a colour map, or three bands as an RGB composite (**Bands** in the toolbar).
- Colour maps for single-band images: viridis, magma, inferno, plasma, turbo, inverted grey, and single colours for fluorescence channels.
- A histogram of the values shown (**Histogram**, <kbd>H</kbd>), and a contrast range of your own: type it, or drag across the histogram. 8-bit images can be stretched too; they are still shown as stored by default.
- GeoTIFF: the status bar shows the map coordinates under the pointer, with latitude and longitude for geographic, UTM and Web Mercator coordinate systems, and the info panel shows the coordinate system, pixel size and corner.
- The context menu copies the value, the pixel coordinates, the map coordinates or the latitude and longitude of the pixel under the pointer; <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>C</kbd> copies the values under the pointer.
- **Export View as PNG** (context menu or command palette) saves the area in view at the detail shown, with transparency, and a world file (`.pgw`) for georeferenced images.
- Settings: `tiffBigtiff.defaultContrast` and `tiffBigtiff.defaultColormap`, for images with more than 8 bits per sample, signed integers or floating point; `tiffBigtiff.parallelDecoding`.
- Works in VS Code for the Web (vscode.dev, github.dev), where files are read whole.
- JPEG 2000 (compression 34712, and Aperio's 33003 and 33005), decoded with OpenJPEG in WebAssembly, loaded when a file needs it. Zoomed out, tiles are decoded at reduced size.
- Aperio slides (SVS): the pyramid levels are used, where each was shown as a separate page, and the thumbnail, label and macro images are pages of their own, named. `.svs` files open in the viewer.
- Opening a TIFF file no longer reports "multiple default editors": the viewer was registered for `*.tif` and `*.TIF` alike, which VS Code matches as one pattern, and so counted twice.
- LZW images whose code table fills up, as with runs of equal values, are decoded; they failed with "Invalid array length". LZW is now decoded by the extension itself, about a hundred times faster.
- Faster decoding: Deflate is inflated by the browser's own zlib, and predictors (in particular the floating point predictor, which GDAL uses for float rasters) are undone several times faster.
- Large pages without small enough pyramid levels are read once, into an overview of 2048 pixels, which the contrast statistics and every zoomed-out view come from; they were read up to three times. Loading progress is shown meanwhile, and 8-bit images appear while it is read. A 10000 × 10000 float32 DEM without overviews is shown whole in 2.3 s instead of 18 s, and in about 1 s on several cores (below).
- Compressed tiles are decoded on several processor cores at once, by up to four decoder threads, which also average the tiles they decode for zoomed-out views (all the bands of a tile on one thread, where bands are stored in separate planes, as in many satellite products), while the viewer's worker reads the file and adds up what they send back; the next tiles are read and decoded meanwhile. Images without pyramid levels show about twice as fast (an 8000 × 8000 LZW RGB image in 0.6 s instead of 1.2 s), and JPEG 2000 slides zoom in twice as fast. The values shown are the same as on one core. The setting `tiffBigtiff.parallelDecoding` turns it off.
- The statistics of a page are computed when a contrast stretch or the histogram needs them: 8-bit pictures without pyramid levels no longer wait for them.
- The pixel readout names the pixel drawn under the pointer; it could name its neighbour in a window of odd size, or after zooming about a point.
- The view is drawn again, sharp, when the window moves to a screen of another pixel density.

## 0.1.0

- Tiled rendering: only the tiles in view are read, at the level of detail the zoom needs, coarse levels first; rendered tiles are kept for panning and zooming back.
- Huge single-level images (e.g. whole-slide scans) show an overview within about a second, and zooming into any area shows it at full resolution almost immediately.
- JPEG tiles are decoded with the browser's native decoder, many times faster, and at reduced size for zoomed-out views.
- Values are read directly from decoded tiles, only where they are needed.
- Loading progress is shown as a percentage in the status bar.

- First release: TIFF/BigTIFF viewer with on-demand reading of large files, pyramid support, multi-page navigation, contrast stretching for high bit depth and float data, pixel readout, info panel, and CCITT fax decoding.
