import schedule from "node-schedule";
import signale from "signale";

import { observer } from "../achievements";
import { knex } from "../db";
import { acquireDailyJobLock } from "../job-lock";
import { rebuild as rebuildRatingIndex } from "../rating-index";
import { cleanupReplayLogs, initReplayLogs } from "../replay-log";
import { parseJson } from "../validate";

const updateRankHistory = async () => {
  try {
    if (!(await acquireDailyJobLock("rank-history"))) return;
    signale.info(new Date());
    signale.pending(`Updating rank history...`);
    const users = await knex("users")
      .select("userid", "rankHistory", "rating")
      .orderBy("rating", "desc");
    await rebuildRatingIndex(users);
    let rank = 0;
    for (let i = 0; i < users.length; i++) {
      const rating = Number(users[i].rating);
      if (i === 0 || rating !== Number(users[i - 1].rating)) rank = i + 1;
      const previous = parseJson(users[i].rankHistory);
      const history = [...(Array.isArray(previous) ? previous : []), rank];
      await knex("users")
        .update({ rankHistory: JSON.stringify(history.slice(-19)) })
        .where("userid", users[i].userid);
      const rated = rating > 0;
      await observer(`${users[i].userid}`, "RANK", {
        rank100: rated && rank <= 100,
        rank50: rated && rank <= 50,
        rank10: rated && rank <= 10,
        rank1: rated && rank === 1,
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
