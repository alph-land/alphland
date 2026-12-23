import { describe, it, expect } from "vitest";
import { getSessionUserId } from "@/worker/handlers";
import type { Env } from "@/worker/index";
import { isServiceAccountEmail } from "@/worker/auth";

/** D1 mock answering only the session lookup in getSessionUserId. */
function envWith(lookup: (sql: string) => unknown): Env {
  const DB = {
    prepare(sql: string) {
      const stmt = {
        bind: () => stmt,
        first: async () => lookup(sql),
      };
      return stmt;
    },
  };
  return { DB } as unknown as Env;
}

const request = new Request("https://example.com/api/x", {
  headers: { cookie: "better-auth.session_token=tok" },
});

describe("getSessionUserId and bans", () => {
  it("returns the user for a live session of a user who is not banned", async () => {
    const env = envWith(() => ({ userId: "u1", is_banned: 0 }));
    expect(await getSessionUserId(env, request)).toBe("u1");
  });

  it("treats a banned user's existing session as signed out", async () => {
    const env = envWith(() => ({ userId: "u1", is_banned: 1 }));
    expect(await getSessionUserId(env, request)).toBeNull();
  });

  it("falls back to the plain lookup when the is_banned column is missing", async () => {
    const env = envWith((sql) => {
      if (sql.includes("is_banned"))
        throw new Error("D1_ERROR: no such column: is_banned");
      return { userId: "u1" };
    });
    expect(await getSessionUserId(env, request)).toBe("u1");
  });
});

describe("isServiceAccountEmail", () => {
  it.each([
    "bot@my-project.iam.gserviceaccount.com",
    "BOT@My-Project.IAM.GServiceAccount.com",
    "123-compute@developer.gserviceaccount.com",
  ])("rejects %s", (email) => {
    expect(isServiceAccountEmail(email)).toBe(true);
  });

  it.each(["alice@gmail.com", "bob@iam.gserviceaccount.com.evil.io", "", null])(
    "allows %s",
    (email) => {
      expect(isServiceAccountEmail(email as string | null)).toBe(false);
    },
  );
});
