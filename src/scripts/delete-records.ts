/**
 * delete-records.ts: deletes every play record of one user and resets the
 * stats built from them, or puts them back from the backup it wrote.
 *
 *   node dist/scripts/delete-records.js <nickname> [--apply]
 *   node dist/scripts/delete-records.js --restore <backup.json> [--apply]
 */
import fs from "fs/promises";
import os from "os";
import path from "path";
import { createInterface } from "readline/promises";
import type { Knex } from "knex";
import signale from "signale";

import { clearCaches } from "../cache";
import { knex } from "../db";
import { setRating } from "../rating-index";
import { redisClient } from "../redis";
import { isValidNickname } from "../validate";

const BACKUP_VERSION = 1;
const INSERT_CHUNK_SIZE = 200;

/** Outside the app folder, which every deploy cleans with rsync --delete. */
const BACKUP_DIR = path.join(os.homedir(), "urlate-record-backups");

/** The same values a new account starts with. */
const EMPTY_STATS = {
  rating: 0,
  rankHistory: "[]",
  recentPlay: "[]",
  scoreSum: "0",
  accuracy: "0",
  playtime: 0,
  "1stNum": 0,
  ap: 0,
  fc: 0,
  clear: 0,
};

const STAT_COLUMNS = Object.keys(EMPTY_STATS) as (keyof typeof EMPTY_STATS)[];

type Stats = Record<keyof typeof EMPTY_STATS, string | number>;
type UserRow = Stats & { userid: string; nickname: string };
type RecordRow = Record<string, unknown> & { index: string; nickname: string };

interface Backup {
  version: number;
  createdAt: string;
  userid: string;
  nickname: string;
  stats: Stats;
  records: RecordRow[];
}

class Refused extends Error {}

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const restore = args.includes("--restore");
const [target, ...extra] = args.filter((arg) => !arg.startsWith("--"));
const unknownFlags = args.filter(
  (arg) => arg.startsWith("--") && arg !== "--apply" && arg !== "--restore",
);

const statsOf = (user: UserRow) =>
  Object.fromEntries(STAT_COLUMNS.map((key) => [key, user[key]])) as Stats;

const findUser = async (
  db: Knex,
  column: "nickname" | "userid",
  value: string,
  lock = false,
): Promise<UserRow> => {
  const query = db("users")
    .select("userid", "nickname", ...STAT_COLUMNS)
    .where(column, value);
  const users: UserRow[] = await (lock ? query.forUpdate() : query);
  if (!users.length) throw new Refused(`No user with ${column} "${value}".`);
  if (users.length > 1) {
    throw new Refused(`${users.length} users match ${column} "${value}".`);
  }
  if (String(users[0][column]) !== value) {
    throw new Refused(
      `No exact match for "${value}". Did you mean "${users[0][column]}"?`,
    );
  }
  return users[0];
};

const findRecords = async (db: Knex, nickname: string) => {
  const records: RecordRow[] = await db("trackRecords")
    .select("*")
    .where("nickname", nickname)
    .orderBy("date", "asc");
  const other = records.find((record) => record.nickname !== nickname);
  if (other) {
    throw new Refused(
      `"${nickname}" also matches records of "${other.nickname}".`,
    );
  }
  return records;
};

const printSummary = (user: UserRow, records: RecordRow[]) => {
  const dates = records.map(({ date }) => new Date(date as Date).getTime());
  signale.info({
    nickname: user.nickname,
    userid: user.userid,
    records: records.length,
    charts: new Set(records.map((r) => `${r.filename}/${r.difficulty}`)).size,
    first: dates.length ? new Date(Math.min(...dates)).toISOString() : null,
    last: dates.length ? new Date(Math.max(...dates)).toISOString() : null,
    stats: { ...statsOf(user), recentPlay: "(omitted)" },
  });
};

const confirmNickname = async (nickname: string) => {
  if (!process.stdin.isTTY) {
    throw new Refused("--apply needs a terminal to confirm in.");
  }
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await prompt.question(
      `Type the nickname "${nickname}" to continue: `,
    );
    if (answer.trim() !== nickname) {
      throw new Refused("The nickname does not match. Nothing was changed.");
    }
  } finally {
    prompt.close();
  }
};

const writeBackup = async (user: UserRow, records: RecordRow[]) => {
  const createdAt = new Date().toISOString();
  const backup: Backup = {
    version: BACKUP_VERSION,
    createdAt,
    userid: user.userid,
    nickname: user.nickname,
    stats: statsOf(user),
    records,
  };
  const serialized = JSON.stringify(backup, null, 2);
  const file = path.join(
    BACKUP_DIR,
    `${user.nickname}.${createdAt.replace(/[:.]/g, "-")}.json`,
  );
  await fs.mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
  await fs.writeFile(file, serialized, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  if ((await fs.readFile(file, "utf8")) !== serialized) {
    throw new Error(`The backup ${file} could not be read back.`);
  }
  return file;
};

const readBackup = async (file: string): Promise<Backup> => {
  const backup = JSON.parse(await fs.readFile(file, "utf8")) as Backup;
  if (
    backup?.version !== BACKUP_VERSION ||
    typeof backup.userid !== "string" ||
    typeof backup.nickname !== "string" ||
    !Array.isArray(backup.records) ||
    STAT_COLUMNS.some((key) => backup.stats?.[key] === undefined) ||
    backup.records.some((record) => record.nickname !== backup.nickname)
  ) {
    throw new Refused(`${file} is not a backup written by this script.`);
  }
  return backup;
};

const refreshRedis = async (userid: string, rating: number) => {
  await setRating(userid, rating);
  await clearCaches();
};

const deleteRecords = async (nickname: string) => {
  const user = await findUser(knex, "nickname", nickname);
  printSummary(user, await findRecords(knex, nickname));
  if (!apply) {
    signale.info("Dry run. Pass --apply to delete.");
    return;
  }
  await confirmNickname(nickname);
  await redisClient.connect();

  const { file, count } = await knex.transaction(async (trx) => {
    const locked = await findUser(trx, "nickname", nickname, true);
    const records = await findRecords(trx, nickname);
    const file = await writeBackup(locked, records);
    signale.info(`Backup: ${file}`);

    const count = await trx("trackRecords").where("nickname", nickname).del();
    if (count !== records.length) {
      throw new Error(
        `Deleted ${count} records but backed up ${records.length}.`,
      );
    }
    await trx("users").where("userid", locked.userid).update(EMPTY_STATS);
    return { file, count };
  });
  signale.success(`Deleted ${count} records of ${nickname}.`);
  signale.info(
    `To undo: node dist/scripts/delete-records.js --restore ${file} --apply`,
  );
  await refreshRedis(user.userid, EMPTY_STATS.rating);
};

const restoreRecords = async (file: string) => {
  const backup = await readBackup(file);
  const { userid, nickname, stats, records } = backup;

  const checkTarget = async (db: Knex, lock = false) => {
    const user = await findUser(db, "userid", userid, lock);
    if (user.nickname !== nickname) {
      throw new Refused(`The user is now called "${user.nickname}".`);
    }
    const current = await findRecords(db, nickname);
    if (current.length) {
      throw new Refused(
        `${nickname} has ${current.length} newer records. Delete them with this script first.`,
      );
    }
  };

  await checkTarget(knex);
  printSummary({ ...stats, userid, nickname }, records);
  if (!apply) {
    signale.info("Dry run. Pass --apply to restore.");
    return;
  }
  await confirmNickname(nickname);
  await redisClient.connect();

  await knex.transaction(async (trx) => {
    await checkTarget(trx, true);
    await trx.batchInsert(
      "trackRecords",
      records.map((record) => ({
        ...record,
        date: record.date ? new Date(record.date as string) : null,
      })),
      INSERT_CHUNK_SIZE,
    );
    await trx("users").where("userid", userid).update(stats);
  });
  signale.success(`Restored ${records.length} records of ${nickname}.`);
  await refreshRedis(userid, Number(stats.rating));
};

const main = async () => {
  if (!target || extra.length || unknownFlags.length) {
    throw new Refused(
      "Usage: delete-records.js <nickname> [--apply] | --restore <backup.json> [--apply]",
    );
  }
  if (restore) {
    await restoreRecords(target);
    return;
  }
  if (!isValidNickname(target)) throw new Refused("Invalid nickname.");
  await deleteRecords(target);
};

main()
  .catch((err) => {
    signale.error(err instanceof Refused ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (redisClient.isOpen) redisClient.destroy();
    await knex.destroy();
  });
