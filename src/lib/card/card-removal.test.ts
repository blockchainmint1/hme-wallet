// Emptying and removing a card, run against a pretend pocket. The promise under
// test: a card is never shut down until its transfer is confirmed, any TSD it
// carried is confirmed by the token layer, and its pocket reads empty; no
// transfer is ever sent twice; and what was attempted is on record before it
// leaves the device.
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
  type TsdVerdict,
} from "./card-removal";
import type { BuiltSweep, SweepPlan } from "./pocket-sweep";

const card: PocketCard = { id: "card-1", index: 2, address: "Tpocket", enabled: true };
const TXID = "ab".repeat(32);
const HEX = "00ab";
const HEX2 = "00cd";
const INPUTS = ["11".repeat(32) + ":0"];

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
    broadcastRejects: false,
    killFails: false,
    killUncertain: false,
    reserved: 0n,
    signed: 0,
    planned: 0,
    unlocked: [] as string[],
    inFlight: 0,
    inFlightFails: false,
    approve: true,
    approvals: 0,
    sessionLost: false,
    spent: false,
    disabled: [] as string[],
    killed: [] as Array<{ id: string; sweep: boolean; address: string }>,
    broadcasts: [] as string[],
    now: 1_000_000,
    serviceTxid: null as string | null,
  };
  const deps: RemovalDeps = {
    balance: async () => {
      if (state.balanceFails) throw new Error("explorer down");
      return { tsdUnits: state.tsd, tsdReservedUnits: state.reserved, txcSats: state.txc, pendingTxs: state.pending };
    },
    inFlight: async () => {
      if (state.inFlightFails) throw new Error("service down");
      return state.inFlight;
    },
    plan: async (_c, r): Promise<SweepPlan> => {
      state.planned++;
      if (r.txcSats < 20_000)
        return r.tsdUnits > 0n
          ? { kind: "needs-fee", coins: state.coins, totalSats: state.txc }
          : { kind: "empty", coins: state.coins, totalSats: state.txc };
      const batch = Math.min(state.coins, 100);
      return {
        kind: "planned",
        plan: { inputs: INPUTS, to: "Twallet", tsdUnits: r.tsdUnits, recipientSats: r.txcSats - 1_000, feeSats: 1_000, remainingInputs: state.coins - batch, totalSats: state.txc },
      };
    },
    sign: async (_c, r): Promise<BuiltSweep> => {
      state.signed++;
      const batch = Math.min(state.coins, 100);
      return {
        hex: HEX,
        txid: TXID,
        inputs: INPUTS,
        to: "Twallet",
        tsdUnits: r.tsdUnits,
        recipientSats: r.txcSats - 1_000,
        feeSats: 1_000,
        remainingInputs: state.coins - batch,
      };
    },
    approve: async () => {
      state.approvals++;
      return state.approve;
    },
    broadcast: async (hex) => {
      if (state.broadcastRejects) throw Object.assign(new Error("min relay fee not met"), { name: "TxcBroadcastRejectedError" });
      if (state.broadcastFails) throw new Error("The network did not answer");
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
    status: async (t) => {
      if (state.statusFails) throw new Error("status down");
      return state.status[t.txid] ?? { state: "missing" };
    },
    outspent: async (inputs) => inputs.map(() => (state.spent ? "spent" : "unspent")),
    lock: async (id) => {
      state.disabled.push(id);
      return { inFlight: state.inFlight };
    },
    unlock: async (id) => void state.unlocked.push(id),
    kill: async (c, sweep) => {
      if (state.killFails) throw new Error("service down");
      state.killed.push({ id: c.id, sweep, address: c.address });
      if (state.killUncertain) return { killed: false, txid: "ef".repeat(32), note: "not confirmed" };
      return { killed: true, txid: sweep ? state.serviceTxid : undefined, note: sweep && !state.serviceTxid ? "pocket empty" : "" };
    },
    assertSession: () => {
      if (state.sessionLost) throw new Error("The wallet changed");
    },
    store: memoryPendingStore(),
    now: () => state.now,
  };
  /** The block arrives: the transfer confirms and the pocket is what's left. */
  const confirm = (left: { tsd?: bigint; txc?: number; coins?: number; verdict?: TsdVerdict } = {}) => {
    state.status[TXID] = { state: "confirmed", tsd: left.verdict ?? { kind: "settled" } };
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
  it("turns the card off, asks the owner, sends everything, waits, then removes it", async () => {
    const p = pocket({ tsd: 25_00000000n, txc: 500_000 });
    const first = await beginRemoval(p.deps, card);
    expect(p.state.disabled).toEqual([card.id]);
    expect(p.state.approvals).toBe(1);
    const t = sent(first);
    expect(t.tsdUnits).toBe("2500000000");
    expect(t.txcSats).toBe(499_000);
    expect(t.inputs).toEqual(INPUTS);
    expect(t.to).toBe("Twallet");
    expect(t.state).toBe("sent");
    expect(p.state.broadcasts).toHaveLength(1);
    // Nothing is removed while the transfer is in the mempool.
    expect((await reconcile(p.deps, card)).kind).toBe("waiting");
    expect(p.state.killed).toEqual([]);
    p.confirm();
    const done = await reconcile(p.deps, card);
    expect(done.kind).toBe("removed");
    expect(p.state.killed).toEqual([{ id: card.id, sweep: false, address: card.address }]);
    expect(p.deps.store.tracked()).toEqual([]);
  });
  it("always takes the service's removal lock, even for a card this page thinks is off, and removes an empty card at once", async () => {
    const p = pocket();
    const out = await beginRemoval(p.deps, { ...card, enabled: false });
    expect(p.state.disabled).toEqual([card.id]);
    expect(out.kind).toBe("removed");
    expect(p.state.broadcasts).toEqual([]);
  });
  it("stops completely if the card cannot be locked for removal", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.lock = async () => { throw new Error("service down"); };
    await expect(beginRemoval(p.deps, card)).rejects.toThrow("service down");
    expect(p.state.broadcasts).toEqual([]);
    expect(p.deps.store.removing(card.id)).toBe(false);
  });
  it("when the owner does not pass the check, nothing is signed; the card is off and still removable later", async () => {
    const p = pocket({ txc: 500_000 });
    p.state.approve = false;
    const out = await beginRemoval(p.deps, card);
    expect(out.kind).toBe("not-approved");
    expect(p.state.disabled).toEqual([card.id]);
    expect(p.state.signed).toBe(0);
    expect(p.state.planned).toBe(1);
    expect(p.state.broadcasts).toEqual([]);
    expect(p.deps.store.get(card.id)).toBeNull();
    expect(p.deps.store.removing(card.id)).toBe(true);
    p.state.approve = true;
    sent(await continueEmptying(p.deps, card));
  });
  it("does not call a pocket empty while something is still confirming into it", async () => {
    const p = pocket({ pending: 1 });
    expect((await beginRemoval(p.deps, card)).kind).toBe("busy");
    expect(p.state.killed).toEqual([]);
    p.state.pending = 0;
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("waits while the card service is mid-tap, before and after the card is off", async () => {
    const p = pocket({ txc: 500_000 });
    p.state.inFlight = 1;
    const out = await beginRemoval(p.deps, card);
    expect(out.kind).toBe("busy");
    expect(p.state.disabled).toEqual([card.id]);
    expect(p.state.broadcasts).toEqual([]);
    expect((await continueEmptying(p.deps, card)).kind).toBe("busy");
    p.state.inFlight = 0;
    sent(await continueEmptying(p.deps, card));
    // And a tap claimed while a transfer is out blocks the final step too.
    p.confirm();
    p.state.inFlight = 1;
    expect((await reconcile(p.deps, card)).kind).toBe("busy");
    expect(p.state.killed).toEqual([]);
    p.state.inFlight = 0;
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("keeps the card when its balance, the service or the coin list can't be read", async () => {
    const p = pocket({ txc: 500_000 });
    p.state.balanceFails = true;
    expect((await beginRemoval(p.deps, card)).kind).toBe("unknown");
    p.state.balanceFails = false;
    p.state.inFlightFails = true;
    expect((await continueEmptying(p.deps, card)).kind).toBe("unknown");
    expect(p.state.killed).toEqual([]);
    expect(p.deps.store.removing(card.id)).toBe(true);
  });
  it("treats a nonsensical balance as unreadable", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.balance = async () => ({ tsdUnits: -1n, tsdReservedUnits: 0n, txcSats: 5, pendingTxs: 0 });
    expect((await beginRemoval(p.deps, card)).kind).toBe("unknown");
    p.deps.balance = async () => ({ tsdUnits: 0n, tsdReservedUnits: 0n, txcSats: Number.NaN, pendingTxs: 0 });
    expect((await continueEmptying(p.deps, card)).kind).toBe("unknown");
    p.deps.balance = async () => ({ tsdUnits: 0n, tsdReservedUnits: 0n, txcSats: 0, pendingTxs: -1 });
    expect((await continueEmptying(p.deps, card)).kind).toBe("unknown");
    p.deps.balance = async () => ({ tsdUnits: 0n, tsdReservedUnits: null, txcSats: 0, pendingTxs: 0 });
    expect((await continueEmptying(p.deps, card)).kind).toBe("unknown");
    expect(p.state.killed).toEqual([]);
  });
  it("never calls a pocket empty when the balance and the coin list disagree", async () => {
    const p = pocket();
    // Balance says nothing, the coin list has a coin.
    p.state.coins = 1;
    const out = await beginRemoval(p.deps, card);
    expect(out.kind).toBe("unknown");
    expect(p.state.killed).toEqual([]);
    // Balance shows TXC, the coin list is empty.
    p.state.coins = 0;
    p.state.txc = 5_000;
    expect((await continueEmptying(p.deps, card)).kind).toBe("unknown");
    expect(p.state.killed).toEqual([]);
  });
  it("reports dust rather than calling the pocket empty, and leaves the decision to the owner", async () => {
    const p = pocket({ txc: 5_000 }); // one coin, cannot pay its own fee
    const out = await beginRemoval(p.deps, card);
    expect(out.kind).toBe("dust");
    expect(p.state.killed).toEqual([]);
    expect(p.state.broadcasts).toEqual([]);
    expect((await reconcile(p.deps, card)).kind).toBe("dust");
    const forced = await forceRemove(p.deps, { ...card, enabled: false });
    expect(forced.kind).toBe("removed");
    expect(p.state.killed).toEqual([{ id: card.id, sweep: true, address: card.address }]);
  });
  it("keeps the card when the network refuses the transfer, and finishes on a later try", async () => {
    const p = pocket({ txc: 500_000 });
    p.state.broadcastRejects = true;
    await expect(beginRemoval(p.deps, card)).rejects.toThrow("min relay fee");
    // A definite refusal leaves nothing open to account for; the attempt stays on record as refused.
    expect(p.deps.store.get(card.id)).toBeNull();
    expect(p.deps.store.list(card.id).map((t) => t.state)).toEqual(["rejected"]);
    expect(p.deps.store.removing(card.id)).toBe(true);
    expect((await reconcile(p.deps, card)).kind).toBe("holding");
    p.state.broadcastRejects = false;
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
    expect(p.deps.store.list(card.id)).toHaveLength(1);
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

describe("the record exists before anything leaves the device", () => {
  it("a lost reply keeps the transfer on record as submitting, and a later look finds it", async () => {
    const p = pocket({ txc: 500_000 });
    p.state.broadcastFails = true;
    await expect(beginRemoval(p.deps, card)).rejects.toThrow("did not answer");
    const rec = p.deps.store.get(card.id);
    expect(rec?.state).toBe("submitting");
    expect(rec?.txid).toBe(TXID);
    expect(rec?.inputs).toEqual(INPUTS);
    // Nothing else is sent while that record is unresolved.
    expect((await continueEmptying(p.deps, card)).kind).toBe("waiting");
    expect(p.state.broadcasts).toEqual([]);
    // The network had it after all.
    p.state.status[TXID] = { state: "confirmed", tsd: { kind: "none" } };
    p.state.txc = 0;
    p.state.coins = 0;
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("a record that cannot be saved means nothing is sent", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.store.set = () => { throw new Error("storage full"); };
    await expect(moveBack(p.deps, card)).rejects.toThrow("storage full");
    expect(p.state.broadcasts).toEqual([]);
  });
  it("a different id from the network keeps the record and stops", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.broadcast = async () => "cd".repeat(32);
    await expect(moveBack(p.deps, card)).rejects.toThrow("different transaction id");
    expect(p.deps.store.get(card.id)?.txid).toBe(TXID);
  });
  it("a wallet or profile change under a running action stops it before signing and before removal", async () => {
    const p = pocket({ txc: 500_000 });
    p.state.sessionLost = true;
    await expect(moveBack(p.deps, card)).rejects.toThrow("wallet changed");
    expect(p.state.broadcasts).toEqual([]);
    expect(p.state.signed).toBe(0);
    expect(p.deps.store.get(card.id)).toBeNull();
    const q = pocket();
    q.state.sessionLost = true;
    await expect(forceRemove(q.deps, { ...card, enabled: false })).rejects.toThrow("wallet changed");
    expect(q.state.killed).toEqual([]);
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
  it("waits out a transfer the network has not listed yet, then offers to send again only if its coins are unspent", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    delete p.state.status[TXID]; // the explorer never saw it
    expect((await reconcile(p.deps, card)).kind).toBe("waiting");
    p.state.now += MISSING_GRACE_MS;
    const out = await reconcile(p.deps, card);
    expect(out.kind).toBe("not-found");
    expect(p.state.killed).toEqual([]);
    // Its coins were spent by something else: never send, never remove.
    p.state.spent = true;
    expect((await reconcile(p.deps, card)).kind).toBe("unknown");
    expect((await continueEmptying(p.deps, card)).kind).toBe("unknown");
    expect(p.state.broadcasts).toHaveLength(1);
    // Unspent: "Send again" submits exactly the same bytes, without signing anything new.
    p.state.spent = false;
    p.state.txc = 500_000;
    p.state.coins = 1;
    p.state.pending = 0;
    const signedBefore = p.state.signed;
    const again = sent(await continueEmptying(p.deps, card));
    expect(again.txid).toBe(TXID);
    expect(p.state.signed).toBe(signedBefore);
    expect(p.state.broadcasts).toEqual([HEX, HEX]);
    expect(p.deps.store.list(card.id)).toHaveLength(1);
  });
});

describe("reopening the wallet picks the removal up again", () => {
  const kv = () => {
    const storage = new Map<string, string>();
    return {
      storage,
      api: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      },
    };
  };
  it("finishes from the record kept on the device", async () => {
    const p = pocket({ txc: 500_000 });
    const { storage, api } = kv();
    p.deps.store = devicePendingStore("Towner", api);
    sent(await beginRemoval(p.deps, card));
    expect(storage.size).toBe(1);
    // A fresh page with a fresh store object, same device.
    p.deps.store = devicePendingStore("Towner", api);
    expect(p.deps.store.removing(card.id)).toBe(true);
    expect(p.deps.store.get(card.id)?.inputs).toEqual(INPUTS);
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
    expect(storage.size).toBe(0);
  });
  it("keeps wallets apart, keeps records of the wrong shape as damaged and refuses to act on that card, and refuses unreadable journals", () => {
    const { storage, api } = kv();
    const a = devicePendingStore("Ta", api);
    a.setRemoving("x", true);
    expect(devicePendingStore("Tb", api).tracked()).toEqual([]);
    // A malformed entry is never skipped: the card is tracked, and nothing can be sent or removed for it.
    storage.set("hme:card-removal:v3:Td", JSON.stringify({ v: 3, transfers: { y: [{ cardId: "y", txid: "short" }] }, removing: ["y"], damaged: {} }));
    const d = devicePendingStore("Td", api);
    expect(d.tracked()).toEqual(["y"]);
    expect(() => d.get("y")).toThrow("damaged");
    expect(() => d.removing("y")).toThrow("damaged");
    expect(() => d.setRemoving("y", false)).toThrow("damaged");
    expect(() => d.forget("y")).toThrow("damaged");
    // Other cards of the same wallet are unaffected.
    expect(d.get("z")).toBeNull();
    storage.set("hme:card-removal:v3:Tc", "{not json");
    expect(() => devicePendingStore("Tc", api).tracked()).toThrow("damaged");
  });
  it("carries journals from earlier builds over in full, then removes them; a damaged old entry blocks that card", async () => {
    const { storage, api } = kv();
    const old: PendingTransfer = { cardId: card.id, index: 2, txid: TXID, inputs: INPUTS, to: "Twallet", tsdUnits: "0", txcSats: 499_000, feeSats: 1_000, moreCoins: false, state: "sent", at: 1 };
    storage.set("hme:card-removal:v1:Towner", JSON.stringify({ transfers: { [card.id]: old }, removing: [card.id] }));
    storage.set("hme:card-removal:v2:Towner", JSON.stringify({ transfers: { other: { cardId: "other", txid: "bad" } }, removing: [] }));
    const store = devicePendingStore("Towner", api);
    expect(store.get(card.id)?.txid).toBe(TXID);
    expect(store.removing(card.id)).toBe(true);
    expect(storage.has("hme:card-removal:v1:Towner")).toBe(false);
    expect(storage.has("hme:card-removal:v2:Towner")).toBe(false);
    expect(store.tracked().sort()).toEqual([card.id, "other"].sort());
    expect(() => store.get("other")).toThrow("damaged");
    // The carried-over transfer drives the removal to its end like any other.
    const p = pocket();
    p.deps.store = store;
    p.state.status[TXID] = { state: "confirmed", tsd: { kind: "none" } };
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
    // A removed card with a damaged record elsewhere in the journal: still kept.
    expect(JSON.parse(storage.get("hme:card-removal:v3:Towner")!).damaged.other).toHaveLength(1);
  });
  it("storage that fails to write, or does not keep what was written, blocks the send", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.store = devicePendingStore("Towner", {
      getItem: () => null,
      setItem: () => { throw new Error("QuotaExceededError"); },
      removeItem: () => undefined,
    });
    await expect(beginRemoval(p.deps, card)).rejects.toThrow("storage full or blocked");
    expect(p.state.broadcasts).toEqual([]);
    const q = pocket({ txc: 500_000 });
    q.deps.store = devicePendingStore("Towner", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
    await expect(beginRemoval(q.deps, card)).rejects.toThrow("did not save");
    expect(q.state.broadcasts).toEqual([]);
  });
  it("with no storage at all nothing is sent: the promise to remember cannot be kept", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.store = devicePendingStore("Towner", null);
    await expect(beginRemoval(p.deps, card)).rejects.toThrow("can't keep card records");
    expect(p.state.broadcasts).toEqual([]);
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

describe("the TSD must be confirmed by the token layer, not assumed", () => {
  it("a confirmed transfer with no verdict yet waits; it never removes", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    p.confirm({ verdict: { kind: "unknown" } });
    for (let i = 0; i < 3; i++) expect((await reconcile(p.deps, card)).kind).toBe("tsd-unverified");
    expect(p.state.killed).toEqual([]);
    p.state.status[TXID] = { state: "confirmed", tsd: { kind: "settled" } };
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("a verdict for a different recipient, token or amount is never trusted", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    p.confirm({ verdict: { kind: "mismatch", why: "it pays a different address" } });
    const out = await reconcile(p.deps, card);
    expect(out.kind).toBe("unknown");
    expect(p.state.killed).toEqual([]);
  });
  it("the token layer refuses it: the card stays, asks for a fee, and finishes after a top-up", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    // TXC moved, TSD refused and still in the pocket with no fee money.
    p.confirm({ tsd: 10_00000000n, txc: 0, verdict: { kind: "rejected" } });
    const out = await reconcile(p.deps, card);
    expect(out.kind).toBe("needs-fee");
    expect(p.state.killed).toEqual([]);
    p.state.txc = 1_000_000;
    p.state.coins = 1;
    const again = await reconcile(p.deps, card);
    expect(again.kind).toBe("tsd-left");
    expect((again as Extract<Outcome, { kind: "tsd-left" }>).rejected).toBe(true);
    sent(await continueEmptying(p.deps, card));
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
  });
  it("refused TSD with a pocket that nevertheless reads empty is a contradiction: nothing is removed", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    p.confirm({ tsd: 0n, txc: 0, verdict: { kind: "rejected" } });
    const out = await reconcile(p.deps, card);
    expect(out.kind).toBe("unknown");
    expect(p.state.killed).toEqual([]);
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
  it("Move back asks the owner, sends everything and never touches the card itself", async () => {
    const p = pocket({ tsd: 5_00000000n, txc: 500_000 });
    sent(await moveBack(p.deps, card));
    expect(p.state.approvals).toBe(1);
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
  it("Keep card: the service's lock is released, the funds still come home, the card is not removed", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    await keepCard(p.deps, card);
    expect(p.state.unlocked).toEqual([card.id]);
    p.confirm();
    expect((await reconcile(p.deps, card)).kind).toBe("done");
    expect(p.state.killed).toEqual([]);
  });
  it("Remove anyway needs the owner's fresh approval, then asks the service to sweep what it can", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 0 });
    expect((await beginRemoval(p.deps, card)).kind).toBe("needs-fee");
    p.state.approve = false;
    expect((await forceRemove(p.deps, { ...card, enabled: false })).kind).toBe("not-approved");
    expect(p.state.killed).toEqual([]);
    p.state.approve = true;
    p.state.serviceTxid = "cd".repeat(32);
    const out = await forceRemove(p.deps, { ...card, enabled: false });
    expect(out.kind).toBe("removed");
    expect(p.state.killed).toEqual([{ id: card.id, sweep: true, address: card.address }]);
    const text = removedText("Blue", out as Extract<Outcome, { kind: "removed" }>);
    expect(text).toContain("submitted a transfer");
    expect(text).toContain("not confirmed yet");
    expect(text).not.toContain("is back in your wallet");
    expect(p.deps.store.tracked()).toEqual([]);
  });
  it("Remove anyway whose sweep the service could not confirm leaves the card, with its record, in place", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 0 });
    expect((await beginRemoval(p.deps, card)).kind).toBe("needs-fee");
    p.state.killUncertain = true;
    const out = await forceRemove(p.deps, { ...card, enabled: false });
    expect(out.kind).toBe("remove-uncertain");
    expect(p.deps.store.removing(card.id)).toBe(true);
    p.state.killUncertain = false;
    expect((await forceRemove(p.deps, { ...card, enabled: false })).kind).toBe("removed");
  });
});

describe("Remove anyway never abandons a transfer this device sent", () => {
  it("waits for the transfer on its way, and refuses while a TSD verdict is unknown", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    expect((await forceRemove(p.deps, { ...card, enabled: false })).kind).toBe("waiting");
    p.confirm({ verdict: { kind: "unknown" } });
    expect((await forceRemove(p.deps, { ...card, enabled: false })).kind).toBe("tsd-unverified");
    expect(p.state.killed).toEqual([]);
    p.state.status[TXID] = { state: "confirmed", tsd: { kind: "settled" } };
    expect((await forceRemove(p.deps, { ...card, enabled: false })).kind).toBe("removed");
  });
});

describe("every transfer stays on record until the card is settled (audit HME-NFC-003)", () => {
  it("a repeated Lost/Remove after a confirmed TSD transfer with no verdict sends nothing and removes nothing", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 1_000_000 });
    p.state.coins = 150; // more coins than one transfer carries
    const first = sent(await beginRemoval(p.deps, card));
    expect(first.tsdUnits).toBe("1000000000");
    // The TXC network confirms it; the token layer has not judged the TSD; TXC remains in the pocket.
    p.confirm({ txc: 300_000, coins: 50, verdict: { kind: "unknown" } });
    expect((await reconcile(p.deps, card)).kind).toBe("tsd-unverified");
    for (let i = 0; i < 3; i++) {
      expect((await beginRemoval(p.deps, { ...card, enabled: false })).kind).toBe("tsd-unverified");
      expect((await continueEmptying(p.deps, card)).kind).toBe("tsd-unverified");
    }
    expect(p.state.broadcasts).toHaveLength(1);
    expect(p.state.signed).toBe(1);
    expect(p.state.killed).toEqual([]);
    expect(p.deps.store.list(card.id).map((t) => t.txid)).toEqual([TXID]);
    // Once the token layer confirms it, the remaining coins go, the record keeps both transfers, and only then is the card removed.
    p.state.status[TXID] = { state: "confirmed", tsd: { kind: "settled" } };
    const more = await reconcile(p.deps, card);
    expect(more.kind).toBe("more-coins");
    p.deps.sign = async (_c, r) => ({ hex: HEX2, txid: "cd".repeat(32), inputs: ["22".repeat(32) + ":0"], to: "Twallet", tsdUnits: r.tsdUnits, recipientSats: r.txcSats - 1_000, feeSats: 1_000, remainingInputs: 0 });
    p.deps.broadcast = async (hex) => {
      p.state.broadcasts.push(hex);
      p.state.status["cd".repeat(32)] = { state: "pending" };
      p.state.txc = 0; p.state.coins = 0; p.state.pending = 1;
      return "cd".repeat(32);
    };
    const second = sent(await continueEmptying(p.deps, card));
    expect(second.tsdUnits).toBe("0");
    expect(p.deps.store.list(card.id).map((t) => [t.txid, t.state])).toEqual([[TXID, "settled"], ["cd".repeat(32), "sent"]]);
    expect((await reconcile(p.deps, card)).kind).toBe("waiting");
    p.state.status["cd".repeat(32)] = { state: "confirmed", tsd: { kind: "none" } };
    p.state.pending = 0;
    expect((await reconcile(p.deps, card)).kind).toBe("removed");
    expect(p.state.killed).toHaveLength(1);
  });
  it("a mismatched verdict on an earlier transfer blocks every later send and the removal", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 1_000_000 });
    p.state.coins = 150;
    sent(await beginRemoval(p.deps, card));
    p.confirm({ txc: 300_000, coins: 50, verdict: { kind: "mismatch", why: "it moves a different amount" } });
    expect((await continueEmptying(p.deps, card)).kind).toBe("unknown");
    expect((await beginRemoval(p.deps, { ...card, enabled: false })).kind).toBe("unknown");
    expect((await forceRemove(p.deps, { ...card, enabled: false })).kind).toBe("unknown");
    expect(p.state.broadcasts).toHaveLength(1);
    expect(p.state.killed).toEqual([]);
  });
  it("the verified coin total must equal the balance, for built and empty plans alike", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.plan = async () => ({ kind: "planned", plan: { inputs: INPUTS, to: "Twallet", tsdUnits: 0n, recipientSats: 1, feeSats: 1, remainingInputs: 0, totalSats: 400_000 } });
    expect((await beginRemoval(p.deps, card)).kind).toBe("unknown");
    expect(p.state.signed).toBe(0);
    const q = pocket({ txc: 0 });
    q.deps.plan = async () => ({ kind: "empty", coins: 0, totalSats: 5_000 });
    expect((await beginRemoval(q.deps, { ...card, enabled: false })).kind).toBe("unknown");
    expect(q.state.killed).toEqual([]);
  });
  it("reserved TSD keeps the pocket busy: nothing is sent and the card stays", async () => {
    const p = pocket({ tsd: 10_00000000n, txc: 500_000 });
    p.state.reserved = 2_00000000n;
    const out = await beginRemoval(p.deps, card);
    expect(out.kind).toBe("busy");
    expect((out as Extract<Outcome, { kind: "busy" }>).why).toContain("settling");
    expect(p.state.signed).toBe(0);
    p.state.reserved = 0n;
    sent(await continueEmptying(p.deps, card));
  });
  it("reconcile never plans with a key or signs, however often it runs", async () => {
    const p = pocket({ txc: 500_000 });
    p.deps.store.setRemoving(card.id, true);
    for (let i = 0; i < 5; i++) expect((await reconcile(p.deps, card)).kind).toBe("holding");
    expect(p.state.signed).toBe(0);
    expect(p.state.approvals).toBe(0);
  });
  it("a record from an older build with no bytes is closed as refused once proven absent, and a new transfer built", async () => {
    const p = pocket({ txc: 500_000 });
    const old: PendingTransfer = { cardId: card.id, index: 2, txid: "ee".repeat(32), inputs: INPUTS, to: "Twallet", tsdUnits: "0", txcSats: 1, feeSats: 1, moreCoins: false, state: "sent", at: 0 };
    p.deps.store = memoryPendingStore([old], [card.id]);
    p.state.now = MISSING_GRACE_MS + 1;
    expect((await reconcile(p.deps, card)).kind).toBe("not-found");
    const t = sent(await continueEmptying(p.deps, card));
    expect(t.txid).toBe(TXID);
    expect(p.deps.store.list(card.id).map((x) => [x.txid, x.state])).toEqual([["ee".repeat(32), "rejected"], [TXID, "sent"]]);
  });
});

describe("Lost/Remove pressed again while a transfer is on record", () => {
  it("no number of presses removes it while the transfer is unaccounted for", async () => {
    const p = pocket({ txc: 500_000 });
    sent(await beginRemoval(p.deps, card));
    delete p.state.status[TXID];
    p.state.now += MISSING_GRACE_MS;
    p.state.txc = 0; p.state.coins = 0; p.state.pending = 0; // explorer shows an empty pocket, but the transfer is nowhere
    // "Check now" reports it; every press of Lost/Remove submits the same bytes again and removes nothing.
    expect((await reconcile(p.deps, card)).kind).toBe("not-found");
    for (let i = 0; i < 3; i++) {
      const again = sent(await beginRemoval(p.deps, { ...card, enabled: false }));
      expect(again.txid).toBe(TXID);
      // Straight after a resend the transfer counts as on its way again; only after the grace is it resent.
      expect((await beginRemoval(p.deps, { ...card, enabled: false })).kind).toBe("waiting");
      delete p.state.status[TXID]; // the network loses it again
      p.state.now += MISSING_GRACE_MS;
    }
    expect(p.state.broadcasts).toEqual([HEX, HEX, HEX, HEX]);
    expect(p.state.signed).toBe(1);
    expect(p.deps.store.list(card.id)).toHaveLength(1);
    expect(p.state.killed).toEqual([]);
    // Once the network does list it confirmed, either button finishes.
    p.confirm();
    expect((await beginRemoval(p.deps, { ...card, enabled: false })).kind).toBe("removed");
  });
});
