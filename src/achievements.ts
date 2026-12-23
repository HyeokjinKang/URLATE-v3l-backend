import signale from "signale";

import config from "./config";
import { knex } from "./db";
import { getOrSet, invalidate, keys } from "./cache";
import { parseJson } from "./validate";

const GAME_SERVER_TIMEOUT_MS = 3000;

interface Data {
  [key: string]: string | number | boolean | undefined;
}

interface Achievement {
  title_ko: string;
  title_en: string;
  detail_ko: string;
  detail_en: string;
  rewards: string;
}

const idDB = {
  TUTORIAL_CLEAR: 0,
  ONE_MISS: 1,
  ONE_BAD: 2,
  ONE_GOOD: 3,
  ONE_GREAT: 4,
  ALL_PERFECT: 5,
  FULL_COMBO: 6,
  ALL_ONE: 7,
  EZPZ: 8,
  MID_GAP: 9,
  ALL_HARD: 10,
  TOP_100: 11,
  TOP_50: 12,
  TOP_10: 13,
  TOP_1: 14,
};

export const RANK_ALIASES = [8, 9, 10, 11]; //8: TOP 100, 9: TOP 50, 10: TOP 10, 11: TOP 1

// TODO: EZPZ and MID_GAP achievements aren't implemented yet.
const achievedIndex = async (context: string, data?: Data) => {
  const index: Array<number> = [];
  switch (context) {
    case "TUTORIAL_CLEAR":
      index.push(idDB.TUTORIAL_CLEAR);
      break;
    case "JUDGE":
      if (!data) {
        signale.debug("Achievement context JUDGE needs data.");
        break;
      }
      data.medal = Number(data.medal);
      if (data.medal == 7) index.push(idDB.ALL_PERFECT);
      if (data.medal - 2 >= 0) {
        // FC
        index.push(idDB.FULL_COMBO);
        if (data.good == 1 && data.great == 0) index.push(idDB.ONE_GOOD);
        else if (data.good == 0 && data.great == 1) index.push(idDB.ONE_GREAT);
      }
      if (
        data.miss == 1 &&
        data.bad == 1 &&
        data.good == 1 &&
        data.great == 1 &&
        data.bullet == 1
      )
        index.push(idDB.ALL_ONE);
      if (data.good == 0 && data.great == 0) {
        if (
          ((data.miss == 1 && data.bullet == 0) ||
            (data.miss == 0 && data.bullet == 1)) &&
          data.bad == 0
        )
          index.push(idDB.ONE_MISS);
        else if (data.miss == 0 && data.bullet == 0 && data.bad == 1)
          index.push(idDB.ONE_BAD);
      }
      break;
    case "RANK":
      if (!data) {
        signale.debug("Achievement context RANK needs data.");
        break;
      }
      if (data.rank1) index.push(idDB.TOP_1);
      if (data.rank10) index.push(idDB.TOP_10);
      if (data.rank50) index.push(idDB.TOP_50);
      if (data.rank100) index.push(idDB.TOP_100);
      break;
    default:
      signale.debug(`Achievement context ${context} is not defined.`);
  }
  return index;
};

// TODO: Find more elegant way to get i18n-ed data
const loadAchievements = async (index: number[]) => {
  const loaded = new Map<number, Achievement>();
  for (const i of index) {
    const [achievement] = await getOrSet<Achievement[]>(
      "achievements",
      keys.achievement(i),
      () =>
        knex("achievements")
          .select("title_ko", "title_en", "detail_ko", "detail_en", "rewards")
          .where("index", i),
    );
    loaded.set(i, achievement);
  }
  return loaded;
};

/** Reads and writes the user under a row lock, and returns the newly unlocked achievements. */
const unlockAchievements = (
  userid: string,
  context: string,
  index: number[],
  loaded: Map<number, Achievement>,
) =>
  knex.transaction(async (trx) => {
    const [user] = await trx("users")
      .select("achievements", "ownedAlias", "banner", "alias")
      .where("userid", userid)
      .forUpdate();
    if (!user) {
      signale.debug(`Achievement observer got unknown userid ${userid}.`);
      return { unlocked: [], isUpdated: false };
    }
    const achievements = new Set(parseJson<number[]>(user.achievements) ?? []);
    const ownedAlias = new Set(parseJson<number[]>(user.ownedAlias) ?? []);
    const banner = new Set(parseJson<string[]>(user.banner) ?? []);
    const before = [achievements, ownedAlias, banner].map((set) =>
      JSON.stringify([...set]),
    );
    let selectedAlias = Number(user.alias);

    const unlocked = index.filter((i) => !achievements.has(i));
    for (const i of unlocked) achievements.add(i);

    // Reward
    if (context === "RANK") {
      for (const alias of RANK_ALIASES) ownedAlias.delete(alias);
      if (index.includes(idDB.TOP_1)) ownedAlias.add(11);
      else if (index.includes(idDB.TOP_10)) ownedAlias.add(10);
      else if (index.includes(idDB.TOP_50)) ownedAlias.add(9);
      else if (index.includes(idDB.TOP_100)) ownedAlias.add(8);
      if (
        RANK_ALIASES.includes(selectedAlias) &&
        !ownedAlias.has(selectedAlias)
      ) {
        // pop() returns undefined on an empty set, which knex would reject with
        // "Undefined binding" -- fall back to the default title (0).
        selectedAlias = Array.from(ownedAlias).pop() ?? 0;
      }
    }
    for (const i of unlocked) {
      const rewards = parseJson<[string, string | number][]>(
        loaded.get(i)?.rewards,
      );
      if (!Array.isArray(rewards)) continue;
      for (const reward of rewards) {
        if (reward[0] === "alias" && context !== "RANK") {
          const aliasId = Number(reward[1]);
          if (Number.isInteger(aliasId)) ownedAlias.add(aliasId);
        } else if (reward[0] === "reward") {
          // Not implemented yet.
        } else if (reward[0] === "banner") {
          if (typeof reward[1] === "string") banner.add(reward[1]);
        }
      }
    }

    const after = [achievements, ownedAlias, banner].map((set) =>
      JSON.stringify([...set]),
    );
    const isAliasChanged = selectedAlias !== Number(user.alias);
    const isUpdated =
      isAliasChanged || after.some((value, i) => value !== before[i]);
    if (isUpdated) {
      await trx("users")
        .update({
          achievements: after[0],
          ownedAlias: after[1],
          banner: after[2],
          ...(isAliasChanged && { alias: selectedAlias }),
        })
        .where("userid", userid);
    }
    return { unlocked, isUpdated };
  });

const runObserver = async (userid: string, context: string, data?: Data) => {
  const index = await achievedIndex(context, data);

  // RANK reclaims a title when a player drops out, so it runs even with an
  // empty list.
  if (context !== "RANK" && !index.length) return;

  const loaded = await loadAchievements(index);
  const { unlocked, isUpdated } = await unlockAchievements(
    userid,
    context,
    index,
    loaded,
  );
  if (isUpdated) await invalidate(keys.profile(userid), keys.user(userid));

  for (const i of unlocked) {
    knex("achievements")
      .where("index", i)
      .increment("count")
      .catch((err: Error) => signale.error(err));
  }

  const achievementsList = unlocked.flatMap((i) => loaded.get(i) ?? []);

  if (achievementsList.length > 0) {
    fetch(`${config.project.game}/emit/achievement`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userid: userid,
        secret: config.project.secretKey,
        achievement: achievementsList,
      }),
      // fetch has no default timeout: an unresponsive game server would
      // leave the promise open and the socket held.
      signal: AbortSignal.timeout(GAME_SERVER_TIMEOUT_MS),
    }).catch((err) => {
      signale.error(err);
    });
  }
};

// Never rejects, so callers can skip await/.catch. Runs outside the request
// flow, where a leaked exception would end the process via unhandledRejection.
export const observer = async (
  userid: string,
  context: string,
  data?: Data,
): Promise<void> => {
  try {
    await runObserver(userid, context, data);
  } catch (err) {
    signale.error(`Achievement observer failed for ${userid} (${context}).`);
    signale.error(err);
  }
};
