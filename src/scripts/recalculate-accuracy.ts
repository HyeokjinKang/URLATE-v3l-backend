import signale from "signale";

import { clearCaches } from "../cache";
import { knex } from "../db";
import { evaluateJudges, parseJudgeString } from "../judgement";
import { redisClient } from "../redis";

const MEDAL_CLEAR = 1;

const apply = process.argv.includes("--apply");

interface RecordRow {
  index: string;
  judge: string;
  accuracy: number;
  rank: string;
  medal: number;
  isBest: number;
}

interface Stats {
  users: number;
  records: number;
  changedRecords: number;
  unparsedJudges: number;
  rankChanges: number;
  clearChanges: number;
}

const stats: Stats = {
  users: 0,
  records: 0,
  changedRecords: 0,
  unparsedJudges: 0,
  rankChanges: 0,
  clearChanges: 0,
};

class DryRun extends Error {}

const recalculateUser = async (nickname: string) => {
  await knex
    .transaction(async (trx) => {
      const [user] = await trx("users")
        .where("nickname", nickname)
        .select("accuracy", "playtime", "clear")
        .forUpdate();
      if (!user) return;

      const rows: RecordRow[] = await trx("trackRecords")
        .where("nickname", nickname)
        .select("index", "judge", "accuracy", "rank", "medal", "isBest");

      const updates = new Map<string, Partial<RecordRow>>();
      let accuracyDelta = 0;
      let clearDelta = 0;

      for (const row of rows) {
        stats.records++;
        const counts = parseJudgeString(row.judge);
        if (!counts) {
          stats.unparsedJudges++;
          continue;
        }
        const { accuracy, rank } = evaluateJudges(counts);
        const oldMedal = Number(row.medal);
        const medal =
          rank == "F" ? oldMedal & ~MEDAL_CLEAR : oldMedal | MEDAL_CLEAR;
        accuracyDelta += accuracy - Number(row.accuracy);
        if (rank != row.rank) stats.rankChanges++;
        if (medal != oldMedal) {
          stats.clearChanges++;
          if (Number(row.isBest) == 1) {
            clearDelta += (medal & MEDAL_CLEAR) - (oldMedal & MEDAL_CLEAR);
          }
        }
        if (
          accuracy != Number(row.accuracy) ||
          rank != row.rank ||
          medal != oldMedal
        ) {
          updates.set(row.index, { accuracy, rank, medal });
        }
      }

      for (const [index, update] of updates) {
        await trx("trackRecords").where("index", index).update(update);
      }
      stats.changedRecords += updates.size;

      const playtime = Number(user.playtime);
      await trx("users")
        .where("nickname", nickname)
        .update({
          accuracy:
            playtime > 0
              ? (
                  Math.round(
                    ((Number(user.accuracy) * playtime + accuracyDelta) * 100) /
                      playtime,
                  ) / 100
                ).toFixed(2)
              : user.accuracy,
          clear: Number(user.clear) + clearDelta,
        });
      stats.users++;

      if (!apply) throw new DryRun();
    })
    .catch((err) => {
      if (!(err instanceof DryRun)) throw err;
    });
};

const main = async () => {
  signale.info(apply ? "Applying changes." : "Dry run. Pass --apply to write.");
  const users = await knex("users").select("nickname");
  for (const { nickname } of users) {
    await recalculateUser(nickname);
  }
  signale.info(stats);

  if (apply) {
    await redisClient.connect();
    await clearCaches();
    redisClient.destroy();
    signale.success(
      "Caches cleared. Run recalculate-rating.js to update the ratings.",
    );
  }
};

main()
  .catch((err) => {
    signale.error(err);
    process.exitCode = 1;
  })
  .finally(() => knex.destroy());
