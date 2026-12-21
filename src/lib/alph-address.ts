import { isValidAddress } from "@alephium/web3";

/** Shown whenever a typed or submitted address is not a valid ALPH address. */
export const ALPH_ADDRESS_ERROR = "Please enter an ALPH address.";

/**
 * True for any valid Alephium address, classic ("1...") or groupless
 * ("3cU...", optionally ":<group>"). Rejects EVM addresses ("0x..."), typos
 * (length or checksum) and anything else.
 */
export function isValidAlphAddress(input: unknown): boolean {
  if (typeof input !== "string") return false;
  const address = input.trim();
  if (!address) return false;
  return isValidAddress(address);
}
