import { describe, expect, it } from "vitest";
import worker, { type Env } from "@/worker/index";
import { ALPH_ADDRESS_ERROR } from "@/lib/alph-address";

// Logged-in as "owner"; every other lookup finds nothing, and writes are recorded.
function makeEnv() {
  const writes: string[] = [];
  const DB = {
    prepare(sql: string) {
      const b = {
        bind: () => b,
        async first() {
          if (sql.includes("FROM session WHERE token"))
            return { userId: "owner" };
          if (sql.includes("FROM user_profiles WHERE user_id"))
            return { id: "p1", wallet_address: null };
          return null;
        },
        all: async () => ({ results: [] }),
        async run() {
          writes.push(sql);
          return { success: true, meta: { changes: 1 } };
        },
      };
      return b;
    },
  };
  return { env: { DB } as unknown as Env, writes };
}

const EVM = "0x982778EFf0AC6DF0065bEf6B24d99e527CD59604";

function req(path: string, method: string, body: unknown) {
  return new Request(`https://x${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      cookie: "better-auth.session_token=tok",
    },
    body: JSON.stringify(body),
  });
}

describe("ALPH address validation on write endpoints", () => {
  it("POST /api/sponsors rejects an EVM wallet without writing", async () => {
    const { env, writes } = makeEnv();
    const res = await worker.fetch(
      req("/api/sponsors", "POST", { name: "Acme", wallet_address: EVM }),
      env,
      {},
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      ALPH_ADDRESS_ERROR,
    );
    expect(writes.some((w) => w.includes("INSERT INTO sponsors"))).toBe(false);
  });

  it("PUT /api/users/:id rejects an EVM wallet with the ALPH message", async () => {
    const { env, writes } = makeEnv();
    const res = await worker.fetch(
      req("/api/users/owner", "PUT", { bio: "x", wallet_address: EVM }),
      env,
      {},
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      ALPH_ADDRESS_ERROR,
    );
    expect(writes.some((w) => w.includes("UPDATE user_profiles"))).toBe(false);
  });
});
