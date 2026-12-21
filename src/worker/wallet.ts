import { addressFromPublicKey } from "@alephium/web3";

/**
 * True when `address` is the Alephium address controlled by `publicKey`.
 * Any malformed input (bad hex, wrong type) counts as a mismatch.
 */
export function walletAddressMatchesPublicKey(
  address: unknown,
  publicKey: unknown,
): boolean {
  if (typeof address !== "string" || typeof publicKey !== "string") {
    return false;
  }
  try {
    return addressFromPublicKey(publicKey) === address;
  } catch {
    return false;
  }
}
