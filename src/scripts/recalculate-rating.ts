/**
 * recalculate-rating.ts: recalculates the rating of every record and user, and
 * fills in the playback rate of records saved without one.
 *
 *   node dist/scripts/recalculate-rating.js [--apply]
 */
import signale from "signale";

import { clearCaches } from "../cache";
import { knex } from "../db";
import { JudgeCounts, parseJudgeString } from "../judgement";
import { SCORE_BASE, toNumber } from "../pattern-rules";
import {
  computePatternStats,
  fetchPattern,
  rateFactor,
} from "../pattern-stats";
import { calculateRating } from "../rating";
import { rebuild as rebuildRatingIndex } from "../rating-index";
import { redisClient } from "../redis";
import { parseJson } from "../validate";

const apply = process.argv.includes("--apply");

const WHEEL_NOTE = 1;
const TOP_USERS = 30;

/** Records before this were scored and judged by the rules older than v1.0.0-rc.6. */
const NEW_JUDGEMENT_DATE = new Date("2026-10-29T00:00:00Z");

/** Score factors this close to 1 are read as the 1x rate. */
const NORMAL_FACTOR_MIN = 0.92;
const NORMAL_FACTOR_MAX = 1.04;

/** The rates the song select screen offers: 0.5 to 2 in steps of 0.1. */
const SELECTABLE_RATES = Array.from({ length: 16 }, (_, i) => (i + 5) / 10);

interface Chart {
  level: number;
  notes: number;
  wheels: number;
  holds: number;
  holdTickWeight: number;
}

interface RecordRow {
  index: string;
  filename: string;
  difficulty: number;
  record: number;
  judge: string;
  accuracy: number;
  rate: number | null;
  rating: number;
  date: Date;
}

interface UserChange {
  nickname: string;
  before: number;
  after: number;
}

const stats = {
  users: 0,
  changedUsers: 0,
  records: 0,
  changedRecords: 0,
  estimatedRates: 0,
  unknownRates: 0,
  unratedRecords: 0,
  removedRatings: 0,
};
const estimatedRates: Record<string, number> = {};

const chartKey = (fileName: string, difficulty: number) =>
  `${fileName}/${difficulty}`;

const loadCharts = async () => {
  const charts = new Map<string, Chart>();
  const tracks = await knex("tracks").select("fileName", "difficulty");
  for (const track of tracks) {
    const levels = parseJson(track.difficulty);
    if (!Array.isArray(levels)) {
      throw new Error(`Cannot read the levels of ${track.fileName}.`);
    }
    for (const [i, value] of levels.entries()) {
      const level = Number(value);
      if (!(level > 0)) continue;
      const pattern = await fetchPattern(track.fileName, i);
      const patternStats = computePatternStats(pattern);
      if (!patternStats) {
        throw new Error(`Cannot read the pattern ${track.fileName}/${i}.`);
      }
      const { patterns } = pattern as { patterns: { value?: unknown }[] };
      charts.set(chartKey(track.fileName, i + 1), {
        level,
        notes: patternStats.notes,
        wheels: patterns.filter((n) => toNumber(n?.value) === WHEEL_NOTE)
          .length,
        holds: patternStats.judges - patternStats.notes,
        holdTickWeight: patternStats.holdTickWeight,
      });
    }
  }
  if (!charts.size) throw new Error("No rated chart found.");
  return charts;
};

/**
 * Notes' worth of score at the 1x rate. The old rules scored a wheel note and
 * the end of a hold as one Perfect each and only judged them when failed.
 */
const scoredNotes = (chart: Chart, counts: JudgeCounts, date: Date) => {
  const { perfect, great, good, bad, miss } = counts;
  const judged = perfect + great + good + bad + miss;
  if (!judged) return 0;
  if (date < NEW_JUDGEMENT_DATE) {
    const visible = chart.notes - chart.wheels;
    const failed = Math.max(judged - visible, 0);
    const unpressed = visible
      ? (Math.max(miss - failed, 0) * chart.holds) / visible
      : 0;
    const unjudged = chart.wheels + chart.holds - failed - unpressed;
    return (
      perfect + great * 0.5 + good * 0.2 + bad * 0.05 + Math.max(unjudged, 0)
    );
  }
  const quality = (perfect + great * 0.8 + good * 0.4 + bad * 0.1) / judged;
  return (
    quality * (chart.notes + chart.holds - chart.holdTickWeight) +
    chart.holdTickWeight * (1 - miss / judged)
  );
};

const estimateRate = (row: RecordRow, chart: Chart): number | null => {
  const counts = parseJudgeString(row.judge);
  if (!counts) return null;
  const scored = scoredNotes(chart, counts, row.date);
  if (!scored) return null;
  const factor = (Number(row.record) / SCORE_BASE) * (chart.notes / scored);
  if (factor >= NORMAL_FACTOR_MIN && factor <= NORMAL_FACTOR_MAX) return 1;
  return SELECTABLE_RATES.reduce((best, rate) =>
    Math.abs(rateFactor(rate) - factor) < Math.abs(rateFactor(best) - factor)
      ? rate
      : best,
  );
};

const resolveRate = (row: RecordRow, chart: Chart) => {
  if (row.rate !== null) return Number(row.rate);
  const rate = estimateRate(row, chart);
  if (rate === null) {
    stats.unknownRates++;
    return 1;
  }
  stats.estimatedRates++;
  estimatedRates[rate] = (estimatedRates[rate] ?? 0) + 1;
  return rate;
};

const recalculateUser = (
  nickname: string,
  charts: Map<string, Chart>,
): Promise<UserChange | null> =>
  knex.transaction(async (trx) => {
    const [user] = await trx("users")
      .where("nickname", nickname)
      .select("rating")
      .forUpdate();
    if (!user) return null;

    const rows: RecordRow[] = await trx("trackRecords")
      .where("nickname", nickname)
      .select(
        "index",
        "filename",
        "difficulty",
        "record",
        "judge",
        "accuracy",
        "rate",
        "rating",
        "date",
      )
      .orderBy("date", "asc");

    const rates = new Map<string, number>();
    const best = new Map<string, { index: string; rating: number }>();
    for (const row of rows) {
      stats.records++;
      const key = chartKey(row.filename, Number(row.difficulty));
      const chart = charts.get(key);
      if (!chart) {
        stats.unratedRecords++;
        if (Number(row.rating) > 0) stats.removedRatings++;
        continue;
      }
      const rate = resolveRate(row, chart);
      rates.set(row.index, rate);
      const rating = calculateRating(Number(row.accuracy), chart.level, rate);
      const current = best.get(key);
      if (!current || rating >= current.rating) {
        best.set(key, { index: row.index, rating });
      }
    }

    const ratings = new Map(
      [...best.values()].map(({ index, rating }) => [index, rating]),
    );
    for (const row of rows) {
      const update: { rating?: number; rate?: number } = {};
      const rating = ratings.get(row.index) ?? 0;
      if (rating !== Number(row.rating)) update.rating = rating;
      const rate = rates.get(row.index);
      if (row.rate === null && rate !== undefined) update.rate = rate;
      if (!Object.keys(update).length) continue;
      stats.changedRecords++;
      if (apply) {
        await trx("trackRecords").where("index", row.index).update(update);
      }
    }

    const before = Number(user.rating);
    const after = [...ratings.values()].reduce((sum, r) => sum + r, 0);
    stats.users++;
    if (after !== before) {
      stats.changedUsers++;
      if (apply) {
        await trx("users")
          .where("nickname", nickname)
          .update({ rating: after });
      }
    }
    return { nickname, before, after };
  });

const printRanking = (changes: UserChange[]) => {
  const rankOf = (key: "before" | "after", value: number) =>
    changes.filter((change) => change[key] > value).length + 1;
  console.table(
    [...changes]
      .sort((a, b) => b.after - a.after)
      .slice(0, TOP_USERS)
      .map(({ nickname, before, after }) => ({
        nickname,
        rank: `${rankOf("before", before)} -> ${rankOf("after", after)}`,
        rating: `${(before / 100).toFixed(2)} -> ${(after / 100).toFixed(2)}`,
      })),
  );
};

const main = async () => {
  signale.info(apply ? "Applying changes." : "Dry run. Pass --apply to write.");
  const charts = await loadCharts();
  const users = await knex("users").select("nickname");
  const changes: UserChange[] = [];
  for (const { nickname } of users) {
    const change = await recalculateUser(nickname, charts);
    if (change) changes.push(change);
  }
  printRanking(changes);
  signale.info({ ...stats, ratesByEstimate: estimatedRates });

  if (apply) {
    await redisClient.connect();
    await rebuildRatingIndex(await knex("users").select("userid", "rating"));
    await clearCaches();
    redisClient.destroy();
    signale.success("Rating index rebuilt and caches cleared.");
  }
};

main()
  .catch((err) => {
    signale.error(err);
    process.exitCode = 1;
  })
  .finally(() => knex.destroy());
