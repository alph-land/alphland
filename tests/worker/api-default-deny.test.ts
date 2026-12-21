import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker, { type Env } from "@/worker/index";
import { isPublicApiRoute, PUBLIC_API_ROUTES } from "@/worker/api-access";

/**
 * Pulls every route matcher out of the worker sources, so a route added
 * later is covered without anyone remembering to list it here.
 */
const SOURCES = ["src/worker/index.ts", "src/worker/handlers.ts"];
const ALL_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

function samplePaths(kind: string, value: string): string[] {
  if (kind === "===") return [value];
  if (kind === "startsWith")
    return [value.endsWith("/") ? `${value}x1` : value];
  // Regex literal: strip anchors/escapes, fill params, expand one alternation
  let src = value.replace(/^\^/, "").replace(/\$$/, "").replace(/\\\//g, "/");
  src = src.replace(/\[\^\/\]\+/g, "id_123");
  const alt = src.match(/\(([^()]+)\)/);
  if (alt) return alt[1].split("|").map((a) => src.replace(alt[0], a));
  return [src];
}

function extractRoutes(): { method: string; path: string; where: string }[] {
  const out: { method: string; path: string; where: string }[] = [];
  const matcher =
    /pathname(?:\s*===\s*"(\/api\/[^"]*)"|\.startsWith\("(\/api\/[^"]*)"\)|\.match\(\/(\^\\\/api[^\s]*?)\/\))/;
  for (const file of SOURCES) {
    const lines = readFileSync(join(process.cwd(), file), "utf8").split("\n");
    lines.forEach((line, i) => {
      const m = line.match(matcher);
      if (!m) return;
      const [kind, value] = m[1]
        ? ["===", m[1]]
        : m[2]
          ? ["startsWith", m[2]]
          : ["regex", m[3]];
      const ctx = lines.slice(Math.max(0, i - 3), i + 3).join(" ");
      const methods = (ctx.match(/method === "[A-Z]+"/g) ?? []).map((x) =>
        x.slice('method === "'.length, -1),
      );
      for (const path of samplePaths(kind, value)) {
        for (const method of methods.length ? methods : ALL_METHODS) {
          out.push({ method, path, where: `${file}:${i + 1}` });
        }
      }
    });
  }
  return out;
}

function makeEnv(sessionUserId: string | null): Env {
  const DB = {
    prepare(sql: string) {
      const b = {
        bind: () => b,
        async first() {
          if (sql.includes("FROM session WHERE token")) {
            return sessionUserId ? { userId: sessionUserId } : null;
          }
          return null;
        },
        all: async () => ({ results: [] }),
        run: async () => ({ success: true }),
      };
      return b;
    },
  };
  return { DB } as unknown as Env;
}

const routes = extractRoutes();

describe("default-deny /api/* gate", () => {
  it("finds the worker's routes", () => {
    // Guards against the extractor silently matching nothing
    expect(routes.length).toBeGreaterThan(100);
  });

  const gated = routes.filter((r) => !isPublicApiRoute(r.method, r.path));

  describe("routes not on the public list return 401 without a session", () => {
    for (const { method, path, where } of gated) {
      it(`${method} ${path} (${where})`, async () => {
        const res = await worker.fetch(
          new Request(`https://alph.land${path}`, { method }),
          makeEnv(null),
          {},
        );
        expect(res.status).toBe(401);
      });
    }
  });

  it("an expired or unknown session cookie is still 401", async () => {
    const res = await worker.fetch(
      new Request("https://alph.land/api/user/someone", {
        method: "DELETE",
        headers: { cookie: "better-auth.session_token=forged" },
      }),
      makeEnv(null),
      {},
    );
    expect(res.status).toBe(401);
  });

  it("the routes used in the Dec 19-20 attack are not public", () => {
    for (const [method, path] of [
      ["POST", "/api/account-linking/request"],
      ["POST", "/api/account-linking/confirm"],
      ["POST", "/api/account-linking/check"],
      ["GET", "/api/account-linking/connected/u1"],
      ["DELETE", "/api/account-linking/disconnect"],
      ["DELETE", "/api/user/u1"],
      ["PUT", "/api/bounties/b1"],
      ["DELETE", "/api/bounties/b1"],
      ["GET", "/api/users/me"],
      ["GET", "/api/submissions/bounty/b1"],
      ["GET", "/api/sponsors/check-slug"],
    ]) {
      expect(isPublicApiRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("the public list only changes on purpose", () => {
    // Update this snapshot only after deciding the route should be
    // reachable by anyone without signing in.
    expect(PUBLIC_API_ROUTES.map((r) => `${r.method} ${r.pattern.source}`))
      .toMatchInlineSnapshot(`
      [
        "* ^\\/api\\/auth\\/",
        "* ^\\/api\\/internal\\/active-addresses(\\/counts)?$",
        "* ^\\/api\\/email\\/unsubscribe$",
        "POST ^\\/api\\/submit-dapp$",
        "POST ^\\/api\\/github\\/issues$",
        "GET ^\\/api\\/db-test$",
        "GET ^\\/api\\/price\\/alph$",
        "GET ^\\/api\\/bounty-overview$",
        "GET ^\\/api\\/recent-earners$",
        "GET ^\\/api\\/dapp-list$",
        "GET ^\\/api\\/bounties$",
        "GET ^\\/api\\/bounties\\/[^/]+$",
        "GET ^\\/api\\/comments\\/bounty\\/[^/]+$",
        "GET ^\\/api\\/users\\/username\\/[^/]+$",
        "GET ^\\/api\\/users\\/(?!me$)[^/]+$",
        "GET ^\\/api\\/users\\/[^/]+\\/stats$",
        "GET ^\\/api\\/sponsors$",
        "GET ^\\/api\\/sponsors\\/(?!check-slug$)[^/]+$",
        "GET ^\\/api\\/sponsors\\/name\\/[^/]+$",
        "GET ^\\/api\\/sponsors\\/user\\/[^/]+$",
        "GET ^\\/api\\/sponsors\\/[^/]+\\/dashboard$",
        "GET ^\\/api\\/proof-of-work\\/[^/]+$",
        "GET ^\\/api\\/images\\/.+$",
      ]
    `);
  });
});
