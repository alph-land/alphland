import { describe, expect, it } from "vitest";
import { addressFromPublicKey } from "@alephium/web3";
import { walletAddressMatchesPublicKey } from "../../src/worker/wallet";

const KEY_A =
  "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const KEY_B =
  "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

describe("walletAddressMatchesPublicKey", () => {
  it("accepts the address derived from the signing key", () => {
    expect(
      walletAddressMatchesPublicKey(addressFromPublicKey(KEY_A), KEY_A),
    ).toBe(true);
  });

  it("rejects another key's address", () => {
    expect(
      walletAddressMatchesPublicKey(addressFromPublicKey(KEY_B), KEY_A),
    ).toBe(false);
  });

  it("accepts a groupless address, which 0.22 cannot derive yet", () => {
    expect(
      walletAddressMatchesPublicKey(
        "3cUpwYVye4D55FwbxRFzCSsZPUUKyAUVqKyHSbzCT2u1wKgpH6ntm",
        KEY_A,
      ),
    ).toBe(true);
  });

  it("rejects malformed addresses and keys", () => {
    expect(
      walletAddressMatchesPublicKey(
        "1jARAUMLCBcMEzRKdjyYDCuJsmvdHkiaT2SkRBMpB1XJ1Bu",
        KEY_A,
      ),
    ).toBe(false);
    expect(walletAddressMatchesPublicKey("anything", "not-hex")).toBe(false);
    expect(walletAddressMatchesPublicKey(undefined, KEY_A)).toBe(false);
  });
});
