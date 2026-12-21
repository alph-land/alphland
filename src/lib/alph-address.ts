import { bs58, groupOfAddress } from "@alephium/web3";

/** Shown whenever a typed or submitted address is not a valid ALPH address. */
export const ALPH_ADDRESS_ERROR = "Please enter an ALPH address.";

const TOTAL_NUMBER_OF_GROUPS = 4;

function djb2(bytes: Uint8Array): number {
  let hash = 5381;
  for (let i = 0; i < bytes.length; i++) {
    hash = ((hash << 5) + hash + (bytes[i] & 0xff)) | 0;
  }
  return hash;
}

function decodeBase58(s: string): Uint8Array | null {
  try {
    return bs58.decode(s);
  } catch {
    return null;
  }
}

// P2PKH (type 0), P2SH (2) and contract (3) addresses are a type byte plus a
// 32-byte hash. Multisig (1) has a variable layout, so @alephium/web3 parses it.
function isValidClassicAddress(address: string): boolean {
  const bytes = decodeBase58(address);
  if (!bytes || bytes.length === 0) return false;
  const type = bytes[0];
  if (type === 0 || type === 2 || type === 3) return bytes.length === 33;
  if (type === 1) {
    try {
      groupOfAddress(address);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

// Groupless P2PK ("3cU..."), which @alephium/web3 0.22 cannot parse: type 4,
// a key-kind byte, the public key (32 bytes for ed25519, else 33), then a
// big-endian djb2 checksum of kind + key; optionally suffixed ":<group>".
// Matches isValidAddress in @alephium/web3 3.x (checked by fuzzing).
function isValidGrouplessAddress(address: string): boolean {
  let body = address;
  if (address.length > 2 && address[address.length - 2] === ":") {
    const group = Number(address[address.length - 1]);
    if (!(group >= 0 && group < TOTAL_NUMBER_OF_GROUPS)) return false;
    body = address.slice(0, -2);
  }
  const bytes = decodeBase58(body);
  if (!bytes || bytes.length < 2 || bytes[0] !== 4) return false;
  const kind = bytes[1];
  const keyLength = kind === 2 ? 32 : kind <= 3 ? 33 : -1;
  if (keyLength < 0 || bytes.length !== 2 + keyLength + 4) return false;
  const end = 2 + keyLength;
  const checksum =
    (bytes[end] << 24) |
    (bytes[end + 1] << 16) |
    (bytes[end + 2] << 8) |
    bytes[end + 3];
  return djb2(bytes.slice(1, end)) === checksum;
}

/**
 * True for any valid Alephium address (classic or groupless). Rejects EVM
 * addresses ("0x..."), typos (checksum or length), and anything else.
 */
export function isValidAlphAddress(input: unknown): boolean {
  if (typeof input !== "string") return false;
  const address = input.trim();
  if (!address) return false;
  if (!address.includes(":") && isValidClassicAddress(address)) return true;
  return isValidGrouplessAddress(address);
}
