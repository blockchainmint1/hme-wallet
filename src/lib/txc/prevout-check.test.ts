// Nothing the explorer says about a coin is trusted: the raw previous
// transaction decides, and the fee is what the signed bytes really pay.
import { describe, expect, it } from "vitest";
import { payments, Psbt, Transaction } from "bitcoinjs-lib";
import * as ecc from "@bitcoinerlab/secp256k1";
import { TXC_NETWORK } from "@/lib/txc/network";
import { rootFromSeed } from "@/lib/txc/wallet";
import { actualFee, assertSaneFee, MAX_CARD_FEE_SATS, verifyPrevout } from "./prevout-check";

const root = rootFromSeed(new Uint8Array(32).fill(5));
const key = root.derive(0);
const addr = payments.p2pkh({ pubkey: key.publicKey, network: TXC_NETWORK }).address!;
const script = new Uint8Array(payments.p2pkh({ address: addr, network: TXC_NETWORK }).output!);
const other = payments.p2pkh({ pubkey: root.derive(1).publicKey, network: TXC_NETWORK }).address!;

function coin(value: number, owner = addr, salt = 1): Transaction {
  const tx = new Transaction();
  tx.addInput(new Uint8Array(32).fill(salt), 0);
  tx.addOutput(payments.p2pkh({ address: owner, network: TXC_NETWORK }).output!, BigInt(value));
  return tx;
}

function signed(prevs: Transaction[], outValue: number): string {
  const psbt = new Psbt({ network: TXC_NETWORK, maximumFeeRate: 10_000_000 });
  for (const p of prevs) psbt.addInput({ hash: p.getId(), index: 0, nonWitnessUtxo: Buffer.from(p.toHex(), "hex") });
  psbt.addOutput({ address: other, value: BigInt(outValue) });
  const priv = key.privateKey!;
  prevs.forEach((_, i) => psbt.signInput(i, { publicKey: key.publicKey, sign: (h: Uint8Array) => ecc.sign(h, priv) } as never));
  psbt.finalizeAllInputs();
  return psbt.extractTransaction().toHex();
}

describe("verifying a coin against its transaction", () => {
  const prev = coin(100_000);
  it("accepts a coin whose id, output, script and value all match", () => {
    const v = verifyPrevout(prev.getId(), 0, prev.toHex(), { script, value: 100_000 });
    expect(v.value).toBe(100_000n);
  });
  it("refuses a wrong id, a missing output, another address's script and an understated value", () => {
    expect(() => verifyPrevout("ab".repeat(32), 0, prev.toHex(), { script })).toThrow("does not match its id");
    expect(() => verifyPrevout(prev.getId(), 3, prev.toHex(), { script })).toThrow("not found");
    const foreign = coin(100_000, other, 2);
    expect(() => verifyPrevout(foreign.getId(), 0, foreign.toHex(), { script })).toThrow("does not belong");
    // The explorer says 90,000 but the transaction pays 100,000: the difference would be fee.
    expect(() => verifyPrevout(prev.getId(), 0, prev.toHex(), { script, value: 90_000 })).toThrow("value does not match");
  });
});

describe("the fee the signed bytes really pay", () => {
  const a = coin(100_000, addr, 1);
  const b = coin(50_000, addr, 2);
  const prevs = [a, b].map((p) => verifyPrevout(p.getId(), 0, p.toHex(), { script }));
  it("is inputs minus outputs from verified values", () => {
    const hex = signed([a, b], 140_000);
    const r = actualFee(hex, prevs);
    expect(r.feeSats).toBe(10_000n);
    expect(r.vsize).toBeGreaterThan(300);
    expect(() => assertSaneFee({ ...r, intendedFeeSats: 10_000 })).not.toThrow();
  });
  it("refuses a transaction that spends an unverified coin, leaves one out, or lists one twice", () => {
    const hex = signed([a, b], 140_000);
    expect(() => actualFee(hex, [prevs[0]!])).toThrow("not verified");
    expect(() => actualFee(signed([a], 90_000), prevs)).toThrow("left out");
    expect(() => actualFee(hex, [prevs[0]!, prevs[0]!, prevs[1]!])).toThrow("listed twice");
  });
  it("refuses a fee that differs from the plan, exceeds the ceiling, or is an absurd rate", () => {
    const r = actualFee(signed([a, b], 140_000), prevs);
    expect(() => assertSaneFee({ ...r, intendedFeeSats: 9_999 })).toThrow("not the fee that was planned");
    expect(() => assertSaneFee({ feeSats: MAX_CARD_FEE_SATS + 1n, vsize: 1000, intendedFeeSats: MAX_CARD_FEE_SATS + 1n })).toThrow("unusually high");
    expect(() => assertSaneFee({ feeSats: 900_000n, vsize: 100, intendedFeeSats: 900_000 })).toThrow("unusually high");
    expect(() => assertSaneFee({ feeSats: 1_000n, vsize: 30_000, intendedFeeSats: 1_000 })).toThrow("larger than");
    expect(() => assertSaneFee({ feeSats: -1n, vsize: 100, intendedFeeSats: -1 })).toThrow("create money");
  });
});
