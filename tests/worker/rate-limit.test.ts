import { describe, expect, it } from "vitest";
import { checkAuthRateLimit, rateLimitHit } from "../../src/worker/rate-limit";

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
