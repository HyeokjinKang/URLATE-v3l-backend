/** Must match the scoring and trigger rules in URLATE public/modules and public/js/player.js. */

export const BPM_TRIGGER = 2;
export const END_TRIGGER = 6;

/** The play finishes this many beats before the end trigger. */
export const END_MARGIN_BEATS = 2;

export const SCORE_BASE = 100_000_000;

export const holdTickCount = (duration: number) =>
  Math.max(Math.ceil(duration) - 1, 0) + 2;

export const toNumber = (value: unknown, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};
