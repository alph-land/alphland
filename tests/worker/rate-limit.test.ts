import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkAuthRateLimit,
  checkGlobalSignupLimit,
  GLOBAL_SEND_LIMIT_DAY,
  GLOBAL_SEND_LIMIT_HOUR,
  GLOBAL_SIGNUP_LIMIT_DAY,
  GLOBAL_SIGNUP_LIMIT_HOUR,
  normalizeEmailKey,
  rateLimitHit,
} from "../../src/worker/rate-limit";
import { handleSubmitDappAPI } from "../../src/worker/handlers";

// Minimal D1 stand-in: `count` is what the upsert's RETURNING yields, or an
// Error to make every statement fail.
function fakeEnv(count: number | Error) {
  const fail = async () => {
    throw count;
  };
  return {
    DB: {
      prepare: () => ({
        bind: () => ({
          first: count instanceof Error ? fail : async () => ({ count }),
        }),
        run: count instanceof Error ? fail : async () => ({}),
      }),
    },
  } as any;
}

function otpCheck(email = "victim@example.com") {
  return new Request("https://x/api/auth/email-otp/check-verification-otp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, otp: "000000", type: "sign-in" }),
  });
}
const CHECK_PATH = "/api/auth/email-otp/check-verification-otp";

describe("rateLimitHit", () => {
  it("allows hits up to the limit and limits beyond it", async () => {
    expect(await rateLimitHit(fakeEnv(8), "k", 8, 60)).toBe("ok");
    expect(await rateLimitHit(fakeEnv(9), "k", 8, 60)).toBe("limited");
  });

  it("reports unavailable instead of allowing when D1 fails", async () => {
    expect(await rateLimitHit(fakeEnv(new Error("D1 down")), "k", 8, 60)).toBe(
      "unavailable",
    );
  });
});

describe("checkAuthRateLimit", () => {
  it("lets requests within the limit through", async () => {
    expect(await checkAuthRateLimit(fakeEnv(1), otpCheck(), CHECK_PATH)).toBe(
      null,
    );
  });

  it("returns 429 over the limit", async () => {
    const res = await checkAuthRateLimit(fakeEnv(9), otpCheck(), CHECK_PATH);
    expect(res?.status).toBe(429);
  });

  it("returns 503 busy when the limiter cannot reach D1", async () => {
    const res = await checkAuthRateLimit(
      fakeEnv(new Error("D1 down")),
      otpCheck(),
      CHECK_PATH,
    );
    expect(res?.status).toBe(503);
    expect(res?.error).toMatch(/busy/i);
  });

  it("ignores routes it does not guard", async () => {
    const res = await checkAuthRateLimit(
      fakeEnv(new Error("D1 down")),
      otpCheck(),
      "/api/auth/get-session",
    );
    expect(res).toBe(null);
  });
});

describe("normalizeEmailKey", () => {
  it("maps spellings of one mailbox to one key", () => {
    for (const v of [
      "carla.masini@alephium.org",
      " Carla.Masini@Alephium.org ",
      "carla.masini+probe@alephium.org",
      "\uff43arla.masini@alephium.org", // fullwidth "c"
    ]) {
      expect(normalizeEmailKey(v)).toBe("carla.masini@alephium.org");
    }
  });

  it("rejects the variants the attacker tried and other non-addresses", () => {
    for (const v of [
      "carla.masini@alephium.org.",
      "baby@alephium.org\u0000",
      "baby@alephium.org\u200b",
      "ba by@alephium.org",
      "a@b@alephium.org",
      "@alephium.org",
      "+x@alephium.org",
      "baby@localhost",
    ]) {
      expect(normalizeEmailKey(v)).toBe(null);
    }
  });
});

function keyedEnv(counts: Record<string, number>) {
  const keys: string[] = [];
  return {
    keys,
    env: {
      DB: {
        prepare: () => ({
          bind: (key: string) => {
            keys.push(key);
            return { first: async () => ({ count: counts[key] ?? 1 }) };
          },
          run: async () => ({}),
        }),
      },
    } as any,
  };
}

describe("checkAuthRateLimit email handling", () => {
  it("counts a +tag variant against the plain address", async () => {
    const { env, keys } = keyedEnv({});
    await checkAuthRateLimit(env, otpCheck("Victim+x@Example.com"), CHECK_PATH);
    expect(keys).toEqual([
      "otp-send:victim@example.com",
      "auth-check-day:victim@example.com",
      "auth-check:victim@example.com",
    ]);
  });

  it("returns 400 for a disguised address without counting it", async () => {
    const { env, keys } = keyedEnv({});
    const res = await checkAuthRateLimit(
      env,
      otpCheck("victim@example.com."),
      CHECK_PATH,
    );
    expect(res?.status).toBe(400);
    expect(keys).toEqual([]);
  });

  it("enforces the daily cap even inside the 15-minute limit", async () => {
    const { env } = keyedEnv({ "auth-check-day:victim@example.com": 31 });
    const res = await checkAuthRateLimit(env, otpCheck(), CHECK_PATH);
    expect(res?.status).toBe(429);
    expect(res?.error).toMatch(/tomorrow/);
  });

  it("caps code emails at 20 a day", async () => {
    const send = (email: string) =>
      new Request("https://x/api/auth/email-otp/send-verification-otp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, type: "sign-in" }),
      });
    const path = "/api/auth/email-otp/send-verification-otp";
    const ok = keyedEnv({ "otp-send-day:victim@example.com": 20 });
    expect(
      await checkAuthRateLimit(ok.env, send("victim@example.com"), path),
    ).toBe(null);
    const over = keyedEnv({ "otp-send-day:victim@example.com": 21 });
    const res = await checkAuthRateLimit(
      over.env,
      send("victim@example.com"),
      path,
    );
    expect(res?.status).toBe(429);
  });
});

/**
 * D1 stand-in that tells reads from counter writes. `sent` lists the
 * addresses that were sent a code; `counts` is what each counter returns.
 */
function d1(opts: {
  sent?: string[];
  counts?: Record<string, number>;
  lookupError?: Error;
}) {
  const reads: string[] = [];
  const writes: string[] = [];
  return {
    reads,
    writes,
    env: {
      DB: {
        prepare: (sql: string) => ({
          bind: (key: string) => {
            const isRead = sql.trimStart().startsWith("SELECT");
            (isRead ? reads : writes).push(key);
            return {
              first: async () => {
                if (isRead) {
                  if (opts.lookupError) throw opts.lookupError;
                  return opts.sent?.some((e) => key === `otp-send:${e}`)
                    ? { window_start: 1 }
                    : null;
                }
                return { count: opts.counts?.[key] ?? 1 };
              },
            };
          },
          run: async () => ({}),
        }),
      },
    } as any,
  };
}

function otpSend(email = "victim@example.com") {
  return new Request("https://x/api/auth/email-otp/send-verification-otp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, type: "sign-in" }),
  });
}
const SEND_PATH = "/api/auth/email-otp/send-verification-otp";

describe("code checks for addresses that were not sent a code", () => {
  it("refuses with better-auth's wrong-code error and writes nothing", async () => {
    const db = d1({ sent: [] });
    const res = await checkAuthRateLimit(db.env, otpCheck(), CHECK_PATH);
    expect(res).toEqual({
      status: 400,
      error: "Invalid OTP",
      code: "INVALID_OTP",
    });
    expect(db.reads).toEqual(["otp-send:victim@example.com"]);
    expect(db.writes).toEqual([]);
  });

  it("guards every code and password endpoint the same way", async () => {
    for (const path of [
      "/api/auth/sign-in/email-otp",
      "/api/auth/email-otp/verify-email",
      "/api/auth/email-otp/reset-password",
      "/api/auth/sign-in/email",
    ]) {
      const db = d1({ sent: [] });
      const res = await checkAuthRateLimit(db.env, otpCheck(), path);
      expect(res?.code).toBe("INVALID_OTP");
      expect(db.writes).toEqual([]);
    }
  });

  it("counts the guess as usual once a code was sent, +tag included", async () => {
    const db = d1({ sent: ["victim@example.com"] });
    const res = await checkAuthRateLimit(
      db.env,
      otpCheck("victim+x@example.com"),
      CHECK_PATH,
    );
    expect(res).toBe(null);
    expect(db.writes).toEqual([
      "auth-check-day:victim@example.com",
      "auth-check:victim@example.com",
    ]);
  });

  it("treats a missing rate_limits table as no code sent", async () => {
    const db = d1({
      lookupError: new Error("D1_ERROR: no such table: rate_limits"),
    });
    const res = await checkAuthRateLimit(db.env, otpCheck(), CHECK_PATH);
    expect(res?.code).toBe("INVALID_OTP");
  });

  it("returns 503 when the lookup fails for another reason", async () => {
    const db = d1({ lookupError: new Error("D1 down") });
    const res = await checkAuthRateLimit(db.env, otpCheck(), CHECK_PATH);
    expect(res?.status).toBe(503);
    expect(db.writes).toEqual([]);
  });
});

describe("site-wide cap on code emails", () => {
  it("lets a send through within both caps", async () => {
    const db = d1({});
    expect(await checkAuthRateLimit(db.env, otpSend(), SEND_PATH)).toBe(null);
    expect(db.writes).toEqual([
      "otp-send-day:victim@example.com",
      "otp-send:victim@example.com",
      "global-otp-send-day",
      "global-otp-send-hour",
    ]);
  });

  it("refuses over the hourly cap", async () => {
    const db = d1({
      counts: { "global-otp-send-hour": GLOBAL_SEND_LIMIT_HOUR + 1 },
    });
    const res = await checkAuthRateLimit(db.env, otpSend(), SEND_PATH);
    expect(res?.status).toBe(429);
    expect(res?.error).toMatch(/Google/);
  });

  it("refuses over the daily cap", async () => {
    const db = d1({
      counts: { "global-otp-send-day": GLOBAL_SEND_LIMIT_DAY + 1 },
    });
    const res = await checkAuthRateLimit(db.env, otpSend(), SEND_PATH);
    expect(res?.status).toBe(429);
  });

  it("does not count sends the per-email limit already refused", async () => {
    const db = d1({ counts: { "otp-send:victim@example.com": 6 } });
    const res = await checkAuthRateLimit(db.env, otpSend(), SEND_PATH);
    expect(res?.status).toBe(429);
    expect(db.writes.some((k) => k.startsWith("global-"))).toBe(false);
  });

  it("does not apply to code checks", async () => {
    const db = d1({ sent: ["victim@example.com"] });
    await checkAuthRateLimit(db.env, otpCheck(), CHECK_PATH);
    expect(db.writes.some((k) => k.startsWith("global-"))).toBe(false);
  });
});

describe("checkGlobalSignupLimit", () => {
  it("allows sign-ups within both caps", async () => {
    expect(await checkGlobalSignupLimit(d1({}).env)).toBe(null);
  });

  it("refuses over the hourly cap", async () => {
    const db = d1({
      counts: { "global-signup-hour": GLOBAL_SIGNUP_LIMIT_HOUR + 1 },
    });
    const res = await checkGlobalSignupLimit(db.env);
    expect(res?.status).toBe(429);
    expect(res?.error).toMatch(/paused/);
  });

  it("refuses over the daily cap", async () => {
    const db = d1({
      counts: { "global-signup-day": GLOBAL_SIGNUP_LIMIT_DAY + 1 },
    });
    expect((await checkGlobalSignupLimit(db.env))?.status).toBe(429);
  });

  it("refuses with 503 when the counter is unavailable", async () => {
    const res = await checkGlobalSignupLimit(fakeEnv(new Error("D1 down")));
    expect(res?.status).toBe(503);
  });
});

describe("submit-dapp when the counter is unavailable", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lets the submission through instead of returning 503", async () => {
    // Stop at the first GitHub call: reaching it proves the limiter let the
    // request through.
    const github = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", github);

    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const env = { ...fakeEnv(new Error("D1 down")), GITHUB_ISSUES_TOKEN: "t" };
    const res = await handleSubmitDappAPI(
      new Request("https://x/api/submit-dapp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "t",
          description: "t",
          short_description: "t",
          tags: ["x"],
          links: { website: "https://x" },
          logoImage: png,
          bannerImage: png,
          previewImage: png,
        }),
      }),
      env,
      new URL("https://x/api/submit-dapp"),
    );

    expect(res.status).not.toBe(503);
    expect(github).toHaveBeenCalled();
  });
});
