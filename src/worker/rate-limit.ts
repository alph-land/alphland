/**
 * Fixed-window rate limiting backed by D1.
 *
 * Each hit is a single INSERT ... ON CONFLICT ... RETURNING statement, so the
 * increment and the read happen atomically: a burst of parallel requests gets
 * counts 1, 2, 3, ... instead of all reading the same value (which is how the
 * email-OTP attempt counter was bypassed).
 */
import type { Env } from "./index";

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
)`;

async function incrementWindow(
  env: Env,
  key: string,
  windowSec: number,
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  const row = (await env.DB.prepare(
    `INSERT INTO rate_limits (key, count, window_start) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
       window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END
     RETURNING count`,
  )
    .bind(key, now, now - windowSec)
    .first()) as { count: number } | null;
  return row?.count ?? 0;
}

/**
 * Records one hit against `key` and returns true while the caller is still
 * within `limit` hits per `windowSec`. Creates the table on first use. If D1
 * itself is failing the request is allowed through (logged), since the
 * protected endpoints cannot work without D1 anyway.
 */
export async function rateLimitHit(
  env: Env,
  key: string,
  limit: number,
  windowSec: number,
): Promise<boolean> {
  try {
    let count: number;
    try {
      count = await incrementWindow(env, key, windowSec);
    } catch {
      await env.DB.prepare(CREATE_TABLE_SQL).run();
      count = await incrementWindow(env, key, windowSec);
    }
    return count <= limit;
  } catch (err) {
    console.error("[rate-limit] D1 error, allowing request:", err);
    return true;
  }
}

/** Drops windows older than a day. Called from the hourly cron. */
export async function pruneRateLimits(env: Env): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?")
      .bind(Math.floor(Date.now() / 1000) - 86400)
      .run();
  } catch (err) {
    console.error("[rate-limit] prune failed:", err);
  }
}

const FIFTEEN_MIN = 15 * 60;

// Endpoints that send a code by email: cap per address to stop mail flooding.
const OTP_SEND_PATHS = new Set([
  "/api/auth/email-otp/send-verification-otp",
  "/api/auth/forget-password/email-otp",
]);

// Endpoints that accept a code or password: cap guesses per address. All of
// them share one counter, so an attacker cannot spread guesses across them.
const CREDENTIAL_CHECK_PATHS = new Set([
  "/api/auth/email-otp/check-verification-otp",
  "/api/auth/email-otp/verify-email",
  "/api/auth/email-otp/reset-password",
  "/api/auth/sign-in/email-otp",
  "/api/auth/sign-in/email",
]);

/**
 * Per-email limits on better-auth's email-OTP and password endpoints.
 * Returns an error message when the request must be rejected, else null.
 */
export async function checkAuthRateLimit(
  env: Env,
  request: Request,
  pathname: string,
): Promise<string | null> {
  if (request.method !== "POST") return null;
  const isSend = OTP_SEND_PATHS.has(pathname);
  const isCheck = CREDENTIAL_CHECK_PATHS.has(pathname);
  if (!isSend && !isCheck) return null;

  let email = "";
  try {
    const body = (await request.clone().json()) as { email?: unknown };
    if (typeof body?.email === "string") {
      email = body.email.trim().toLowerCase();
    }
  } catch {
    // Not JSON: better-auth will reject it itself.
  }
  if (!email) return null;

  if (isSend) {
    const ok = await rateLimitHit(env, `otp-send:${email}`, 5, FIFTEEN_MIN);
    return ok ? null : "Too many codes requested. Try again in 15 minutes.";
  }
  const ok = await rateLimitHit(env, `auth-check:${email}`, 8, FIFTEEN_MIN);
  return ok ? null : "Too many attempts. Try again in 15 minutes.";
}
