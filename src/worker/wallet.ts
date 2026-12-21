import { addressFromPublicKey } from "@alephium/web3";

// Base58 alphabet, with the optional ":<group>" suffix groupless addresses use.
const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{30,80}(:\d+)?$/;

/**
 * Whether `address` may be bound by whoever signed with `publicKey`.
 *
 * Classic P2PKH addresses ("1...") must be exactly the address the key
 * controls. @alephium/web3 0.22 cannot derive the newer groupless addresses
 * ("3cU..."), so those only get a format check for now, which is what every
 * address got before; derive them too once the library is upgraded.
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
  return BASE58_ADDRESS.test(address);
}
