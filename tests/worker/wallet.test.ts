import { describe, expect, it } from "vitest";
import { addressFromPublicKey, verifySignedMessage } from "@alephium/web3";
import { PrivateKeyWallet } from "@alephium/web3-wallet";
import {
  resolveKeyType,
  walletAddressMatchesPublicKey,
} from "../../src/worker/wallet";

const KEY_A =
  "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const KEY_B =
  "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

describe("walletAddressMatchesPublicKey", () => {
  it("accepts the classic address derived from the signing key", () => {
    expect(
      walletAddressMatchesPublicKey(addressFromPublicKey(KEY_A), KEY_A),
    ).toBe(true);
  });

  it("accepts the groupless address derived from the signing key", () => {
    const gl = addressFromPublicKey(KEY_A, "gl-secp256k1");
    expect(walletAddressMatchesPublicKey(gl, KEY_A, "gl-secp256k1")).toBe(true);
    expect(
      walletAddressMatchesPublicKey(`${gl}:1`, KEY_A, "gl-secp256k1"),
    ).toBe(true);
  });

  it("rejects another key's address, classic or groupless", () => {
    expect(
      walletAddressMatchesPublicKey(addressFromPublicKey(KEY_B), KEY_A),
    ).toBe(false);
    expect(
      walletAddressMatchesPublicKey(
        addressFromPublicKey(KEY_B, "gl-secp256k1"),
        KEY_A,
        "gl-secp256k1",
      ),
    ).toBe(false);
    // A real groupless address that KEY_A does not control.
    expect(
      walletAddressMatchesPublicKey(
        "3cUqcNdFnuNopXP51N79jTNvi3Xzs6i4nQ6A17yGMyUryRKz2rPnN",
        KEY_A,
        "gl-secp256k1",
      ),
    ).toBe(false);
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

describe("resolveKeyType", () => {
  it("uses the key type the wallet reported", () => {
    expect(resolveKeyType("gl-secp256k1", "1abc")).toBe("gl-secp256k1");
    expect(resolveKeyType("bip340-schnorr", "3cU")).toBe("bip340-schnorr");
  });

  it("infers it from the address for older clients", () => {
    expect(resolveKeyType(undefined, "1abc")).toBe("default");
    expect(resolveKeyType(undefined, "3cUabc")).toBe("gl-secp256k1");
    expect(resolveKeyType("not-a-key-type", "1abc")).toBe("default");
  });
});

describe("bind round trip", () => {
  it("a wallet's signed bind message verifies and its address matches", async () => {
    const wallet = PrivateKeyWallet.Random();
    const account = await wallet.getSelectedAccount();
    const message = "Bind wallet to Alphland: nonce123";
    const { signature } = await wallet.signMessage({
      message,
      messageHasher: "alephium",
      signerAddress: account.address,
    });
    const keyType = resolveKeyType(account.keyType, account.address);
    expect(
      verifySignedMessage(
        message,
        "alephium",
        account.publicKey,
        signature,
        keyType,
      ),
    ).toBe(true);
    expect(
      walletAddressMatchesPublicKey(
        account.address,
        account.publicKey,
        keyType,
      ),
    ).toBe(true);
  });
});
