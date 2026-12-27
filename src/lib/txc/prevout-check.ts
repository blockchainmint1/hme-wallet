/**
 * Before a TXC transaction is signed, and again after, check that what it
 * spends is what the explorer said it was and that the fee really is the fee.
 *
 * The explorer's coin list gives a txid, an output number and a value. None
 * of that is taken on trust: the raw previous transaction is decoded, its
 * hash must be the txid, the output must exist, its script must pay the
 * expected address and its value must match. The fee is then recomputed from
 * those verified values and the signed bytes, in whole satoshis as bigint,
 * and compared to the fee the builder intended, to an absolute ceiling and
 * to the size the network will see. A transaction that fails any of this is
 * never broadcast. (Audit HME-NFC-008.)
 */
import { Transaction } from "bitcoinjs-lib";
import { TXC_MAX_FEE_RATE } from "./wallet";

/** The most any single card transaction may pay in fees: 0.01 TXC. */
export const MAX_CARD_FEE_SATS = 1_000_000n;
/** Larger than the biggest transfer the card code builds (100 legacy inputs). */
export const MAX_CARD_TX_VSIZE = 20_000;

export type VerifiedPrevout = {
  txid: string;
  vout: number;
  value: bigint;
  script: Uint8Array;
};

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (!/^(?:[0-9a-f]{2})+$/i.test(clean)) throw new Error("Invalid transaction hex");
  return new Uint8Array(clean.match(/../g)!.map((h) => parseInt(h, 16)));
}

const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Decode the previous transaction and check the coin against it. `expect`
 * names what the caller was told: the script the coin must pay and, when
 * known, its value in satoshis.
 */
export function verifyPrevout(
  txid: string,
  vout: number,
  rawHex: string,
  expect: { script: Uint8Array; value?: number | bigint },
): VerifiedPrevout {
  const tx = Transaction.fromBuffer(Buffer.from(hexToBytes(rawHex)));
  if (tx.getId() !== txid.toLowerCase())
    throw new Error("A coin's transaction data does not match its id, so nothing was signed.");
  const out = tx.outs[vout];
  if (!out) throw new Error("A coin's output was not found in its transaction, so nothing was signed.");
  if (!same(new Uint8Array(out.script), expect.script))
    throw new Error("A coin in this transfer does not belong to the sending address.");
  if (expect.value !== undefined && BigInt(expect.value) !== out.value)
    throw new Error("A coin's value does not match the network's record, so nothing was signed.");
  return { txid: txid.toLowerCase(), vout, value: out.value, script: new Uint8Array(out.script) };
}

/**
 * The fee a signed transaction actually pays: verified input values minus
 * outputs. Every input must be one of the verified coins, exactly once.
 */
export function actualFee(
  signedHex: string,
  prevouts: readonly VerifiedPrevout[],
): { feeSats: bigint; vsize: number; txid: string } {
  const tx = Transaction.fromBuffer(Buffer.from(hexToBytes(signedHex)));
  const byKey = new Map(prevouts.map((p) => [`${p.txid}:${p.vout}`, p]));
  if (byKey.size !== prevouts.length) throw new Error("The same coin was listed twice.");
  const seen = new Set<string>();
  let inSats = 0n;
  for (const i of tx.ins) {
    const key = `${Buffer.from(i.hash).reverse().toString("hex")}:${i.index}`;
    const p = byKey.get(key);
    if (!p || seen.has(key)) throw new Error("The signed transaction spends a coin that was not verified.");
    seen.add(key);
    inSats += p.value;
  }
  if (seen.size !== prevouts.length) throw new Error("The signed transaction left out a verified coin.");
  const outSats = tx.outs.reduce((s, o) => s + o.value, 0n);
  return { feeSats: inSats - outSats, vsize: tx.virtualSize(), txid: tx.getId() };
}

/** Refuse a fee that is not the one intended, or that is unreasonable by any measure. */
export function assertSaneFee(args: {
  feeSats: bigint;
  vsize: number;
  intendedFeeSats: number | bigint;
  maxFeeSats?: bigint;
  maxVsize?: number;
  /** Fee-rate ceiling in sats per vbyte; defaults to the TXC ceiling. */
  maxRate?: number;
}): void {
  const { feeSats, vsize } = args;
  if (feeSats < 0n) throw new Error("The transaction would create money; refusing to send it.");
  if (feeSats !== BigInt(args.intendedFeeSats))
    throw new Error("The signed fee is not the fee that was planned, so nothing was sent.");
  if (feeSats > (args.maxFeeSats ?? MAX_CARD_FEE_SATS))
    throw new Error("The network fee for this transfer is unusually high, so nothing was sent.");
  if (vsize > (args.maxVsize ?? MAX_CARD_TX_VSIZE))
    throw new Error("This transfer is larger than the card code allows, so nothing was sent.");
  if (vsize <= 0 || Number(feeSats) / vsize >= (args.maxRate ?? TXC_MAX_FEE_RATE))
    throw new Error("The network fee rate for this transfer is unusually high, so nothing was sent.");
}
