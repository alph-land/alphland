/**
 * Cloudflare Turnstile check for the endpoints that send a login code.
 *
 * The browser solves the widget and sends the token in the
 * `X-Turnstile-Token` header; the Worker verifies it with Cloudflare before
 * better-auth sends any email. Verifying here (not in the browser) matters:
 * the December attacker called workers.dev directly.
 *
 * Enforcement switches on when the `TURNSTILE_SECRET_KEY` secret is set, so
 * the frontend can ship first and the Worker can start requiring tokens
 * afterwards without breaking sign-in.
 */
import type { Env } from "./index";

const SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const TURNSTILE_HEADER = "X-Turnstile-Token";
export const TURNSTILE_ACTION = "email-otp";

// The only paths that cost an email; kept in step with OTP_SEND_PATHS.
const GUARDED_PATHS = new Set([
  "/api/auth/email-otp/send-verification-otp",
  "/api/auth/forget-password/email-otp",
]);

type SiteverifyResult = {
  success?: boolean;
  action?: string;
  "error-codes"?: string[];
};

/**
 * Returns the error response to send, or null to let the request through.
 * 403 for a missing or rejected token, 503 when Cloudflare cannot be reached
 * (refusing is safer than sending codes unchecked).
 */
export async function checkTurnstile(
  env: Env,
  request: Request,
  pathname: string,
): Promise<{ status: number; error: string } | null> {
  if (request.method !== "POST" || !GUARDED_PATHS.has(pathname)) return null;
  if (!env.TURNSTILE_SECRET_KEY) return null;

  const token = request.headers.get(TURNSTILE_HEADER)?.trim();
  if (!token || token.length > 2048) {
    return { status: 403, error: "Please complete the verification check." };
  }

  let result: SiteverifyResult;
  try {
    const body = new FormData();
    body.append("secret", env.TURNSTILE_SECRET_KEY);
    body.append("response", token);
    const res = await fetch(SITEVERIFY_URL, { method: "POST", body });
    if (!res.ok) throw new Error(`siteverify HTTP ${res.status}`);
    result = (await res.json()) as SiteverifyResult;
  } catch (err) {
    console.error("[turnstile] siteverify unavailable:", err);
    return {
      status: 503,
      error: "The service is busy right now. Please try again in a moment.",
    };
  }

  if (result.success !== true || result.action !== TURNSTILE_ACTION) {
    console.log(
      `[turnstile] rejected: ${(result["error-codes"] ?? []).join(",") || "action mismatch"}`,
    );
    return {
      status: 403,
      error: "Verification failed. Please try again.",
    };
  }
  return null;
}
