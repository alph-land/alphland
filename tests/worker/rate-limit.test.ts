import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkAuthRateLimit,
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
