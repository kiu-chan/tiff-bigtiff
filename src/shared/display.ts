/**
 * What a page looks like with a choice of bands, contrast and colour map:
 * shared by the viewer (its controls and histogram) and the decoder worker.
 */
import type { ChannelSpec, ChannelStats, ColorModel, PageInfo, ToneMode } from './protocol';

/** How a sample's values convert to what they measure (GDAL's scale and offset), and its unit. */
export interface Scaling {
  scale: number;
  offset: number;
  unit: string;
}

/** The scaling of a sample: scale 1 and offset 0 where the file gives none. */
export function scalingOf(page: PageInfo, sample: number): Scaling {
  const band = page.bands[sample];
  return { scale: band?.scale ?? 1, offset: band?.offset ?? 0, unit: band?.unit ?? '' };
}

/** Whether a scaling changes values. */
export function isScaled(scaling: Scaling): boolean {
  return scaling.scale !== 1 || scaling.offset !== 0;
}

/** A sample value in what it measures; NaN and NoData stay as they are. */
export function measured(page: PageInfo, sample: number, value: number): number {
  if (value !== value || value === page.noData) return value;
  const { scale, offset } = scalingOf(page, sample);
  return value * scale + offset;
}

/**
 * The scaling of some samples shown with one range (a contrast range, typed or
 * dragged): theirs if they share it and it keeps the order of values; none
 * (scale 1, offset 0) otherwise, so that the range is in stored values.
 */
export function sharedScaling(page: PageInfo, samples: readonly number[]): Scaling {
  const [first, ...rest] = samples.map((s) => scalingOf(page, s));
  const same = rest.every((s) => s.scale === first.scale && s.offset === first.offset && s.unit === first.unit);
  return first && same && first.scale > 0 ? first : { scale: 1, offset: 0, unit: '' };
}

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

/** Whether a page can be shown as channels in colours: it has two samples or more besides alpha. */
export function canShowChannels(page: PageInfo): boolean {
  return selectableBands(page).length >= 2;
}

/** The channels of `channels` that the page has; none if it cannot show channels. */
export function validChannels(page: PageInfo, channels: readonly ChannelSpec[] | undefined): ChannelSpec[] {
  const choices = selectableBands(page);
  return Array.isArray(channels) && choices.length >= 2 ? channels.filter((c) => choices.includes(c.sample)) : [];
}

/** Colours of the first channels, where the file gives none: blue, green, red, magenta, cyan, yellow. */
const CHANNEL_COLORS: [number, number, number][] = [
  [0, 0, 255],
  [0, 255, 0],
  [255, 0, 0],
  [255, 0, 255],
  [0, 255, 255],
  [255, 255, 0],
];

/**
 * The colour of the `index`th channel by default: those above, then hues a
 * golden angle apart; for the first three of an RGB image, red, green and blue.
 */
export function defaultChannelColor(index: number, page?: PageInfo): [number, number, number] {
  if (page?.colorModel === 'rgb' && index < 3) return [index === 0 ? 255 : 0, index === 1 ? 255 : 0, index === 2 ? 255 : 0];
  if (index < CHANNEL_COLORS.length) return [...CHANNEL_COLORS[index]];
  const hue = (30 + (index - CHANNEL_COLORS.length) * 137.508) % 360;
  // Full saturation and value: each component rises, holds and falls around the wheel.
  const component = (n: number) => {
    const k = (n + hue / 60) % 6;
    return Math.round(255 * (1 - Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [component(5), component(3), component(1)];
}

/**
 * The values shown from black to full colour, per channel: its own range, or
 * one from the contrast mode and its statistics (`stats`, by channel, where
 * known), as it would be shown alone.
 */
export function channelRanges(
  page: PageInfo,
  channels: readonly ChannelSpec[],
  tone: ToneMode,
  stats: readonly (ChannelStats | undefined)[],
): [number, number][] {
  return channels.map((channel, i) => {
    const own = channel.range;
    if (own && own[1] > own[0]) return [own[0], own[1]];
    const known = stats[i];
    return viewRanges(page, [channel.sample], tone, null, known ? [known] : [])[0];
  });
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
