import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTurnstile } from "../../src/worker/turnstile";

const SEND_PATH = "/api/auth/email-otp/send-verification-otp";

function sendRequest(token?: string) {
  return new Request(`https://x${SEND_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "X-Turnstile-Token": token } : {}),
    },
    body: JSON.stringify({ email: "victim@example.com", type: "sign-in" }),
  });
}

function siteverify(result: object, status = 200) {
  const fn = vi.fn(
    async () => new Response(JSON.stringify(result), { status }),
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

const env = { TURNSTILE_SECRET_KEY: "secret" } as any;

describe("checkTurnstile", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is off until the secret is set", async () => {
    expect(await checkTurnstile({} as any, sendRequest(), SEND_PATH)).toBe(
      null,
    );
  });

  it("ignores endpoints that do not send a code", async () => {
    const res = await checkTurnstile(
      env,
      sendRequest(),
      "/api/auth/sign-in/email-otp",
    );
    expect(res).toBe(null);
  });

  it("refuses a request without a token, without calling Cloudflare", async () => {
    const fn = siteverify({ success: true, action: "email-otp" });
    const res = await checkTurnstile(env, sendRequest(), SEND_PATH);
    expect(res?.status).toBe(403);
    expect(fn).not.toHaveBeenCalled();
  });

  it("lets a valid token through", async () => {
    const fn = siteverify({ success: true, action: "email-otp" });
    expect(await checkTurnstile(env, sendRequest("tok"), SEND_PATH)).toBe(null);
    expect(fn).toHaveBeenCalledOnce();
  });

  it("refuses a token Cloudflare rejects", async () => {
    siteverify({ success: false, "error-codes": ["invalid-input-response"] });
    const res = await checkTurnstile(env, sendRequest("tok"), SEND_PATH);
    expect(res?.status).toBe(403);
  });

  it("refuses a token issued for a different action", async () => {
    siteverify({ success: true, action: "something-else" });
    const res = await checkTurnstile(env, sendRequest("tok"), SEND_PATH);
    expect(res?.status).toBe(403);
  });

  it("returns 503 instead of sending codes when Cloudflare is unreachable", async () => {
    siteverify({}, 500);
    const res = await checkTurnstile(env, sendRequest("tok"), SEND_PATH);
    expect(res?.status).toBe(503);
  });
});
