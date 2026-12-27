// The on-device transfer that empties a card pocket, built and signed with a
// synthetic key against made-up coins. Checks the promise the removal rules
// rely on: every coin is the pocket's, the wallet gets everything but the fee,
// the TSD rides along as an Omni simple send, and big pockets go in batches.
import { describe, expect, it } from "vitest";
import { payments, Transaction } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";
import { rootFromSeed } from "@/lib/txc/wallet";
import { TSD_PROPERTY_ID } from "@/lib/cashout/tsd";
import { buildSimpleSendPayload } from "@/lib/txc/tokens";
import { cardPocket, cardPocketNode } from "./client";
import { buildPocketSweep, MAX_SWEEP_INPUTS, type PocketCoin } from "./pocket-sweep";

const seed = new Uint8Array(64).fill(9);
const node = cardPocketNode(seed, 3);
const from = cardPocket(seed, 3).address;
const to = payments.p2pkh({ pubkey: rootFromSeed(seed).derive(5).publicKey, network: TXC_NETWORK }).address!;
const script = (a: string) => payments.p2pkh({ address: a, network: TXC_NETWORK }).output!;

/** `n` coins of `value` sats each paid to `owner`, one per transaction. */
function coins(n: number, value: number, owner = from) {
  const list: PocketCoin[] = [];
  const txHex: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    const tx = new Transaction();
    tx.addInput(new Uint8Array(32).fill(i + 1), 0);
    tx.addOutput(script(owner), BigInt(value));
    list.push({ txid: tx.getId(), vout: 0, value });
    txHex[tx.getId()] = tx.toHex();
  }
  return { list, txHex };
}

const built = (plan: ReturnType<typeof buildPocketSweep>) => {
  if (plan.kind !== "built") throw new Error(`expected a built transfer, got ${plan.kind}`);
  return plan.built;
};

describe("moving a pocket home", () => {
  it("TXC only: one output to the wallet for everything but the fee, at or above 1 sat/vB", () => {
    const { list, txHex } = coins(3, 500_000);
    const b = built(buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: list, txHex, feeRate: 1 }));
    const tx = Transaction.fromHex(b.hex);
    expect(tx.ins).toHaveLength(3);
    expect(tx.outs).toHaveLength(1);
    expect(Buffer.from(tx.outs[0]!.script)).toEqual(Buffer.from(script(to)));
    expect(Number(tx.outs[0]!.value)).toBe(b.recipientSats);
    expect(b.recipientSats + b.feeSats).toBe(1_500_000);
    expect(b.feeSats).toBeGreaterThanOrEqual(tx.virtualSize());
    expect(b.feeSats).toBeLessThanOrEqual(tx.virtualSize() + 3 * 2 + 1);
    expect(b.tsdUnits).toBe(0n);
    expect(b.remainingInputs).toBe(0);
    expect(b.txid).toBe(tx.getId());
  });
  it("with TSD: the Omni payload comes first and the wallet is the reference output", () => {
    const { list, txHex } = coins(1, 200_000);
    const b = built(buildPocketSweep({ node, from, to, tsdUnits: 12_345_678n, coins: list, txHex, feeRate: 2 }));
    const tx = Transaction.fromHex(b.hex);
    expect(tx.outs).toHaveLength(2);
    expect(Number(tx.outs[0]!.value)).toBe(0);
    const payload = buildSimpleSendPayload(TSD_PROPERTY_ID, 12_345_678n);
    expect(Buffer.from(tx.outs[0]!.script).toString("hex")).toContain(Buffer.from(payload).toString("hex"));
    expect(Buffer.from(tx.outs[1]!.script)).toEqual(Buffer.from(script(to)));
    expect(b.tsdUnits).toBe(12_345_678n);
  });
  it("TSD can only go to a T… address", () => {
    const { list, txHex } = coins(1, 200_000);
    expect(() =>
      buildPocketSweep({ node, from, to: "txc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", tsdUnits: 1n, coins: list, txHex, feeRate: 1 }),
    ).toThrow("T… address");
  });
  it("a pocket with more coins than one transfer carries goes in batches, biggest first", () => {
    const { list, txHex } = coins(MAX_SWEEP_INPUTS + 7, 100_000);
    const b = built(buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: list, txHex, feeRate: 1 }));
    expect(Transaction.fromHex(b.hex).ins).toHaveLength(MAX_SWEEP_INPUTS);
    expect(b.remainingInputs).toBe(7);
  });
  it("nothing to move: no coins is empty; coins too small to pay their own fee are reported as dust, not empty", () => {
    expect(buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: [], txHex: {}, feeRate: 1 })).toEqual({ kind: "empty", coins: 0, totalSats: 0 });
    const { list, txHex } = coins(1, 10_100);
    expect(buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: list, txHex, feeRate: 1 })).toEqual({ kind: "empty", coins: 1, totalSats: 10_100 });
  });
  it("TSD without fee money is stuck, not empty", () => {
    expect(buildPocketSweep({ node, from, to, tsdUnits: 5n, coins: [], txHex: {}, feeRate: 1 })).toEqual({ kind: "needs-fee", coins: 0, totalSats: 0 });
    const { list, txHex } = coins(1, 10_100);
    expect(buildPocketSweep({ node, from, to, tsdUnits: 5n, coins: list, txHex, feeRate: 1 })).toEqual({ kind: "needs-fee", coins: 1, totalSats: 10_100 });
  });
  it("refuses a coin that is not the pocket's own", () => {
    const { list, txHex } = coins(1, 500_000, to);
    expect(() => buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: list, txHex, feeRate: 1 })).toThrow("does not belong");
  });
  it("refuses a coin whose explorer value, id or output disagrees with its transaction, and a coin listed twice", () => {
    const { list, txHex } = coins(2, 500_000);
    const understated = [{ ...list[0]!, value: 400_000 }, list[1]!];
    expect(() => buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: understated, txHex, feeRate: 1 })).toThrow("value does not match");
    const wrongId = [{ ...list[0]!, txid: "cd".repeat(32) }, list[1]!];
    const hexes = { ...txHex, ["cd".repeat(32)]: txHex[list[0]!.txid]! };
    expect(() => buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: wrongId, txHex: hexes, feeRate: 1 })).toThrow("does not match its id");
    const wrongVout = [{ ...list[0]!, vout: 4 }, list[1]!];
    expect(() => buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: wrongVout, txHex, feeRate: 1 })).toThrow("not found");
    expect(() => buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: [list[0]!, list[0]!], txHex, feeRate: 1 })).toThrow("listed twice");
  });
  it("names the coins it spends and the address it pays", () => {
    const { list, txHex } = coins(2, 300_000);
    const b = built(buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: list, txHex, feeRate: 1 }));
    expect(b.inputs.sort()).toEqual(list.map((c) => `${c.txid}:${c.vout}`).sort());
    expect(b.to).toBe(to);
  });
  it("the largest batch stays under the size and fee ceilings at a normal rate", () => {
    const { list, txHex } = coins(MAX_SWEEP_INPUTS, 100_000);
    const b = built(buildPocketSweep({ node, from, to, tsdUnits: 1n, coins: list, txHex, feeRate: 10 }));
    expect(Transaction.fromHex(b.hex).virtualSize()).toBeLessThan(20_000);
    expect(b.feeSats).toBeLessThan(1_000_000);
  });
  it("refuses an absurd fee rate rather than sign it", () => {
    const { list, txHex } = coins(1, 50_000_000);
    expect(() => buildPocketSweep({ node, from, to, tsdUnits: 0n, coins: list, txHex, feeRate: 6_000 })).toThrow("unusually high");
  });
});
