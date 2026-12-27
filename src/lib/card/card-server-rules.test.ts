// Server-side rules that need no network: which coins pay a tap, when a dead
// attempt is released, and how a paid tap's TSD settlement is read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ updates: [] as Array<{ patch: Record<string, unknown>; filters: [string, unknown][] }> }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: () => {
      const filters: [string, unknown][] = [];
      let patch: Record<string, unknown> = {};
      const b = {
        update: (p: Record<string, unknown>) => {
          patch = p;
          return b;
        },
        eq: (k: string, v: unknown) => {
          filters.push([k, v]);
          return b;
        },
        is: (k: string, v: unknown) => {
          filters.push([k, v]);
          return b;
        },
        then: (resolve: (v: unknown) => unknown) => {
          db.updates.push({ patch, filters });
          return Promise.resolve({ error: null }).then(resolve);
        },
      };
      return b;
    },
  },
}));

import { admin, ATTEMPT_STALE_MS, releaseStalePending, selectPaymentCoins, settlementOf } from "./card.server";

const coin = (value: number, confirmed: boolean, i: number) => ({
  txid: i.toString(16).padStart(2, "0").repeat(32),
  vout: 0,
  value: BigInt(value),
  script: new Uint8Array(),
  confirmed,
});

beforeEach(() => {
  db.updates = [];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("which coins pay a tap", () => {
  const need = (n: number) => 10_000n + BigInt(n) * 200n;
  it("one confirmed coin that covers it on its own: the smallest such, leaving the rest free", () => {
    const coins = [coin(100_000, true, 1), coin(50_000, true, 2), coin(500_000, true, 3)];
    expect(selectPaymentCoins(coins, need)?.map((c) => Number(c.value))).toEqual([50_000]);
  });
  it("otherwise confirmed coins largest first, as few as it takes", () => {
    const coins = [coin(4_000, true, 1), coin(5_000, true, 2), coin(3_000, true, 3)];
    expect(selectPaymentCoins(coins, need)?.map((c) => Number(c.value))).toEqual([5_000, 4_000, 3_000]);
  });
  it("uses this service's own unconfirmed change only when confirmed coins cannot pay", () => {
    const coins = [coin(100_000, false, 1), coin(3_000, true, 2)];
    expect(selectPaymentCoins(coins, need)?.map((c) => c.confirmed)).toEqual([true, false]);
    expect(selectPaymentCoins([coin(100_000, false, 1), coin(50_000, true, 2)], need)?.map((c) => c.confirmed)).toEqual([true]);
  });
  it("says so when the pocket cannot pay", () => {
    expect(selectPaymentCoins([coin(1_000, true, 1)], need)).toBeNull();
    expect(selectPaymentCoins([], need)).toBeNull();
  });
});

describe("a pending attempt that never saved a txid", () => {
  const base = { id: "p", card_id: "c", pay_to: "T", amount_units: 1, status: "pending", txid: null, created_at: new Date(0).toISOString() };
  it("is left alone while its attempt is fresh", async () => {
    const now = Date.now();
    const d = await admin();
    expect(await releaseStalePending({ ...base, attempt_at: new Date(now - 1000).toISOString() }, d, now)).toBeNull();
    expect(await releaseStalePending({ ...base, created_at: new Date(now - 1000).toISOString() }, d, now)).toBeNull();
    expect(db.updates).toHaveLength(0);
  });
  it("is released as failed once the attempt window has passed, only if still pending with no txid", async () => {
    const now = Date.now();
    const d = await admin();
    const r = await releaseStalePending({ ...base, attempt_at: new Date(now - ATTEMPT_STALE_MS - 1).toISOString() }, d, now);
    expect(r?.status).toBe("failed");
    const u = db.updates[0]!;
    expect(u.patch["status"]).toBe("failed");
    expect(u.filters).toEqual(expect.arrayContaining([["status", "pending"], ["txid", null]]));
  });
  it("never touches a row that has a txid or is not pending", async () => {
    const d = await admin();
    expect(await releaseStalePending({ ...base, txid: "ab".repeat(32) }, d, Date.now())).toBeNull();
    expect(await releaseStalePending({ ...base, status: "paid" }, d, Date.now())).toBeNull();
    expect(db.updates).toHaveLength(0);
  });
});

describe("whether a paid tap's TSD settled", () => {
  const rpc = (reply: unknown) =>
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ result: reply, error: null })));
  beforeEach(() => {
    vi.stubEnv("TXC_RPC_URL", "https://node.example");
    vi.stubEnv("TXC_RPC_USER", "u");
    vi.stubEnv("TXC_RPC_PASS", "p");
  });
  it("answers from the row when it already knows", async () => {
    const d = await admin();
    expect(await settlementOf({ id: "p", status: "paid", txid: "ab".repeat(32), tsd_valid: true }, d)).toBe("tsd_settled");
    expect(await settlementOf({ id: "p", status: "paid", txid: "ab".repeat(32), tsd_valid: false }, d)).toBe("tsd_rejected");
    expect(await settlementOf({ id: "p", status: "failed", txid: null, tsd_valid: null }, d)).toBeUndefined();
  });
  it("an unconfirmed or undecided transaction is only TXC-accepted, and nothing is written", async () => {
    rpc({ confirmations: 0 });
    const d = await admin();
    expect(await settlementOf({ id: "p", status: "paid", txid: "ab".repeat(32), tsd_valid: null }, d)).toBe("txc_accepted");
    rpc({ confirmations: 2 }); // confirmed but the node states no verdict
    expect(await settlementOf({ id: "p", status: "paid", txid: "ab".repeat(32), tsd_valid: null }, d)).toBe("txc_accepted");
    expect(db.updates).toHaveLength(0);
  });
  it("a confirmed verdict is kept on the row", async () => {
    rpc({ confirmations: 1, valid: false, invalidreason: "Sender has insufficient balance" });
    const d = await admin();
    expect(await settlementOf({ id: "p", status: "paid", txid: "ab".repeat(32), tsd_valid: null }, d)).toBe("tsd_rejected");
    expect(db.updates[0]!.patch["tsd_valid"]).toBe(false);
    expect(String(db.updates[0]!.patch["reason"])).toContain("insufficient balance");
    rpc({ confirmations: 1, valid: true });
    expect(await settlementOf({ id: "p", status: "paid", txid: "ab".repeat(32), tsd_valid: null }, d)).toBe("tsd_settled");
  });
  it("a node that cannot be reached leaves it TXC-accepted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    const d = await admin();
    expect(await settlementOf({ id: "p", status: "paid", txid: "ab".repeat(32), tsd_valid: null }, d)).toBe("txc_accepted");
  });
});
