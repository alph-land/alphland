import { describe, expect, it } from "vitest";
import { getSessionUserId } from "../../src/worker/handlers";

// better-auth signs the session cookie as "<token>.<signature>" (URL-encoded);
// the session table stores only the token.
function envWithSession(token: string) {
  const seen: any[] = [];
  const env: any = {
    DB: {
      prepare(sql: string) {
        let args: any[] = [];
        return {
          bind(...a: any[]) {
            args = a;
            return this;
          },
          async first() {
            if (!sql.includes("FROM session WHERE token")) return null;
            seen.push(args[0]);
            return args[0] === token ? { userId: "u1", is_banned: 0 } : null;
          },
        };
      },
    },
  };
  return { env, seen };
}

function req(cookieValue: string) {
  return new Request("https://alph.land/api/users/me", {
    headers: {
      cookie: `__Secure-better-auth.session_token=${cookieValue}; other=1`,
    },
  });
}

describe("getSessionUserId with a signed session cookie", () => {
  it("looks up the token without the signature", async () => {
    const { env, seen } = envWithSession("AbCdEf0123456789AbCdEf0123456789");
    const signed = encodeURIComponent(
      "AbCdEf0123456789AbCdEf0123456789.k3y+Sig/Value0123456789abcdefABCDEFghij=",
    );
    expect(await getSessionUserId(env, req(signed))).toBe("u1");
    expect(seen).toEqual(["AbCdEf0123456789AbCdEf0123456789"]);
  });

  it("still accepts an unsigned token", async () => {
    const { env } = envWithSession("tok");
    expect(await getSessionUserId(env, req("tok"))).toBe("u1");
  });

  it("rejects an unknown token", async () => {
    const { env } = envWithSession("tok");
    expect(await getSessionUserId(env, req("forged.sig"))).toBeNull();
  });
});
