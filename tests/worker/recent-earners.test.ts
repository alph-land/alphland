import { describe, expect, it } from "vitest";
import worker, { type Env } from "@/worker/index";

// Records the SQL the endpoint runs and returns one canned earner row.
function makeEnv() {
  const queries: string[] = [];
  const DB = {
    prepare(sql: string) {
      queries.push(sql);
      const b = {
        bind: () => b,
        first: async () => null,
        all: async () => ({
          results: [{ id: "u1", username: "winner", win_count: 2 }],
        }),
        run: async () => ({ success: true, meta: { changes: 0 } }),
      };
      return b;
    },
  };
  return { env: { DB } as unknown as Env, queries };
}

describe("GET /api/recent-earners", () => {
  it("counts only wins on bounties that are not deleted", async () => {
    const { env, queries } = makeEnv();
    const res = await worker.fetch(
      new Request("https://x/api/recent-earners"),
      env,
      {},
    );
    expect(res.status).toBe(200);

    const sql = queries.find((q) => q.includes("FROM bounty_submissions"));
    expect(sql).toBeTruthy();
    expect(sql).toContain("s.is_winner = 1");
    expect(sql).toContain("b.status != 'deleted'");

    const body = (await res.json()) as { earners: { win_count: number }[] };
    expect(body.earners[0].win_count).toBe(2);
  });
});
