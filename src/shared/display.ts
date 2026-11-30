/**
 * What a page looks like with a choice of bands, contrast and colour map:
 * shared by the viewer (its controls and histogram) and the decoder worker.
 */
import type { ChannelStats, ColorModel, PageInfo, ToneMode } from './protocol';

/** Samples that can be shown on their own: all but alpha. */
export function selectableBands(page: PageInfo): number[] {
  return Array.from({ length: page.samplesPerPixel }, (_, i) => i).filter((i) => i !== page.alphaSample);
}

/**
 * `bands` if the page can show them, otherwise [] (the page's own colours):
 * one band, or three for a composite, of a page with several to choose from.
 */
export function validBands(page: PageInfo, bands: readonly unknown[] | undefined): number[] {
  const choices = selectableBands(page);
  if (!Array.isArray(bands) || (bands.length !== 1 && bands.length !== 3) || choices.length < 2) {
    return [];
  }
  return bands.every((b) => choices.includes(b as number)) ? (bands as number[]).slice() : [];
}

/** How the shown samples make colours: grey for one band, RGB for three. */
export function viewModel(page: PageInfo, bands: readonly number[]): ColorModel {
  return bands.length === 1 ? 'gray' : bands.length === 3 ? 'rgb' : page.colorModel;
}

/** The samples that make the colours of the view (not alpha). */
export function colorSamples(page: PageInfo, bands: readonly number[]): number[] {
  if (bands.length) return bands.slice();
  switch (page.colorModel) {
    case 'rgb':
    case 'ycbcr':
    case 'lab':
      return [0, 1, 2];
    case 'cmyk':
      return [0, 1, 2, 3];
    default:
      return [0];
  }
}

function bitsOf(page: PageInfo, bands: readonly number[]): number {
  return page.bitsPerSample[colorSamples(page, bands)[0]] ?? page.bitsPerSample[0];
}

/** Whether the contrast can be changed: grey or RGB views, other than unsigned integers of fewer than 8 bits. */
export function isAdjustable(page: PageInfo, bands: readonly number[]): boolean {
  const model = viewModel(page, bands);
  return (model === 'gray' || model === 'rgb') && !(page.sampleFormatCode === 1 && bitsOf(page, bands) < 8);
}

/**
 * Whether the view shows measurements rather than a picture: more than 8 bits
 * per sample, signed or floating point. Its contrast is stretched by default,
 * and it takes the default colour map; pictures are shown as they are, in grey.
 */
export function isDataView(page: PageInfo, bands: readonly number[]): boolean {
  return isAdjustable(page, bands) && !(page.sampleFormatCode === 1 && bitsOf(page, bands) <= 8);
}

/** Range of the data type, for integers. */
export function fullRange(page: PageInfo, bands: readonly number[]): [number, number] | null {
  const bits = bitsOf(page, bands);
  switch (page.sampleFormatCode) {
    case 1:
      return [0, 2 ** bits - 1];
    case 2:
      return [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1];
    default:
      return null;
  }
}

/** The contrast actually used: 'full' needs integers, 'custom' a range. */
export function effectiveTone(page: PageInfo, bands: readonly number[], tone: ToneMode, range: [number, number] | null): ToneMode {
  if (tone === 'full' && !fullRange(page, bands)) return 'minmax';
  if (tone === 'custom' && !(range && range[1] > range[0])) return 'minmax';
  return tone;
}

/**
 * The values shown as black and white (the ends of the colour map), one range
 * per colour channel. `stats` holds the statistics of each colour sample, or a
 * single entry for samples stretched together (an RGB picture keeps its colour
 * balance). Views that cannot be adjusted show the range of their bits.
 */
export function viewRanges(
  page: PageInfo,
  bands: readonly number[],
  tone: ToneMode,
  range: [number, number] | null,
  stats: readonly ChannelStats[],
): [number, number][] {
  const channels = viewModel(page, bands) === 'rgb' ? 3 : 1;
  const all = (r: [number, number]) => Array.from({ length: channels }, (): [number, number] => [r[0], r[1]]);
  if (!isAdjustable(page, bands)) {
    const bits = bitsOf(page, bands);
    return all([0, bits >= 8 ? 255 : 2 ** bits - 1]);
  }
  const mode = effectiveTone(page, bands, tone, range);
  if (mode === 'custom') return all(range!);
  if (mode === 'full') return all(fullRange(page, bands)!);
  const pick = (s: ChannelStats): [number, number] => (mode === 'percentile' ? [s.p02, s.p98] : [s.min, s.max]);
  if (stats.length === 0) return all([0, 1]);
  return stats.length === 1 ? all(pick(stats[0])) : stats.slice(0, channels).map(pick);
}
