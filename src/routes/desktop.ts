import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import express from "express";
import signale from "signale";

import { createErrorResponse, createSuccessResponse } from "../api-response";
import { knex } from "../db";
import { rateLimit } from "../middleware/rate-limit";
import { requireLogin } from "../middleware/require-login";
import { isRedisReady, redisClient } from "../redis";
import { parseJson } from "../validate";

export const router = express.Router();

/* ---- Login of the Windows game ------------------------------------------- */

interface Grant {
  challenge: string;
  userid: string;
  email?: string;
  picture?: string;
}

const CODE_KEY = (code: string) => `desktop:${code}`;
const CODE_TTL_SEC = 60;

// base64url of 32 bytes
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const isToken = (value: unknown): value is string =>
  typeof value === "string" && TOKEN.test(value);

const matchesChallenge = (challenge: string, verifier: string) => {
  const expected = Buffer.from(challenge);
  const actual = Buffer.from(
    createHash("sha256").update(verifier).digest("base64url"),
  );
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

const unavailable = (res: express.Response) => {
  res
    .status(503)
    .json(
      createErrorResponse(
        "failed",
        "Unavailable",
        "Login is not available right now. Please try again later.",
      ),
    );
};

const wrongRequest = (res: express.Response, description: string) => {
  res
    .status(400)
    .json(createErrorResponse("failed", "Wrong Request", description));
};

router.post(
  "/auth/desktop/grant",
  rateLimit({ windowSec: 300, max: 20, prefix: "desktop-grant" }),
  requireLogin,
  async (req, res) => {
    const { challenge } = req.body;
    if (!isToken(challenge)) {
      wrongRequest(res, "Missing challenge.");
      return;
    }
    const userid = String(req.session.userid);
    const registered = await knex("users")
      .select("userid")
      .where("userid", userid)
      .first();
    if (!registered) {
      wrongRequest(res, "You need to register first.");
      return;
    }
    if (!isRedisReady()) {
      unavailable(res);
      return;
    }

    const code = randomBytes(32).toString("base64url");
    const grant: Grant = {
      challenge,
      userid,
      email: req.session.email,
      picture: req.session.picture,
    };
    await redisClient.set(CODE_KEY(code), JSON.stringify(grant), {
      expiration: { type: "EX", value: CODE_TTL_SEC },
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ ...createSuccessResponse("success"), code });
  },
);

router.post(
  "/auth/desktop/token",
  rateLimit({ windowSec: 300, max: 20, prefix: "desktop-token" }),
  async (req, res) => {
    const { code, verifier } = req.body;
    if (!isToken(code) || !isToken(verifier)) {
      wrongRequest(res, "Missing code or verifier.");
      return;
    }
    if (!isRedisReady()) {
      unavailable(res);
      return;
    }
    const grant = parseJson<Grant>(await redisClient.getDel(CODE_KEY(code)));
    if (!grant || !matchesChallenge(grant.challenge, verifier)) {
      wrongRequest(res, "The code is not valid.");
      return;
    }

    const fail = (err: unknown) => {
      signale.error(err);
      res
        .status(500)
        .json(
          createErrorResponse(
            "failed",
            "Session error",
            "Failed to establish session.",
          ),
        );
    };
    req.session.regenerate((regenErr) => {
      if (regenErr) {
        fail(regenErr);
        return;
      }
      req.session.userid = grant.userid;
      req.session.email = grant.email;
      req.session.picture = grant.picture;
      req.session.save((saveErr) => {
        if (saveErr) {
          fail(saveErr);
          return;
        }
        signale.debug(`User logined on desktop : ${grant.userid}`);
        res.status(200).json(createSuccessResponse("success"));
      });
    });
  },
);
