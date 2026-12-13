/** Cursor track written by URLATE public/js/player.js encodeCursorTrack: { hz, scale, data: [dWallMs, dSeekMs, dX, dY, ...] }. */
export interface CursorTrackSummary {
  status: "ok" | "missing" | "invalid";
  hz: number | null;
  samples: number;
  wallMs: number | null;
  seekMs: number | null;
}

const STRIDE = 4;
const MAX_SAMPLES = 200_000;

const missing: CursorTrackSummary = {
  status: "missing",
  hz: null,
  samples: 0,
  wallMs: null,
  seekMs: null,
};

const invalid: CursorTrackSummary = { ...missing, status: "invalid" };

const isPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/** Checks the shape of the replay's cursor track for the stored log. It never rejects a submission. */
export const summarizeCursorTrack = (record: unknown): CursorTrackSummary => {
  if (!record || typeof record !== "object" || Array.isArray(record))
    return missing;
  const cursor = (record as { cursor?: unknown }).cursor;
  if (cursor === undefined) return missing;
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor))
    return invalid;
  const { hz, scale, data } = cursor as Record<string, unknown>;
  if (!isPositive(hz) || !isPositive(scale) || !Array.isArray(data))
    return invalid;
  if (data.length % STRIDE !== 0 || data.length / STRIDE > MAX_SAMPLES)
    return invalid;

  let wallMs = 0;
  let seekMs = 0;
  for (let i = 0; i < data.length; i++) {
    const value: unknown = data[i];
    if (typeof value !== "number" || !Number.isSafeInteger(value))
      return invalid;
    if (i % STRIDE === 0) {
      if (i > 0 && value < 0) return invalid;
      wallMs += value;
    } else if (i % STRIDE === 1) {
      seekMs += value;
    }
  }

  const samples = data.length / STRIDE;
  return {
    status: "ok",
    hz,
    samples,
    wallMs: samples ? wallMs : null,
    seekMs: samples ? seekMs : null,
  };
};
