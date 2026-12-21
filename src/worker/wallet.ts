import {
  addressFromPublicKey,
  addressWithoutExplicitGroupIndex,
  keyTypes,
  type KeyType,
} from "@alephium/web3";
import { isValidAlphAddress } from "@/lib/alph-address";

/**
 * The key type to verify a wallet-bind request with. Uses the one the wallet
 * reported; clients that predate sending it get one inferred from the
 * address (groupless addresses start with "3cU", classic ones with "1").
 */
export function resolveKeyType(keyType: unknown, address: unknown): KeyType {
  if (
    typeof keyType === "string" &&
    (keyTypes as readonly string[]).includes(keyType)
  ) {
    return keyType as KeyType;
  }
  return typeof address === "string" && address.startsWith("1")
    ? "default"
    : "gl-secp256k1";
}

/**
 * Whether `address` is the address controlled by `publicKey` (of `keyType`),
 * so a signature from that key proves ownership of the address. Works for
 * classic and groupless addresses; an explicit ":<group>" suffix is ignored.
 */
export function walletAddressMatchesPublicKey(
  address: unknown,
  publicKey: unknown,
  keyType: KeyType = "default",
): boolean {
  if (typeof address !== "string" || typeof publicKey !== "string") {
    return false;
  }
  if (!isValidAlphAddress(address)) return false;
  try {
    const derived = addressFromPublicKey(publicKey, keyType);
    return (
      addressWithoutExplicitGroupIndex(address.trim()) ===
      addressWithoutExplicitGroupIndex(derived)
    );
  } catch {
    return false;
  }
}
