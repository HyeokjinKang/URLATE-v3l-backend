/**
 * reverify-replay.ts: runs the /playRecord checks again on a rejected replay
 * log and, with --apply, registers the record and moves the log to verified.
 *
 *   node dist/scripts/reverify-replay.js <YYYY-MM-DD/unverified/name.json> [--apply]
 *   node dist/scripts/reverify-replay.js --file <local envelope.json>
 */
import fs from "fs/promises";
import signale from "signale";

import { observer } from "../achievements";
import { knex } from "../db";
import { evaluateJudges, formatJudgeString } from "../judgement";
import { getReplayChart } from "../pattern-chart";
import {
  checkAgainstPattern,
  getPatternStats,
  toPlaybackRate,
} from "../pattern-stats";
import {
  isPlayTimeValid,
  PlaySessionCheck,
  withExpectedMs,
} from "../play-session";
import { submitRecord } from "../record";
import { redisClient } from "../redis";
import { checkReplay } from "../replay-check";
import {
  deleteStoredReplayLog,
  putStoredReplayLog,
  readStoredReplayLog,
  verifiedCounterpart,
} from "../replay-log";
import { trackDifficulty } from "../services/tracks";
import { getTrackDurationMs } from "../track-duration";
import {
  isValidFileName,
  isValidNickname,
  toDifficultySelection,
  toFiniteNonNegInt,
  MAX_SCORE,
} from "../validate";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const fileIndex = args.indexOf("--file");
const localFile = fileIndex === -1 ? null : args[fileIndex + 1];
const storedPath =
  args.find(
    (arg, i) =>
      !arg.startsWith("--") && (fileIndex === -1 || i !== fileIndex + 1),
  ) ?? null;

interface Envelope {
  userid?: unknown;
  fileName?: unknown;
  verdict?: unknown;
  detail?: unknown;
  submitted?: Record<string, unknown>;
  session?: PlaySessionCheck | null;
  replay?: unknown;
}

class Rejected extends Error {}

const reject = (reason: string): never => {
  throw new Rejected(reason);
};

const verify = async (envelope: Envelope) => {
  const submitted = envelope.submitted ?? {};
  const session = envelope.session;
  if (!session || session.status !== "ok") return reject("session");
  if (typeof envelope.userid !== "string") return reject("format");

  const [user] = await knex("users")
    .select("nickname")
    .where("userid", envelope.userid);
  if (!user) return reject("user");
  const nickname: string = user.nickname;

  const fileName = envelope.fileName;
  if (!isValidFileName(fileName) || !isValidNickname(nickname))
    return reject("format");

  const counts = {
    perfect: toFiniteNonNegInt(submitted.perfect),
    great: toFiniteNonNegInt(submitted.great),
    good: toFiniteNonNegInt(submitted.good),
    bad: toFiniteNonNegInt(submitted.bad),
    miss: toFiniteNonNegInt(submitted.miss),
    bullet: toFiniteNonNegInt(submitted.bullet),
  };
  const score = toFiniteNonNegInt(submitted.score);
  const maxCombo = toFiniteNonNegInt(submitted.maxCombo);
  const difficultySelection = toDifficultySelection(
    submitted.difficultySelection,
  );
  const rate = toPlaybackRate(submitted.rate);
  if (
    Object.values(counts).some((v) => v === null) ||
    score === null ||
    maxCombo === null ||
    difficultySelection === null ||
    rate === null
  )
    return reject("format");
  const judges = counts as Record<keyof typeof counts, number>;

  const difficulty = await trackDifficulty(fileName, difficultySelection - 1);
  if (difficulty === null) return reject("unknown-track");

  const chart = await getReplayChart(fileName, difficultySelection);
  if (!chart) return reject("pattern-unavailable");

  const timed = withExpectedMs(
    session as PlaySessionCheck,
    await getTrackDurationMs(fileName),
    chart.endMs,
    rate,
  );
  if (timed.expectedMs === undefined || timed.durationMs === null)
    return reject("duration-unavailable");
  if (
    timed.activeMs === undefined ||
    !isPlayTimeValid(timed.activeMs, timed.expectedMs)
  )
    return reject("timing");

  const totalJudge = Object.values(judges).reduce((a, b) => a + b, 0);
  if (totalJudge === 0 || score > MAX_SCORE) return reject("range");

  const replayFailure = checkReplay({
    record: envelope.replay,
    counts: judges,
    score,
    maxCombo,
    chart,
    rate,
    durationMs: timed.durationMs,
    session: timed,
  });
  if (replayFailure) return reject(`replay (${replayFailure})`);

  const { accuracy, rank, medal } = evaluateJudges(judges);
  if (rank != submitted.rank || accuracy != Number(submitted.accuracy))
    return reject("rank");

  const patternStats = await getPatternStats(fileName, difficultySelection);
  if (!patternStats) return reject("pattern-unavailable");
  if (!checkAgainstPattern(patternStats, judges, score, maxCombo, rate))
    return reject("pattern");

  return {
    userid: envelope.userid as string,
    judges,
    accuracy,
    rank,
    medal,
    submission: {
      fileName,
      nickname,
      rank,
      record: score,
      maxcombo: maxCombo,
      medal,
      difficultySelection,
      difficulty: difficulty as number,
      judge: formatJudgeString(judges),
      accuracy,
      rate,
    },
  };
};

const main = async () => {
  if (!localFile && !storedPath) {
    signale.error(
      "Usage: reverify-replay.js <YYYY-MM-DD/unverified/name.json> [--apply] | --file <path>",
    );
    process.exitCode = 1;
    return;
  }
  if (localFile && apply) {
    signale.error("--apply needs a stored log path, not --file.");
    process.exitCode = 1;
    return;
  }

  const verifiedPath = storedPath ? verifiedCounterpart(storedPath) : null;
  if (storedPath && !verifiedPath) {
    signale.error("The path must be YYYY-MM-DD/unverified/<name>.json.");
    process.exitCode = 1;
    return;
  }

  await redisClient.connect();
  try {
    const envelope = (
      localFile
        ? JSON.parse(await fs.readFile(localFile, "utf8"))
        : await readStoredReplayLog(storedPath as string)
    ) as Envelope | null;
    if (!envelope) {
      signale.error("Log not found.");
      process.exitCode = 1;
      return;
    }
    signale.info(
      `Stored verdict: ${String(envelope.verdict)} (${String(envelope.detail)})`,
    );

    let verified: Awaited<ReturnType<typeof verify>>;
    try {
      verified = await verify(envelope);
    } catch (err) {
      if (!(err instanceof Rejected)) throw err;
      signale.warn(`Still rejected: ${err.message}`);
      process.exitCode = 2;
      return;
    }
    signale.success("Passes every check.", verified.submission);
    if (!apply) {
      signale.info("Dry run. Pass --apply to register the record.");
      return;
    }

    if (await readStoredReplayLog(verifiedPath as string)) {
      signale.error(
        "A verified copy already exists, so it was registered before.",
      );
      process.exitCode = 1;
      return;
    }
    await putStoredReplayLog(verifiedPath as string, {
      ...envelope,
      verdict: "ok",
      detail: "reverified",
      reverifiedAt: Date.now(),
    });
    try {
      await observer(verified.userid, "JUDGE", {
        ...verified.judges,
        accuracy: verified.accuracy,
        rank: verified.rank,
        medal: verified.medal,
      });
      await submitRecord(verified.submission);
    } catch (err) {
      await deleteStoredReplayLog(verifiedPath as string);
      throw err;
    }
    await deleteStoredReplayLog(storedPath as string);
    signale.success(`Registered and moved the log to ${verifiedPath}.`);
  } finally {
    redisClient.destroy();
  }
};

main()
  .catch((err) => {
    signale.error(err);
    process.exitCode = 1;
  })
  .finally(() => knex.destroy());
