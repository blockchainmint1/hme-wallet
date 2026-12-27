import { describe, expect, it } from "vitest";
import { payments, Transaction } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";
import { rootFromSeed } from "@/lib/txc/wallet";
import { p2pkhFromPriv } from "./card.server";
import { createPocketSpends, isCoinConflict, memorySpendStore, spendEffects } from "./pocket-spends.server";

const root = rootFromSeed(new Uint8Array(32).fill(7));
const pocket = p2pkhFromPriv(root.privateKey!);
const other = p2pkhFromPriv(root.derive(1).privateKey!);
const script = (a: string) => payments.p2pkh({ address: a, network: TXC_NETWORK }).output!;

function spend(prev: string, vout: number, outs: Array<[string, number]>): Transaction {
  const tx = new Transaction();
  tx.addInput(Buffer.from(prev, "hex").reverse(), vout);
  for (const [addr, value] of outs) tx.addOutput(script(addr), BigInt(value));
  return tx;
}
const PREV = "aa".repeat(32);

describe("what the service remembers about a pocket's coins", () => {
  it("decodes what a broadcast spent and what it gave back to the pocket", () => {
    const tx = spend(PREV, 0, [[other, 10_000], [pocket, 80_000]]);
    const e = spendEffects(pocket, tx.toHex());
    expect(e.spent).toEqual([`${PREV}:0`]);
    expect(e.made).toEqual([{ txid: tx.getId(), vout: 1, value: 80_000, hex: tx.toHex() }]);
  });
  it("excludes the coin a payment just spent and adds the change it made, across restarts, until the TTL", async () => {
    let now = 1_000_000;
    const store = memorySpendStore();
    const ledger = createPocketSpends(store, () => now, 60_000);
    const tx = spend(PREV, 0, [[other, 10_000], [pocket, 80_000]]);
    await ledger.note(pocket, tx.toHex());
    const v = await ledger.view(pocket);
    expect(v.exclude).toEqual([`${PREV}:0`]);
    expect(v.known).toEqual([{ txid: tx.getId(), vout: 1, value: 80_000, hex: tx.toHex() }]);
    // A second payment spending the remembered change: it is excluded in turn.
    const tx2 = spend(tx.getId(), 1, [[other, 10_000], [pocket, 60_000]]);
    await ledger.note(pocket, tx2.toHex());
    const v2 = await ledger.view(pocket);
    expect(v2.exclude).toEqual([`${PREV}:0`, `${tx.getId()}:1`]);
    expect(v2.known.map((k) => k.value)).toEqual([60_000]);
    // Another process (a fresh ledger over the same store) sees the same thing.
    const elsewhere = createPocketSpends(store, () => now, 60_000);
    expect((await elsewhere.view(pocket)).exclude).toEqual(v2.exclude);
    // Everything is forgotten after the TTL.
    now += 60_001;
    expect(await ledger.view(pocket)).toEqual({ exclude: [], known: [] });
  });
  it("a store that cannot record the spend makes note() fail", async () => {
    const ledger = createPocketSpends({
      insert: async () => { throw new Error("db down"); },
      list: async () => [],
      clear: async () => undefined,
    });
    const tx = spend(PREV, 0, [[other, 10_000]]);
    await expect(ledger.note(pocket, tx.toHex())).rejects.toThrow("db down");
  });
  it("runs one job at a time per address, in order, and other addresses in parallel", async () => {
    const ledger = createPocketSpends(memorySpendStore());
    const order: string[] = [];
    let release!: () => void;
    const first = ledger.run(pocket, async () => {
      await new Promise<void>((r) => (release = r));
      order.push("a1");
    });
    const second = ledger.run(pocket, async () => void order.push("a2"));
    const elsewhere = ledger.run(other, async () => void order.push("b1"));
    await elsewhere;
    expect(order).toEqual(["b1"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["b1", "a1", "a2"]);
  });
  it("a failed job does not block the next one", async () => {
    const ledger = createPocketSpends(memorySpendStore());
    await expect(ledger.run(pocket, async () => { throw new Error("nope"); })).rejects.toThrow("nope");
    await expect(ledger.run(pocket, async () => "ok")).resolves.toBe("ok");
  });
  it("recognises the node's coin conflicts", () => {
    expect(isCoinConflict(new Error("txn-mempool-conflict"))).toBe(true);
    expect(isCoinConflict(new Error("bad-txns-inputs-missingorspent"))).toBe(true);
    expect(isCoinConflict(new Error("min relay fee not met"))).toBe(false);
  });
});
