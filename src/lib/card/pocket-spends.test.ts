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
  it("holds the coins a payment is about to spend from the moment it is reserved, and knows its change once the network took it", async () => {
    let now = 1_000_000;
    const store = memorySpendStore();
    const ledger = createPocketSpends(store, () => now, 60_000);
    const tx = spend(PREV, 0, [[other, 10_000], [pocket, 80_000]]);
    await ledger.reserve(pocket, tx.toHex());
    // Reserved but not yet accepted: the coin is held, the change is not yet ours to spend.
    let v = await ledger.view(pocket);
    expect(v.exclude).toEqual([`${PREV}:0`]);
    expect(v.known).toEqual([]);
    await ledger.submitted(tx.getId());
    v = await ledger.view(pocket);
    expect(v.known).toEqual([{ txid: tx.getId(), vout: 1, value: 80_000, hex: tx.toHex() }]);
    // A second payment spending the remembered change: it is excluded in turn.
    const tx2 = spend(tx.getId(), 1, [[other, 10_000], [pocket, 60_000]]);
    await ledger.reserve(pocket, tx2.toHex());
    await ledger.submitted(tx2.getId());
    const v2 = await ledger.view(pocket);
    expect(v2.exclude).toEqual([`${PREV}:0`, `${tx.getId()}:1`]);
    expect(v2.known.map((k) => k.value)).toEqual([60_000]);
    // Another process (a fresh ledger over the same store) sees the same thing.
    const elsewhere = createPocketSpends(store, () => now, 60_000);
    expect((await elsewhere.view(pocket)).exclude).toEqual(v2.exclude);
    // Accepted transactions are forgotten only after the keep window; age alone never releases a hold.
    now += 60_001;
    expect((await ledger.view(pocket)).exclude).toEqual(v2.exclude);
    now += 5 * 60_000;
    await ledger.reserve(pocket, spend("bb".repeat(32), 0, [[other, 1_000]]).toHex()); // reserve() purges old accepted rows
    expect((await ledger.view(pocket)).exclude).toEqual([`${"bb".repeat(32)}:0`]);
  });
  it("a store that cannot record the reservation makes reserve() fail, so nothing is submitted", async () => {
    const ledger = createPocketSpends({
      insert: async () => { throw new Error("db down"); },
      list: async () => [],
      setStatus: async () => undefined,
      purge: async () => undefined,
    });
    const tx = spend(PREV, 0, [[other, 10_000]]);
    await expect(ledger.reserve(pocket, tx.toHex())).rejects.toThrow("db down");
  });
  it("a hold the network never answered is released only when the network proves it absent with its coins unspent", async () => {
    let now = 1_000_000;
    const verdicts: Record<string, "sent" | "not-sent" | "unknown"> = {};
    const probed: string[] = [];
    const store = memorySpendStore();
    const ledger = createPocketSpends(store, () => now, 60_000, async (txid) => {
      probed.push(txid);
      return verdicts[txid] ?? "unknown";
    });
    const tx = spend(PREV, 0, [[other, 10_000], [pocket, 80_000]]);
    await ledger.reserve(pocket, tx.toHex());
    // Within the TTL nothing is asked of the network.
    await ledger.view(pocket);
    expect(probed).toEqual([]);
    now += 60_001;
    // Unknown: the hold stays.
    expect((await ledger.view(pocket)).exclude).toEqual([`${PREV}:0`]);
    expect(probed).toEqual([tx.getId()]);
    // Seen on the network after all: the hold becomes an accepted transaction, its change known.
    verdicts[tx.getId()] = "sent";
    const v = await ledger.view(pocket);
    expect(v.exclude).toEqual([`${PREV}:0`]);
    expect(v.known.map((k) => k.value)).toEqual([80_000]);
    expect(store.rows.find((r) => r.txid === tx.getId())?.status).toBe("sent");
    // A different hold, proven absent: released, and its coin is free again.
    const tx2 = spend("cc".repeat(32), 0, [[other, 5_000]]);
    await ledger.reserve(pocket, tx2.toHex());
    now += 60_001;
    verdicts[tx2.getId()] = "not-sent";
    expect((await ledger.view(pocket)).exclude).toEqual([`${PREV}:0`]);
    expect(store.rows.find((r) => r.txid === tx2.getId())?.status).toBe("rejected");
  });
  it("release() frees exactly one hold and leaves the others standing", async () => {
    const ledger = createPocketSpends(memorySpendStore());
    const a = spend(PREV, 0, [[other, 1_000]]);
    const b = spend("dd".repeat(32), 1, [[other, 1_000]]);
    await ledger.reserve(pocket, a.toHex());
    await ledger.reserve(pocket, b.toHex());
    await ledger.release(a.getId());
    expect((await ledger.view(pocket)).exclude).toEqual([`${"dd".repeat(32)}:1`]);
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
