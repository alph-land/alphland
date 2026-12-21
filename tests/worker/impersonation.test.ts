import { describe, it, expect } from "vitest";
import worker, { type Env } from "@/worker/index";

/**
 * D1 mock for routes that used to trust a client-supplied user_id. `writes`
 * records every statement that reached run(), so a test can assert a rejected
 * request changed nothing.
 */
function makeEnv(opts: { sessionUserId?: string | null; owner?: string }) {
  const { sessionUserId = null, owner = "victim" } = opts;
  const writes: { sql: string; args: any[] }[] = [];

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
            return sessionUserId ? { userId: sessionUserId } : null;
          if (sql.includes("FROM notification_mutes WHERE user_id"))
            return null;
          if (sql.includes("SELECT liked_by FROM bounty_comments"))
            return { liked_by: "[]" };
          if (sql.includes("FROM proof_of_work WHERE id"))
            return { id: args[0], user_id: owner, skills: "[]" };
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          writes.push({ sql, args });
          return { success: true, meta: { changes: 1 } };
        },
      };
      return b;
    },
  };

  return { env: { DB } as unknown as Env, writes };
}

function req(
  path: string,
  opts: { method?: string; cookie?: boolean; body?: unknown } = {},
) {
  const headers = new Headers();
  if (opts.cookie) headers.set("cookie", "better-auth.session_token=tok");
  return new Request(`https://alph.land${path}`, {
    method: opts.method || "GET",
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
}

async function send(
  sessionUserId: string | null,
  path: string,
  opts: { method?: string; body?: unknown } = {},
) {
  const { env, writes } = makeEnv({ sessionUserId });
  const res = await worker.fetch(
    req(path, { ...opts, cookie: !!sessionUserId }),
    env,
    {},
  );
  return { res, writes };
}

describe("/api/notification-mutes", () => {
  const mute = { user_id: "victim", bounty_id: "b1" };

  it("rejects anonymous callers", async () => {
    const { res, writes } = await send(null, "/api/notification-mutes", {
      method: "POST",
      body: mute,
    });
    expect(res.status).toBe(401);
    expect(writes).toHaveLength(0);
  });

  it("refuses to mute, unmute or check for another user", async () => {
    for (const [path, method, body] of [
      ["/api/notification-mutes", "POST", mute],
      ["/api/notification-mutes?bounty_id=b1&user_id=victim", "DELETE"],
      ["/api/notification-mutes/check?bounty_id=b1&user_id=victim", "GET"],
    ] as const) {
      const { res, writes } = await send("attacker", path, { method, body });
      expect(res.status).toBe(403);
      expect(writes).toHaveLength(0);
    }
  });

  it("lets a user mute their own notifications", async () => {
    const { res, writes } = await send("victim", "/api/notification-mutes", {
      method: "POST",
      body: mute,
    });
    expect(res.status).toBe(201);
    expect(writes[0].args[1]).toBe("victim");
  });
});

describe("/api/proof-of-work", () => {
  const work = {
    user_id: "victim",
    username: "victim",
    title: "t",
    description: "d",
    skills: ["x"],
    link: "https://example.com",
  };

  it("rejects anonymous writes", async () => {
    for (const [path, method] of [
      ["/api/proof-of-work", "POST"],
      ["/api/proof-of-work/w1", "PUT"],
      ["/api/proof-of-work/w1", "DELETE"],
    ] as const) {
      const { res, writes } = await send(null, path, { method, body: work });
      expect(res.status).toBe(401);
      expect(writes).toHaveLength(0);
    }
  });

  it("refuses to create, edit or delete another user's entries", async () => {
    for (const [path, method] of [
      ["/api/proof-of-work", "POST"],
      ["/api/proof-of-work/w1", "PUT"],
      ["/api/proof-of-work/w1", "DELETE"],
    ] as const) {
      const { res, writes } = await send("attacker", path, {
        method,
        body: work,
      });
      expect(res.status).toBe(403);
      expect(writes).toHaveLength(0);
    }
  });

  it("lets the owner edit and delete their entry", async () => {
    for (const method of ["PUT", "DELETE"]) {
      const { res, writes } = await send("victim", "/api/proof-of-work/w1", {
        method,
        body: { title: "new" },
      });
      expect(res.status).toBe(200);
      expect(writes).toHaveLength(1);
    }
  });

  it("keeps reads public", async () => {
    const { res } = await send(null, "/api/proof-of-work/victim");
    expect(res.status).toBe(200);
  });
});

describe("/api/comments/:id/like", () => {
  const like = (session: string | null, method: string) =>
    send(
      session,
      method === "POST"
        ? "/api/comments/c1/like"
        : "/api/comments/c1/like?user_id=victim",
      { method, body: method === "POST" ? { user_id: "victim" } : undefined },
    );

  it("rejects anonymous likes and unlikes", async () => {
    for (const method of ["POST", "DELETE"]) {
      const { res, writes } = await like(null, method);
      expect(res.status).toBe(401);
      expect(writes).toHaveLength(0);
    }
  });

  it("refuses to like or unlike as another user", async () => {
    for (const method of ["POST", "DELETE"]) {
      const { res, writes } = await like("attacker", method);
      expect(res.status).toBe(403);
      expect(writes).toHaveLength(0);
    }
  });

  it("lets a user like and unlike as themselves", async () => {
    const liked = await like("victim", "POST");
    expect(liked.res.status).toBe(201);
    expect(JSON.parse(liked.writes[0].args[0])).toEqual(["victim"]);
    const unliked = await like("victim", "DELETE");
    expect(unliked.res.status).toBe(200);
  });
});
