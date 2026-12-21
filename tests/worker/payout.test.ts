import { describe, expect, it } from "vitest";
import { checkPayoutTx, sameAlphAddress } from "../../src/worker/payout";

const WINNER = "1AfBFvSU92Sp1GTgFQKD4LQN91vXj22GijqVztpC56ozA";
const SPONSOR = "16oAUeyKTc8kTRfzmJVsEZj8Uuq9KWAzvQ1MmfU4y4qv";
const OTHER = "25RKVKjhTyeNy3UaULoBVHd8sZMv5axQXN2DTJR3nkne3";
const GROUPLESS = "3cUqcNdFnuNopXP51N79jTNvi3Xzs6i4nQ6A17yGMyUryRKz2rPnN";
const ALPH = BigInt("1000000000000000000");
const SUBMITTED = 1_797_700_000; // seconds

const tx = (over: Partial<Parameters<typeof checkPayoutTx>[0]> = {}) => ({
  blockHash: "b",
  timestamp: (SUBMITTED + 60) * 1000,
  inputs: [{ address: SPONSOR }],
  outputs: [
    { address: WINNER, attoAlphAmount: (BigInt(100) * ALPH).toString() },
    { address: SPONSOR, attoAlphAmount: (BigInt(5) * ALPH).toString() },
  ],
  ...over,
});

describe("checkPayoutTx", () => {
  it("accepts a sponsor paying the winner after the submission", () => {
    expect(
      checkPayoutTx(tx(), WINNER, SUBMITTED, BigInt(100) * ALPH),
    ).toBeNull();
  });

  it("rejects an unconfirmed transaction", () => {
    expect(checkPayoutTx(tx({ blockHash: null }), WINNER, SUBMITTED)).toMatch(
      /not confirmed/,
    );
  });

  it("rejects a transaction made before the submission", () => {
    const early = tx({ timestamp: (SUBMITTED - 1) * 1000 });
    expect(checkPayoutTx(early, WINNER, SUBMITTED)).toMatch(
      /before the submission/,
    );
    const same = tx({ timestamp: SUBMITTED * 1000 });
    expect(checkPayoutTx(same, WINNER, SUBMITTED)).toMatch(
      /before the submission/,
    );
  });

  it("rejects the winner paying themselves", () => {
    const self = tx({ inputs: [{ address: SPONSOR }, { address: WINNER }] });
    expect(checkPayoutTx(self, WINNER, SUBMITTED)).toMatch(
      /other than the winner/,
    );
  });

  it("rejects a transaction with no output to the winner, whatever else it pays", () => {
    // The forged "payment" from the incident: a real but unrelated transfer.
    const unrelated = tx({
      outputs: [
        { address: OTHER, attoAlphAmount: (BigInt(11781) * ALPH).toString() },
      ],
    });
    expect(checkPayoutTx(unrelated, WINNER, SUBMITTED)).toMatch(
      /does not contain a payment to the winner/,
    );
  });

  it("counts only the winner's outputs toward the amount", () => {
    // A big change output back to the sponsor must not satisfy the check.
    const small = tx({
      outputs: [
        { address: WINNER, attoAlphAmount: (BigInt(1) * ALPH).toString() },
        { address: SPONSOR, attoAlphAmount: (BigInt(5000) * ALPH).toString() },
      ],
    });
    expect(checkPayoutTx(small, WINNER, SUBMITTED, BigInt(100) * ALPH)).toMatch(
      /amount mismatch/,
    );
  });

  it("adds up several outputs to the winner", () => {
    const split = tx({
      outputs: [
        { address: WINNER, attoAlphAmount: (BigInt(60) * ALPH).toString() },
        { address: WINNER, attoAlphAmount: (BigInt(40) * ALPH).toString() },
      ],
    });
    expect(
      checkPayoutTx(split, WINNER, SUBMITTED, BigInt(100) * ALPH),
    ).toBeNull();
  });

  it("matches a groupless winner shown with a group suffix by the explorer", () => {
    const gl = tx({
      outputs: [
        {
          address: `${GROUPLESS}:3`,
          attoAlphAmount: (BigInt(100) * ALPH).toString(),
        },
      ],
    });
    expect(
      checkPayoutTx(gl, GROUPLESS, SUBMITTED, BigInt(100) * ALPH),
    ).toBeNull();
    // ...and still spots a groupless winner among the payers.
    const self = tx({
      inputs: [{ address: `${GROUPLESS}:0` }],
      outputs: gl.outputs,
    });
    expect(checkPayoutTx(self, GROUPLESS, SUBMITTED)).toMatch(
      /other than the winner/,
    );
  });
});

describe("sameAlphAddress", () => {
  it("ignores the explicit group suffix only", () => {
    expect(sameAlphAddress(`${GROUPLESS}:2`, GROUPLESS)).toBe(true);
    expect(sameAlphAddress(WINNER, SPONSOR)).toBe(false);
    expect(sameAlphAddress(undefined, WINNER)).toBe(false);
  });
});
