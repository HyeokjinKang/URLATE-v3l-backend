import schedule from "node-schedule";
import signale from "signale";

import { observer, RANK_ALIASES } from "../achievements";
import { knex } from "../db";
import { acquireDailyJobLock } from "../job-lock";
import { rebuild as rebuildRatingIndex } from "../rating-index";
import { cleanupReplayLogs, initReplayLogs } from "../replay-log";
import { parseJson } from "../validate";

const HISTORY_LENGTH = 19;
const HISTORY_CHUNK_SIZE = 500;

interface RankedUser {
  userid: string;
  rankHistory: string;
  ownedAlias: string;
  alias: number;
  rank: number;
}

const saveRankHistory = async (users: RankedUser[]) => {
  const bindings = users.flatMap(({ userid, rankHistory, rank }) => {
    const previous = parseJson(rankHistory);
    const history = [...(Array.isArray(previous) ? previous : []), rank];
    return [userid, JSON.stringify(history.slice(-HISTORY_LENGTH))];
  });
  const cases = users.map(() => "WHEN ? THEN ?").join(" ");
  await knex("users")
    .update({
      rankHistory: knex.raw(
        `CASE userid ${cases} ELSE rankHistory END`,
        bindings,
      ),
    })
    .whereIn(
      "userid",
      users.map(({ userid }) => userid),
    );
};

const holdsRankAlias = ({ ownedAlias, alias }: RankedUser) => {
  const owned = parseJson<number[]>(ownedAlias) ?? [];
  return RANK_ALIASES.some((id) => owned.includes(id) || Number(alias) === id);
};

const updateRankHistory = async () => {
  try {
    if (!(await acquireDailyJobLock("rank-history"))) return;
    signale.info(new Date());
    signale.pending(`Updating rank history...`);
    const users = await knex("users")
      .select("userid", "rankHistory", "rating", "ownedAlias", "alias")
      .orderBy("rating", "desc");
    await rebuildRatingIndex(users);
    let rank = 0;
    const ranked = users.map((user, i) => {
      const rating = Number(user.rating);
      if (i === 0 || rating !== Number(users[i - 1].rating)) rank = i + 1;
      return { ...user, rank, titleRank: rating > 0 ? rank : Infinity };
    });

    for (let i = 0; i < ranked.length; i += HISTORY_CHUNK_SIZE) {
      await saveRankHistory(ranked.slice(i, i + HISTORY_CHUNK_SIZE));
    }

    for (const user of ranked) {
      if (user.titleRank > 100 && !holdsRankAlias(user)) continue;
      await observer(`${user.userid}`, "RANK", {
        rank100: user.titleRank <= 100,
        rank50: user.titleRank <= 50,
        rank10: user.titleRank <= 10,
        rank1: user.titleRank === 1,
      });
    }
    signale.info(new Date());
    signale.success(`Rank history updated.`);
  } catch (err) {
    signale.error(`Failed to update rank history.`);
    signale.error(err);
  }
};

const cleanupLogs = async () => {
  try {
    if (!(await acquireDailyJobLock("replay-log-cleanup"))) return;
    await cleanupReplayLogs();
  } catch (err) {
    signale.error(err);
  }
};

export const scheduleJobs = () => {
  initReplayLogs().catch((err) => signale.error(err));
  schedule.scheduleJob("59 23 * * *", updateRankHistory);
  schedule.scheduleJob("30 4 * * *", cleanupLogs);
};
