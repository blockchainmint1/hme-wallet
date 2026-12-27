/**
 * Every coin a wallet spends is checked against the transaction that created
 * it, and every signed transaction is checked against the fee it was meant to
 * pay, before anything is broadcast. Shared by the TXC, BTC, LTC, DOGE and
 * ISK builders and the Vault PSBT builder.
 *
 * Why: the coin list comes from an explorer. If it understates a legacy
 * coin's value, the builder computes change from the smaller number while the
 * signature spends the real output, and the difference becomes miner fee. The
 * raw previous transaction is the authority on value and script; for witness
 * inputs the signature itself commits to the value, so a wrong value makes the
 * transaction invalid rather than expensive.
 */
import { payments, type Network } from "bitcoinjs-lib";
import { actualFee, assertSaneFee, verifyPrevout, type VerifiedPrevout } from "@/lib/txc/prevout-check";

export interface CheckableInput {
  txid: string;
  vout: number;
  value: number;
  nonWitnessUtxoHex?: string;
  witnessScriptHex?: string;
}

export type InputScript = "p2pkh" | "p2wpkh" | "p2sh-p2wpkh";

export function scriptFor(kind: InputScript, pubkey: Uint8Array, network: Network): Uint8Array {
  if (kind === "p2pkh") return out(payments.p2pkh({ pubkey, network }));
  if (kind === "p2wpkh") return out(payments.p2wpkh({ pubkey, network }));
  return out(payments.p2sh({ redeem: payments.p2wpkh({ pubkey, network }), network }));
}
function out(p: { output?: Uint8Array }): Uint8Array {
  if (!p.output) throw new Error("Could not derive the coin's script.");
  return new Uint8Array(p.output);
}

const hexToBytes = (hex: string): Uint8Array => {
  if (!/^([0-9a-fA-F]{2})+$/.test(hex)) throw new Error("Invalid hex");
  return new Uint8Array(hex.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
};
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Check one input against the script its key derives and, for legacy coins,
 * against the raw previous transaction. Returns the authenticated prevout.
 */
export function verifyInput(u: CheckableInput, kind: InputScript, expectedScript: Uint8Array): VerifiedPrevout {
  if (!Number.isSafeInteger(u.value) || u.value <= 0) throw new Error("A coin has an invalid value.");
  if (kind === "p2pkh") {
    if (!u.nonWitnessUtxoHex) throw new Error("A legacy coin is missing its previous transaction, so it cannot be checked.");
    return verifyPrevout(u.txid, u.vout, u.nonWitnessUtxoHex, { script: expectedScript, value: u.value });
  }
  if (!u.witnessScriptHex) throw new Error("A witness coin is missing its script, so it cannot be checked.");
  if (!same(hexToBytes(u.witnessScriptHex), expectedScript))
    throw new Error("A coin's script does not belong to this wallet's key, so nothing was signed.");
  return { txid: u.txid, vout: u.vout, value: BigInt(u.value), script: expectedScript };
}

/** Check every input, refusing duplicates. */
export function verifyInputs<T extends CheckableInput>(
  inputs: T[],
  describe: (u: T) => { kind: InputScript; script: Uint8Array },
): VerifiedPrevout[] {
  const seen = new Set<string>();
  return inputs.map((u) => {
    const key = `${u.txid.toLowerCase()}:${u.vout}`;
    if (seen.has(key)) throw new Error("The same coin is listed twice, so nothing was signed.");
    seen.add(key);
    const d = describe(u);
    return verifyInput(u, d.kind, d.script);
  });
}

export interface FeeCaps {
  /** Absolute ceiling for one transaction's fee, in the chain's base unit. */
  maxFeeSats: bigint;
  /** Fee-rate ceiling in base units per vbyte. */
  maxRate: number;
  maxVsize?: number;
}

/**
 * Recompute the fee the signed bytes really pay from the authenticated
 * prevouts and require it to equal the planned fee and stay under the caps.
 */
export function checkSignedFee(hex: string, prevouts: VerifiedPrevout[], intendedFeeSats: number, caps: FeeCaps): { feeSats: bigint; vsize: number } {
  const r = actualFee(hex, prevouts);
  assertSaneFee({
    feeSats: r.feeSats,
    vsize: r.vsize,
    intendedFeeSats,
    maxFeeSats: caps.maxFeeSats,
    maxVsize: caps.maxVsize ?? 100_000,
    maxRate: caps.maxRate,
  });
  return { feeSats: r.feeSats, vsize: r.vsize };
}
