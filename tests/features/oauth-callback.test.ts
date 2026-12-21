import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import handler from "@/pages/api/callback";

const TOKEN = "gho_secret";

/** Calls the callback route and returns the inline script it renders. */
async function renderScript(): Promise<string> {
  let html = "";
  const res: any = {
    status: () => res,
    json: () => res,
    setHeader: () => res,
    send: (body: string) => {
      html = body;
      return res;
    },
  };
  await handler(
    { query: { code: "c" }, headers: { host: "alph.land" } } as any,
    res,
  );
  return html.match(/<script>([\s\S]*?)<\/script>/)![1];
}

/**
 * Runs the script in a fake popup whose opener is `openerOrigin`, then has
 * the opener reply from `replyOrigin`. Returns every message actually
 * delivered to the opener (postMessage drops a mismatched targetOrigin).
 */
async function runPopup(openerOrigin: string, replyOrigin: string) {
  const delivered: string[] = [];
  const opener = {
    postMessage(msg: string, target: string) {
      if (target === "*" || target === openerOrigin) delivered.push(msg);
    },
  };
  let listener: ((e: any) => void) | undefined;
  const window = {
    location: { origin: "https://alph.land" },
    opener,
    addEventListener: (_: string, fn: any) => (listener = fn),
    removeEventListener: () => {},
  };
  new Function("window", await renderScript())(window);
  listener?.({
    origin: replyOrigin,
    source: opener,
    data: "authorizing:github",
  });
  return delivered;
}

beforeEach(() => {
  process.env.OAUTH_CLIENT_ID_PROD = "id";
  process.env.OAUTH_CLIENT_SECRET_PROD = "secret";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ json: async () => ({ access_token: TOKEN }) })),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("GET /api/callback", () => {
  it("hands the token to the CMS on the same origin", async () => {
    const delivered = await runPopup("https://alph.land", "https://alph.land");
    expect(delivered.some((m) => m.includes(TOKEN))).toBe(true);
  });

  it("never hands the token to a foreign opener", async () => {
    const delivered = await runPopup(
      "https://evil.example",
      "https://evil.example",
    );
    expect(delivered).toEqual([]);
  });
});
