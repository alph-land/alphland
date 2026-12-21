import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "@/worker/index";

const SPONSOR = {
  id: "s1",
  user_id: "owner",
  name: "Acme",
  slug: "acme",
  contact_email: "owner@acme.test",
  contact_first_name: "Ann",
  contact_last_name: "Lee",
  contact_username: "ann",
  contact_telegram: "@ann",
  wallet_address: "1Wallet",
  username: "acme-owner",
};
const PRIVATE = [
  "contact_email",
  "contact_first_name",
  "contact_last_name",
  "contact_username",
  "contact_telegram",
  "wallet_address",
  "username",
];

/**
 * `session` is the logged-in user id (or null); `gods` lists god user ids.
 * Sponsor s1 is owned by "owner"; bounty b1 belongs to s1; submission sub1
 * was made by "author" on b1.
 */
function makeEnv(session: string | null, gods: string[] = []) {
  const DB = {
    prepare(sql: string) {
      let args: any[] = [];
      const b = {
        bind(...a: any[]) {
          args = a;
          return b;
        },
        async first() {
          if (sql.includes("FROM session WHERE token"))
            return session ? { userId: session } : null;
          if (sql.includes("SELECT role FROM user"))
            return gods.includes(args[0]) ? { role: "god" } : { role: null };
          if (sql.includes("FROM sponsors WHERE user_id"))
            return args[0] === "owner" || args[0] === "god1"
              ? { ...SPONSOR, user_id: args[0] }
              : null;
          if (sql.includes("SELECT user_id FROM sponsors WHERE id"))
            return args[0] === "s1" ? { user_id: "owner" } : null;
          if (sql.includes("FROM sponsors WHERE")) return { ...SPONSOR };
          if (sql.includes("SELECT sponsor_id FROM bounties"))
            return { sponsor_id: "s1" };
          if (
            sql.includes("FROM bounty_submissions s") &&
            sql.includes("s.id = ?")
          )
            return { id: "sub1", user_id: "author", bounty_id: "b1" };
          if (sql.includes("FROM bounty_submissions s"))
            return { id: "sub1", user_id: "author", bounty_id: "b1" };
          return null;
        },
        async all() {
          if (sql.includes("FROM sponsors s"))
            return {
              results: [{ ...SPONSOR, user_email: "owner@mail.test" }],
            };
          return { results: [] };
        },
        async run() {
          return { success: true, meta: { changes: 1 } };
        },
      };
      return b;
    },
  };
  return { DB, GITHUB_ISSUES_TOKEN: "t" } as unknown as Env;
}

const get = (path: string, cookie = true) =>
  new Request(`https://x${path}`, {
    headers: cookie ? { cookie: "better-auth.session_token=tok" } : {},
  });

async function json(res: Response) {
  return (await res.json()) as any;
}

describe("sponsor responses hide private fields from other users", () => {
  for (const path of ["/api/sponsors/s1", "/api/sponsors/name/acme"]) {
    it(`${path}: public view for anonymous callers`, async () => {
      const body = await json(
        await worker.fetch(get(path, false), makeEnv(null), {}),
      );
      for (const f of PRIVATE) expect(body.sponsor).not.toHaveProperty(f);
      expect(body.sponsor.name).toBe("Acme");
      expect(body.sponsor.user_id).toBe("owner");
    });

    it(`${path}: full view for the owner`, async () => {
      const body = await json(
        await worker.fetch(get(path), makeEnv("owner"), {}),
      );
      expect(body.sponsor.contact_email).toBe("owner@acme.test");
    });
  }

  it("/api/sponsors: no owner email or contacts unless god", async () => {
    const pub = await json(
      await worker.fetch(get("/api/sponsors", false), makeEnv(null), {}),
    );
    expect(pub.sponsors[0]).not.toHaveProperty("user_email");
    for (const f of PRIVATE) expect(pub.sponsors[0]).not.toHaveProperty(f);

    const admin = await json(
      await worker.fetch(get("/api/sponsors"), makeEnv("god1", ["god1"]), {}),
    );
    expect(admin.sponsors[0].user_email).toBe("owner@mail.test");
  });
});

describe("GET /api/sponsors/user/:id does not reveal god accounts", () => {
  it("tells nobody else that a user is god", async () => {
    for (const env of [
      makeEnv(null, ["god1"]),
      makeEnv("stranger", ["god1"]),
    ]) {
      const body = await json(
        await worker.fetch(get("/api/sponsors/user/god1", false), env, {}),
      );
      expect(body).not.toHaveProperty("is_god");
      expect(body).not.toHaveProperty("all_sponsors");
      for (const f of PRIVATE) expect(body.sponsor).not.toHaveProperty(f);
    }
  });

  it("still tells a god about itself", async () => {
    const body = await json(
      await worker.fetch(
        get("/api/sponsors/user/god1"),
        makeEnv("god1", ["god1"]),
        {},
      ),
    );
    expect(body.is_god).toBe(true);
    expect(body.sponsor.contact_email).toBe("owner@acme.test");
  });
});

describe("submission reads are limited to the people involved", () => {
  const cases: [string, string, number][] = [
    ["/api/submissions/user/author", "stranger", 403],
    ["/api/submissions/user/author", "author", 200],
    ["/api/submissions/check?user_id=author&bounty_id=b1", "stranger", 403],
    ["/api/submissions/check?user_id=author&bounty_id=b1", "author", 200],
    ["/api/submissions/sub1", "stranger", 403],
    ["/api/submissions/sub1", "author", 200],
    ["/api/submissions/sub1", "owner", 200],
    ["/api/submissions/bounty/b1", "stranger", 403],
    ["/api/submissions/bounty/b1", "owner", 200],
    ["/api/submissions/sponsor/s1", "stranger", 403],
    ["/api/submissions/sponsor/s1", "owner", 200],
  ];
  for (const [path, who, status] of cases) {
    it(`${path} as ${who} -> ${status}`, async () => {
      const res = await worker.fetch(get(path), makeEnv(who), {});
      expect(res.status).toBe(status);
    });
  }

  it("god users can read any of them", async () => {
    const res = await worker.fetch(
      get("/api/submissions/bounty/b1"),
      makeEnv("god1", ["god1"]),
      {},
    );
    expect(res.status).toBe(200);
  });
});

describe("POST /api/github/issues", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("only forwards the report form's labels", async () => {
    const github = vi.fn(
      async () =>
        new Response(JSON.stringify({ html_url: "u", number: 1 }), {
          status: 201,
        }),
    );
    vi.stubGlobal("fetch", github);
    const res = await worker.fetch(
      new Request("https://x/api/github/issues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "t",
          body: "b",
          labels: ["bug-report", "priority: critical", "wontfix"],
        }),
      }),
      makeEnv(null),
      {},
    );
    expect(res.status).toBe(201);
    const sent = JSON.parse((github.mock.calls[0] as any)[1].body);
    expect(sent.labels).toEqual(["report", "bug-report"]);
  });

  it("rejects oversized reports without calling GitHub", async () => {
    const github = vi.fn();
    vi.stubGlobal("fetch", github);
    const res = await worker.fetch(
      new Request("https://x/api/github/issues", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "x".repeat(201), body: "b" }),
      }),
      makeEnv(null),
      {},
    );
    expect(res.status).toBe(400);
    expect(github).not.toHaveBeenCalled();
  });
});
