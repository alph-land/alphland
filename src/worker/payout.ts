import { addressWithoutExplicitGroupIndex } from "@alephium/web3";

/**
 * True when two ALPH addresses are the same account. The explorer writes
 * groupless addresses with a ":<group>" suffix ("3cU...:2") that profiles
 * store without, so compare with the suffix stripped.
 */
export function sameAlphAddress(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const norm = (s: string) => {
    try {
      return addressWithoutExplicitGroupIndex(s.trim());
    } catch {
      return s.trim();
    }
  };
  return norm(a) === norm(b);
}

export interface ExplorerTx {
  blockHash?: string | null;
  timestamp?: number | null; // milliseconds
  inputs?: { address?: string | null }[] | null;
  outputs?:
    | { address?: string | null; attoAlphAmount?: string | null }[]
    | null;
}

/**
 * Checks that `tx` pays the winner of a submission. Returns an error message,
 * or null when every rule holds:
 *  - the transaction is confirmed;
 *  - it was made after the submission (an older payment cannot be reused);
 *  - the winner is not one of the payers (no paying yourself);
 *  - it has outputs to the winner's address, and only those count toward
 *    the amount (there is no "largest output" fallback);
 *  - those outputs add up to at least the expected reward, when one is set.
 */
export function checkPayoutTx(
  tx: ExplorerTx,
  winnerAddress: string,
  submittedAtSec: number,
  expectedAtto?: bigint,
): string | null {
  if (!tx.blockHash) {
    return "Transaction is not confirmed yet. Please wait for it to be included in a block.";
  }

  if (
    typeof tx.timestamp !== "number" ||
    !(tx.timestamp > submittedAtSec * 1000)
  ) {
    return "The transaction was made before the submission, so it cannot be its payment.";
  }

  const inputs = tx.inputs ?? [];
  if (inputs.length === 0) {
    return "The transaction has no payer.";
  }
  if (inputs.some((i) => sameAlphAddress(i.address, winnerAddress))) {
    return "The payment must come from someone other than the winner.";
  }

  const toWinner = (tx.outputs ?? []).filter((o) =>
    sameAlphAddress(o.address, winnerAddress),
  );
  if (toWinner.length === 0) {
    return `Transaction does not contain a payment to the winner's address (${winnerAddress}).`;
  }

  if (expectedAtto !== undefined) {
    const paid = toWinner.reduce(
      (sum, o) => sum + BigInt(o.attoAlphAmount || "0"),
      BigInt(0),
    );
    if (paid < expectedAtto) {
      const paidAlph = (Number(paid) / 1e18).toFixed(4);
      const expectedAlph = (Number(expectedAtto) / 1e18).toString();
      return `Payment amount mismatch. Expected ${expectedAlph} ALPH but the transaction only sent ${paidAlph} ALPH to the winner.`;
    }
  }

  return null;
}
