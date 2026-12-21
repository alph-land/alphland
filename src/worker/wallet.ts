import { addressFromPublicKey } from "@alephium/web3";
import { isValidAlphAddress } from "@/lib/alph-address";

/**
 * Whether `address` may be bound by whoever signed with `publicKey`.
 *
 * Classic P2PKH addresses ("1...") must be exactly the address the key
 * controls. @alephium/web3 0.22 cannot derive the newer groupless addresses
 * ("3cU..."), so those are only checked to be valid ALPH addresses for now;
 * derive them too once the library is upgraded.
 */
export function walletAddressMatchesPublicKey(
  address: unknown,
  publicKey: unknown,
): boolean {
  if (typeof address !== "string" || typeof publicKey !== "string") {
    return false;
  }
  let derived: string;
  try {
    derived = addressFromPublicKey(publicKey);
  } catch {
    return false;
  }
  if (address.startsWith("1")) return address === derived;
  return isValidAlphAddress(address);
}
