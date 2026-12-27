// Emptying and removing a card, run against a pretend pocket. The promise under
// test: a card is never shut down until its transfer is confirmed and its
// pocket reads empty, and no transfer is ever sent twice.
import { describe, expect, it } from "vitest";
import {
  beginRemoval,
  continueEmptying,
  devicePendingStore,
  forceRemove,
  keepCard,
  memoryPendingStore,
  MISSING_GRACE_MS,
  moveBack,
  reconcile,
  removedText,
  type Outcome,
  type PendingTransfer,
  type PocketCard,
  type RemovalDeps,
  type TransferState,
} from "./card-removal";
import type { SweepPlan } from "./pocket-sweep";

const card: PocketCard = { id: "card-1", index: 2, address: "Tpocket", enabled: true };
const TXID = "ab".repeat(32);

/** A pocket whose contents and network answers the test controls. */
function pocket(init: { tsd?: bigint; txc?: number; pending?: number } = {}) {
  const state = {
    tsd: init.tsd ?? 0n,
    txc: init.txc ?? 0,
    pending: init.pending ?? 0,
    coins: init.txc && init.txc > 0 ? 1 : 0,
    status: {} as Record<string, TransferState>,
    balanceFails: false,
    statusFails: false,
    broadcastFails: false,
    killFails: false,
    disabled: [] as string[],
    killed: [] as Array<{ id: string; sweep: boolean }>,
    broadcasts: [] as string[],
    now: 1_000_000,
    serviceTxid: null as string | null,
  };
  const deps: RemovalDeps = {
    balance: async () => {
      if (state.balanceFails) throw new Error("explorer down");
      return { tsdUnits: state.tsd, txcSats: state.txc, pendingTxs: state.pending };
    },
    build: async (_c, r): Promise<SweepPlan> => {
      if (r.txcSats < 20_000) return r.tsdUnits > 0n ? { kind: "needs-fee" } : { kind: "empty" };
      const batch = Math.min(state.coins, 100);
      return {
        kind: "built",
        built: {
          hex: "hex",
          txid: TXID,
          tsdUnits: r.tsdUnits,
          recipientSats: r.txcSats - 1_000,
          feeSats: 1_000,
          remainingInputs: state.coins - batch,
        },
      };
    },
    broadcast: async (hex) => {
      if (state.broadcastFails) throw new Error("The network refused the transfer");
      state.broadcasts.push(hex);
      // The transfer leaves the pocket at once (the explorer counts mempool
      // spends); it confirms when the test says so.
      state.status[TXID] = { state: "pending" };
      state.tsd = 0n;
      state.txc = 0;
      state.coins = 0;
      state.pending = 1;
      return TXID;
    },
    status: async (txid) => {
      if (state.statusFails) throw new Error("status down");
      return state.status[txid] ?? { state: "missing" };
    },
    disable: async (id) => void state.disabled.push(id),
    kill: async (id, sweep) => {
      if (state.killFails) throw new Error("service down");
      state.killed.push({ id, sweep });
      return { txid: sweep ? state.serviceTxid : undefined, note: sweep && !state.serviceTxid ? "pocket empty" : "" };
    },
    store: memoryPendingStore(),
    now: () => state.now,
  };
  /** The block arrives: the transfer confirms and the pocket is what's left. */
  const confirm = (left: { tsd?: bigint; txc?: number; coins?: number; omniValid?: boolean | null } = {}) => {
    state.status[TXID] = { state: "confirmed", omniValid: left.omniValid ?? null };
    state.tsd = left.tsd ?? 0n;
    state.txc = left.txc ?? 0;
    state.coins = left.coins ?? (state.txc > 0 ? 1 : 0);
    state.pending = 0;
  };
  return { deps, state, confirm };
}

const sent = (o: Outcome): PendingTransfer => {
  if (o.kind !== "sent") throw new Error(`expected a transfer to be sent, got ${o.kind}`);
  return o.transfer;
};

describe("Lost/Remove: the card leaves only when its funds are confirmed home", () => {
  it("turns the card off, sends everything, waits, then removes it", async () => {
    const p = pocket({ tsd: 25_00000000n, txc: 500_000 });
    const first = await beginRemoval(p.deps, card);
    expect(p.state.disabled).toEqual([card.id]);
    const t = sent(first);
    expect(t.tsdUnits).toBe("2500000000");
    expect(t.txcSats).toBe(499_000);
    expect(p.state.broadcasts).toHaveLength(1);
    // Nothing is removed while the transfer is in the mempool.
    expect((await reconcile(p.deps, card)).kind).toBe("waiting");
    expect(p.state.killed).toEqual([]);
    p.confirm();
    const done = await reconcile(p.deps, card);
    expect(done.kind).toBe("removed");
    expect(p.state.killed).toEqual([{ id: card.id, sweep: false }]);
    expect(p.deps.store.tracked()).toEqual([]);
  });
  it("does not turn off a card that is already off, and removes an empty card at once", async () => {
    const p = pocket();
    const out = await beginRemoval(p.deps, { ...card, enabled: false });
    expect(p.state.disabled).toEqual([]);
    expect(out.kind).toBe("removed");
    expect(p.state.broadcasts).toEqual([]);
  });
  it("stops completely if the card cannot be turned off", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.disable = async () => { throw new Error("service down"); };
    await expect(beginRemoval(p.deps, card)).rejects.toThrow("service down");
    expect(p.state.broadcasts).toEqual([]);
    expect(p.deps.store.removing(card.id)).toBe(false);
  });
  it("does not call a pocket empty while something is still confirming into it", async () => {
    const p = pocket({ pending: 1 });
    expect((await beginRemoval(p.deps, card)).kind).toBe("busy");
    expect(p.state.killed).toEqual([]);
    p.state.pending = 0;
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("keeps the card when its balance can't be read", async () => {
    const p = pocket({ txc: 500_000 });
    p.state.balanceFails = true;
    const out = await beginRemoval(p.deps, card);
    expect(out.kind).toBe("unknown");
    expect(p.state.killed).toEqual([]);
    expect(p.deps.store.removing(card.id)).toBe(true);
  });
  it("keeps the card when the network refuses the transfer, and finishes on a later try", async () => {
    const p = pocket({ txc: 500_000 });
    p.state.broadcastFails = true;
    await expect(beginRemoval(p.deps, card)).rejects.toThrow("refused");
    expect(p.deps.store.removing(card.id)).toBe(true);
    expect((await reconcile(p.deps, card)).kind).toBe("holding");
    p.state.broadcastFails = false;
    sent(await continueEmptying(p.deps, card));
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("retries the final step when shutting the card down fails", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    p.confirm();
    p.state.killFails = true;
    const out = await reconcile(p.deps, card);
    expect(out.kind).toBe("remove-failed");
    expect(p.deps.store.get(card.id)).not.toBeNull();
    p.state.killFails = false;
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("keeps the card visible when the transfer's status can't be checked", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    p.state.statusFails = true;
    expect((await reconcile(p.deps, card)).kind).toBe("unknown");
    expect(p.state.killed).toEqual([]);
  });
});

describe("a pending transfer is never duplicated", () => {
  it("refuses to send again while the first is on its way or can't be checked", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await moveBack(p.deps, card));
    expect((await moveBack(p.deps, card)).kind).toBe("waiting");
    expect((await continueEmptying(p.deps, card)).kind).toBe("waiting");
    p.state.statusFails = true;
    expect((await continueEmptying(p.deps, card)).kind).toBe("unknown");
    expect(p.state.broadcasts).toHaveLength(1);
  });
  it("waits out a transfer the network has not listed yet, then offers to send again", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    delete p.state.status[TXID]; // the explorer never saw it
    expect((await reconcile(p.deps, card)).kind).toBe("waiting");
    p.state.now += MISSING_GRACE_MS;
    const out = await reconcile(p.deps, card);
    expect(out.kind).toBe("not-found");
    expect(p.state.killed).toEqual([]);
    // "Send again" spends the same coins: a dropped transfer leaves them in the pocket.
    p.state.txc = 500_000;
    p.state.coins = 1;
    p.state.pending = 0;
    sent(await continueEmptying(p.deps, card));
    expect(p.state.broadcasts).toHaveLength(2);
  });
});

describe("reopening the wallet picks the removal up again", () => {
  it("finishes from the record kept on the device", async () => {
    const p = pocket({ txc: 500_000 });
    const storage = new Map<string, string>();
    const kv = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) };
    p.deps.store = devicePendingStore("Towner", kv);
    sent(await beginRemoval(p.deps, card));
    expect(storage.size).toBe(1);
    // A fresh page with a fresh store object, same device.
    p.deps.store = devicePendingStore("Towner", kv);
    expect(p.deps.store.removing(card.id)).toBe(true);
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
    expect(storage.size).toBe(0);
  });
  it("keeps wallets apart and ignores damaged records", () => {
    const storage = new Map<string, string>();
    const kv = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) };
    const a = devicePendingStore("Ta", kv);
    a.setRemoving("x", true);
    expect(devicePendingStore("Tb", kv).tracked()).toEqual([]);
    storage.set("hme:card-removal:v1:Tc", "{not json");
    expect(devicePendingStore("Tc", kv).tracked()).toEqual([]);
    storage.set("hme:card-removal:v1:Td", JSON.stringify({ transfers: { y: { cardId: "y", txid: "short" } } }));
    expect(devicePendingStore("Td", kv).get("y")).toBeNull();
  });
  it("works without any storage at all: nothing is remembered, nothing is removed by mistake", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.store = devicePendingStore("Towner", null);
    sent(await beginRemoval(p.deps, card));
    // With no record, a later look sees a pocket mid-confirmation: busy, not removed.
    expect((await beginRemoval(p.deps, { ...card, enabled: false })).kind).toBe("busy");
    expect(p.state.killed).toEqual([]);
  });
});

describe("pockets with more coins than one transfer carries", () => {
  it("removes only after the last batch", async () => {
    const p = pocket({ txc: 1_000_000 });
    p.state.coins = 150;
    const t = sent(await beginRemoval(p.deps, card));
    expect(t.moreCoins).toBe(true);
    p.confirm({ txc: 300_000, coins: 50 });
    const more = await reconcile(p.deps, card);
    expect(more.kind).toBe("more-coins");
    sent(await continueEmptying(p.deps, card));
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
    expect(p.state.broadcasts).toHaveLength(2);
  });
});

describe("when the TSD does not arrive", () => {
  it("the token layer refuses it: the card stays, asks for a fee, and finishes after a top-up", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    // TXC moved, TSD refused and still in the pocket with no fee money.
    p.confirm({ tsd: 10_00000000n, txc: 0, omniValid: false });
    const out = await reconcile(p.deps, card);
    expect(out.kind).toBe("needs-fee");
    expect(p.state.killed).toEqual([]);
    p.state.txc = 1_000_000; p.state.coins = 1;
    const again = await reconcile(p.deps, card);
    expect(again.kind).toBe("tsd-left");
    expect((again as Extract<Outcome, { kind: "tsd-left" }>).rejected).toBe(true);
    sent(await continueEmptying(p.deps, card));
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("a pocket with TSD and no TXC at all asks for a fee before anything is sent", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 0 });
    const out = await beginRemoval(p.deps, card);
    expect(out.kind).toBe("needs-fee");
    expect(p.state.broadcasts).toEqual([]);
    expect(p.state.killed).toEqual([]);
  });
});

describe("Move back, keeping a card, and the override", () => {
  it("Move back sends everything and never touches the card itself", async () => {
    const p = pocket({ tsd: 5_00000000n, txc: 500_000 });
    sent(await moveBack(p.deps, card));
    expect(p.state.disabled).toEqual([]);
    p.confirm();
    const done = await reconcile(p.deps, card);
    expect(done.kind).toBe("done");
    expect(p.state.killed).toEqual([]);
    expect(p.deps.store.tracked()).toEqual([]);
  });
  it("Move back on an empty pocket says so", async () => {
    const p = pocket();
    expect((await moveBack(p.deps, card)).kind).toBe("nothing");
  });
  it("Lost/Remove during a Move back adopts the transfer already on its way", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await moveBack(p.deps, card));
    expect((await beginRemoval(p.deps, card)).kind).toBe("waiting");
    expect(p.state.broadcasts).toHaveLength(1);
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("Keep card: the funds still come home, the card is not removed", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    keepCard(p.deps, card);
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("done");
    expect(p.state.killed).toEqual([]);
  });
  it("Remove anyway shuts the card down whatever it holds, asking the service to sweep what it can", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 0 });
    expect((await beginRemoval(p.deps, card)).kind).toBe("needs-fee");
    p.state.serviceTxid = "cd".repeat(32);
    const out = await forceRemove(p.deps, { ...card, enabled: false });
    expect(out.kind).toBe("removed");
    expect(p.state.killed).toEqual([{ id: card.id, sweep: true }]);
    expect(removedText("Blue", out as Extract<Outcome, { kind: "removed" }>)).toContain("card service sent what was left");
    expect(p.deps.store.tracked()).toEqual([]);
  });
});

describe("Lost/Remove pressed again while a transfer is on record", () => {
  it("no number of presses removes it while the transfer is unaccounted for", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    delete p.state.status[TXID];
    p.state.now += MISSING_GRACE_MS;
    p.state.txc = 0; p.state.coins = 0; p.state.pending = 0; // explorer shows an empty pocket, but the transfer is nowhere
    for (let i = 0; i < 3; i++) expect((await beginRemoval(p.deps, { ...card, enabled: false })).kind).toBe("not-found");
    expect(p.state.killed).toEqual([]);
    // Once the network does list it confirmed, either button finishes.
    p.confirm();
    expect((await beginRemoval(p.deps, { ...card, enabled: false })).kind).toBe("removed");
  });
});
