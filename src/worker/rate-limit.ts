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

// Only the D1 binding is needed, so auth.ts can pass its own database.
type DbEnv = Pick<Env, "DB">;

async function incrementWindow(
  env: DbEnv,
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

export type RateLimitResult = "ok" | "limited" | "unavailable";

/**
 * Records one hit against `key`: "ok" while the caller is within `limit` hits
 * per `windowSec`, "limited" beyond that. Creates the table on first use.
 * Returns "unavailable" when D1 fails; each caller decides what that means.
 * The login and code endpoints refuse (failing open would switch off the
 * guess limit exactly when the counter cannot be trusted); the dApp form
 * lets the request through, since it only caps volume.
 */
export async function rateLimitHit(
  env: DbEnv,
  key: string,
  limit: number,
  windowSec: number,
): Promise<RateLimitResult> {
  try {
    let count: number;
    try {
      count = await incrementWindow(env, key, windowSec);
    } catch {
      await env.DB.prepare(CREATE_TABLE_SQL).run();
      count = await incrementWindow(env, key, windowSec);
    }
    return count <= limit ? "ok" : "limited";
  } catch (err) {
    console.error("[rate-limit] D1 error, counter unavailable:", err);
    return "unavailable";
  }
}

export const BUSY_MESSAGE =
  "The service is busy right now. Please try again in a moment.";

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
const ONE_HOUR = 60 * 60;
const ONE_DAY = 24 * 60 * 60;

// Site-wide ceilings. Before December 2026 the busiest day had 3 code emails
// and 9 new accounts, so these leave ample room for real users while keeping
// a flood from using up the Resend quota or filling the user table. Raise
// them ahead of an event expected to bring many new users at once.
export const GLOBAL_SEND_LIMIT_HOUR = 30;
export const GLOBAL_SEND_LIMIT_DAY = 150;
export const GLOBAL_SIGNUP_LIMIT_HOUR = 20;
export const GLOBAL_SIGNUP_LIMIT_DAY = 60;

// A code lives 5 minutes and the send counter's window is 15, so a window
// that started within the last 20 minutes covers every code still valid.
const CODE_SENT_LOOKBACK = 20 * 60;

// Per address: 15-minute burst limits plus a daily ceiling, so a steady
// attacker gets 30 guesses a day instead of 768.
const SEND_LIMIT_15MIN = 5;
const SEND_LIMIT_DAY = 20;
const CHECK_LIMIT_15MIN = 8;
const CHECK_LIMIT_DAY = 30;

// Control characters, whitespace, zero-width and bidi marks. None belong in
// an email address; the attacker used "\0" to get a fresh counter.
// eslint-disable-next-line no-control-regex
const INVISIBLE_OR_SPACE =
  /[\u0000-\u0020\u007f-\u00a0\u00ad\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/;

/**
 * Canonical form of an email for counting, or null when it is not a plain
 * address. Different spellings of one mailbox ("A@x.org", "a+probe@x.org",
 * fullwidth letters) share one counter; anything with invisible characters
 * or a trailing dot is rejected outright.
 */
export function normalizeEmailKey(raw: string): string | null {
  const email = raw.trim().normalize("NFKC").toLowerCase();
  if (INVISIBLE_OR_SPACE.test(email)) return null;
  const at = email.lastIndexOf("@");
  if (at <= 0 || at !== email.indexOf("@")) return null;
  const local = email.slice(0, at).split("+")[0];
  const domain = email.slice(at + 1);
  if (!local || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) return null;
  return `${local}@${domain}`;
}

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
 * Whether a code was sent to `email` recently enough to still be valid.
 * A single read: a guess for an address nobody asked a code for is refused
 * without writing anything, so random-email floods cannot use up D1 writes.
 * Throws when D1 fails; the caller answers 503.
 */
async function codeSentRecently(env: DbEnv, email: string): Promise<boolean> {
  const cutoff = Math.floor(Date.now() / 1000) - CODE_SENT_LOOKBACK;
  try {
    const row = await env.DB.prepare(
      "SELECT window_start FROM rate_limits WHERE key = ?1 AND window_start > ?2",
    )
      .bind(`otp-send:${email}`, cutoff)
      .first();
    return row != null;
  } catch (err) {
    // Missing table: nothing was ever sent.
    if (String(err).includes("no such table")) return false;
    throw err;
  }
}

/** Same body better-auth sends for a wrong code, so callers learn nothing. */
const INVALID_OTP = { status: 400, error: "Invalid OTP", code: "INVALID_OTP" };

/**
 * Site-wide caps, checked hourly and daily. Returns the error to send, or
 * null when within both.
 */
async function globalLimit(
  env: DbEnv,
  prefix: string,
  hourLimit: number,
  dayLimit: number,
  message: string,
): Promise<{ status: number; error: string } | null> {
  for (const [key, limit, windowSec] of [
    [`${prefix}-day`, dayLimit, ONE_DAY],
    [`${prefix}-hour`, hourLimit, ONE_HOUR],
  ] as const) {
    const result = await rateLimitHit(env, key, limit, windowSec);
    if (result === "unavailable") return { status: 503, error: BUSY_MESSAGE };
    if (result === "limited") {
      console.error(`[rate-limit] site-wide limit reached: ${key}`);
      return { status: 429, error: message };
    }
  }
  return null;
}

/**
 * Site-wide cap on new accounts (code and Google sign-up alike). Called from
 * better-auth's user.create.before hook. Returns the error, or null.
 */
export function checkGlobalSignupLimit(
  env: DbEnv,
): Promise<{ status: number; error: string } | null> {
  return globalLimit(
    env,
    "global-signup",
    GLOBAL_SIGNUP_LIMIT_HOUR,
    GLOBAL_SIGNUP_LIMIT_DAY,
    "Sign-ups are temporarily paused. Please try again later.",
  );
}

/**
 * Per-email limits on better-auth's email-OTP and password endpoints.
 * Returns the error response to send (429 over the limit, 503 when the
 * limiter is unavailable), or null to let the request through.
 */
export async function checkAuthRateLimit(
  env: Env,
  request: Request,
  pathname: string,
): Promise<{ status: number; error: string; code?: string } | null> {
  if (request.method !== "POST") return null;
  const isSend = OTP_SEND_PATHS.has(pathname);
  const isCheck = CREDENTIAL_CHECK_PATHS.has(pathname);
  if (!isSend && !isCheck) return null;

  let raw = "";
  try {
    const body = (await request.clone().json()) as { email?: unknown };
    if (typeof body?.email === "string") raw = body.email;
  } catch {
    // Not JSON: better-auth will reject it itself.
  }
  if (!raw) return null;
  const email = normalizeEmailKey(raw);
  if (!email) return { status: 400, error: "Invalid email address." };

  // No code was sent to this address: the guess cannot be right, so refuse
  // it before any counter is written.
  if (isCheck) {
    let sent: boolean;
    try {
      sent = await codeSentRecently(env, email);
    } catch (err) {
      console.error("[rate-limit] D1 error, code lookup unavailable:", err);
      return { status: 503, error: BUSY_MESSAGE };
    }
    if (!sent) return INVALID_OTP;
  }

  const prefix = isSend ? "otp-send" : "auth-check";
  const [burst, day] = isSend
    ? [SEND_LIMIT_15MIN, SEND_LIMIT_DAY]
    : [CHECK_LIMIT_15MIN, CHECK_LIMIT_DAY];
  const what = isSend ? "Too many codes requested." : "Too many attempts.";

  // Daily first: a request refused by the burst limit still counts toward
  // the day, so hammering does not buy extra attempts.
  const daily = await rateLimitHit(env, `${prefix}-day:${email}`, day, ONE_DAY);
  if (daily === "unavailable") return { status: 503, error: BUSY_MESSAGE };
  if (daily === "limited") {
    return { status: 429, error: `${what} Try again tomorrow.` };
  }
  const result = await rateLimitHit(
    env,
    `${prefix}:${email}`,
    burst,
    FIFTEEN_MIN,
  );
  if (result === "unavailable") return { status: 503, error: BUSY_MESSAGE };
  if (result === "limited") {
    return { status: 429, error: `${what} Try again in 15 minutes.` };
  }

  // Only sends that would really go out count toward the site-wide cap.
  if (isSend) {
    return globalLimit(
      env,
      "global-otp-send",
      GLOBAL_SEND_LIMIT_HOUR,
      GLOBAL_SEND_LIMIT_DAY,
      "Too many login requests right now. Please try again later or sign in with Google.",
    );
  }
  return null;
}
