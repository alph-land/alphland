import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { getSessionUserId } from "@/worker/handlers";
import type { Env } from "@/worker/index";
import { isBlockedAuthEmail } from "@/worker/auth";

// Vitest 2's resolver does not know node:sqlite, and the installed
// @types/node predates it, so load it through require with a minimal type.
type SqliteStatement = {
  get(...args: unknown[]): unknown;
  run(...args: unknown[]): unknown;
};
type SqliteDatabase = {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
};
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};

/**
 * Real SQLite behind a minimal D1 surface, so the expiry SQL itself is
 * exercised (a mock cannot reproduce SQLite's TEXT-vs-number ordering).
 */
function makeEnv(opts: { withBanColumn?: boolean; blocked?: string } = {}) {
  const { withBanColumn = true, blocked } = opts;
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT${
    withBanColumn ? ", is_banned INTEGER DEFAULT 0" : ""
  });
  CREATE TABLE session (id TEXT PRIMARY KEY, userId TEXT NOT NULL,
    expiresAt INTEGER NOT NULL, token TEXT);`);
  const DB = {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) {
          args = a;
          return stmt;
        },
        async first() {
          return db.prepare(sql).get(...(args as any[])) ?? null;
        },
      };
      return stmt;
    },
  };
  const env = { DB, BLOCKED_AUTH_EMAILS: blocked } as unknown as Env;
  const addSession = (
    token: string,
    expiresAt: string | number,
    user: { id: string; email: string; banned?: boolean },
  ) => {
    if (withBanColumn) {
      db.prepare("INSERT OR IGNORE INTO user VALUES (?, ?, ?)").run(
        user.id,
        user.email,
        user.banned ? 1 : 0,
      );
    } else {
      db.prepare("INSERT OR IGNORE INTO user VALUES (?, ?)").run(
        user.id,
        user.email,
      );
    }
    db.prepare("INSERT INTO session VALUES (?, ?, ?, ?)").run(
      `s-${token}`,
      user.id,
      expiresAt,
      token,
    );
  };
  return { env, addSession };
}

const req = (token: string) =>
  new Request("https://example.com/api/x", {
    headers: { cookie: `better-auth.session_token=${token}` },
  });

const DAY = 24 * 60 * 60 * 1000;
const alice = { id: "u1", email: "alice@example.com" };

describe("getSessionUserId expiry", () => {
  it("rejects a session whose ISO-text expiresAt is in the past", async () => {
    const { env, addSession } = makeEnv();
    addSession("old", new Date(Date.now() - DAY).toISOString(), alice);
    expect(await getSessionUserId(env, req("old"))).toBeNull();
  });

  it("accepts a session whose ISO-text expiresAt is in the future", async () => {
    const { env, addSession } = makeEnv();
    addSession("live", new Date(Date.now() + DAY).toISOString(), alice);
    expect(await getSessionUserId(env, req("live"))).toBe("u1");
  });

  it("still handles expiresAt stored as epoch milliseconds", async () => {
    const { env, addSession } = makeEnv();
    addSession("msOld", Date.now() - DAY, alice);
    addSession("msLive", Date.now() + DAY, alice);
    expect(await getSessionUserId(env, req("msOld"))).toBeNull();
    expect(await getSessionUserId(env, req("msLive"))).toBe("u1");
  });

  it("treats an unparseable text expiresAt as expired", async () => {
    const { env, addSession } = makeEnv();
    addSession("junk", "not-a-date", alice);
    expect(await getSessionUserId(env, req("junk"))).toBeNull();
  });

  it("rejects a banned user's live session", async () => {
    const { env, addSession } = makeEnv();
    addSession("b", new Date(Date.now() + DAY).toISOString(), {
      ...alice,
      banned: true,
    });
    expect(await getSessionUserId(env, req("b"))).toBeNull();
  });

  it("works without the is_banned column and still checks expiry", async () => {
    const { env, addSession } = makeEnv({ withBanColumn: false });
    addSession("live", new Date(Date.now() + DAY).toISOString(), alice);
    addSession("old", new Date(Date.now() - DAY).toISOString(), alice);
    expect(await getSessionUserId(env, req("live"))).toBe("u1");
    expect(await getSessionUserId(env, req("old"))).toBeNull();
  });

  it("rejects a live session whose email is on BLOCKED_AUTH_EMAILS", async () => {
    const { env, addSession } = makeEnv({ blocked: "Alice@Example.com" });
    addSession("live", new Date(Date.now() + DAY).toISOString(), alice);
    expect(await getSessionUserId(env, req("live"))).toBeNull();
  });
});

describe("isBlockedAuthEmail", () => {
  const list = "bad@example.com, @spam.test\n  Other@Example.org ,";

  it.each([
    "bad@example.com",
    "BAD@EXAMPLE.COM",
    " other@example.org ",
    "anyone@spam.test",
  ])("blocks %s", (email) => {
    expect(isBlockedAuthEmail(email, list)).toBe(true);
  });

  it.each([
    "good@example.com",
    "anyone@sub.spam.test",
    "spam.test@gmail.com",
    "",
    null,
  ])("allows %s", (email) => {
    expect(isBlockedAuthEmail(email as string | null, list)).toBe(false);
  });

  it("blocks nobody when the list is unset or empty", () => {
    expect(isBlockedAuthEmail("bad@example.com", undefined)).toBe(false);
    expect(isBlockedAuthEmail("bad@example.com", "  ,  ")).toBe(false);
  });
});
