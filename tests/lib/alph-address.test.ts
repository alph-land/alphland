import { describe, expect, it } from "vitest";
import { isValidAlphAddress } from "@/lib/alph-address";

// Valid vectors are real mainnet addresses (checked on the explorer) or were
// produced by @alephium/web3 3.x; the validator was fuzzed against that
// version's isValidAddress with 18k samples and 0 mismatches.
const P2PKH = "1AfBFvSU92Sp1GTgFQKD4LQN91vXj22GijqVztpC56ozA";
const GROUPLESS = "3cUqcNdFnuNopXP51N79jTNvi3Xzs6i4nQ6A17yGMyUryRKz2rPnN";

describe("isValidAlphAddress", () => {
  it("accepts classic and groupless ALPH addresses", () => {
    expect(isValidAlphAddress(P2PKH)).toBe(true);
    expect(isValidAlphAddress(GROUPLESS)).toBe(true);
    expect(isValidAlphAddress(`${GROUPLESS}:2`)).toBe(true);
    expect(isValidAlphAddress(`  ${P2PKH}  `)).toBe(true);
  });

  it("rejects EVM addresses", () => {
    expect(
      isValidAlphAddress("0x982778EFf0AC6DF0065bEf6B24d99e527CD59604"),
    ).toBe(false);
  });

  it("rejects typos via length and checksum", () => {
    // One character short (a real case found in the database).
    expect(
      isValidAlphAddress("1jARAUMLCBcMEzRKdjyYDCuJsmvdHkiaT2SkRBMpB1XJ1Bu"),
    ).toBe(false);
    // Groupless with one character changed fails its checksum.
    expect(isValidAlphAddress(GROUPLESS.slice(0, -1) + "Q")).toBe(false);
    // Bad group index.
    expect(isValidAlphAddress(`${GROUPLESS}:7`)).toBe(false);
  });

  it("rejects garbage", () => {
    for (const v of ["", "   ", "hello", "dfsdfdsfsdfdsfdsfsdfds", null, 42]) {
      expect(isValidAlphAddress(v)).toBe(false);
    }
  });
});
