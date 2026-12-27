// Server-side rules that need no network: which coins pay a tap, when a dead
// attempt is released, and how a paid tap's TSD settlement is read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  updates: [] as Array<{ patch: Record<string, unknown>; filters: [string, unknown][] }>,
  /** How many rows each update is reported to have changed. */
  changed: 1,
  /** The pocket address nfc_cards answers with. */
  pocket: "Tpocket",
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const filters: [string, unknown][] = [];
      let patch: Record<string, unknown> | null = null;
      const b = {
        select: () => b,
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
        maybeSingle: async () => (table === "nfc_cards" ? { data: { pocket_address: db.pocket }, error: null } : { data: null, error: null }),
        then: (resolve: (v: unknown) => unknown) => {
          if (patch) db.updates.push({ patch, filters });
          const data = patch ? Array.from({ length: db.changed }, () => ({ id: "p" })) : null;
          return Promise.resolve({ data, error: null }).then(resolve);
        },
      };
      return b;
    },
  },
}));

import { admin, ATTEMPT_STALE_MS, releaseStalePending, selectPaymentCoins, settlementOf, telegramWebhookSecret, tsdPocketBalance, verdictMismatch } from "./card.server";

const coin = (value: number, confirmed: boolean, i: number) => ({
  txid: i.toString(16).padStart(2, "0").repeat(32),
  vout: 0,
  value: BigInt(value),
  script: new Uint8Array(),
  confirmed,
});

beforeEach(() => {
  db.updates = [];
  db.changed = 1;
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
    const at = new Date(now - ATTEMPT_STALE_MS - 1).toISOString();
    const r = await releaseStalePending({ ...base, attempt_at: at, attempt_token: "tok" }, d, now);
    expect(r?.status).toBe("failed");
    const u = db.updates[0]!;
    expect(u.patch["status"]).toBe("failed");
    // The release names the attempt it read: a fresh claim taken in between is left alone.
    expect(u.filters).toEqual(expect.arrayContaining([["status", "pending"], ["txid", null], ["attempt_at", at], ["attempt_token", "tok"]]));
  });
  it("reports nothing when the release changed no row (another worker got there first)", async () => {
    const now = Date.now();
    const d = await admin();
    db.changed = 0;
    expect(await releaseStalePending({ ...base, attempt_at: new Date(now - ATTEMPT_STALE_MS - 1).toISOString() }, d, now)).toBeNull();
    expect(db.updates).toHaveLength(1);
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
  const TX = "ab".repeat(32);
  const row = (over: Record<string, unknown> = {}) =>
    ({ id: "p", status: "paid", txid: TX, tsd_valid: null, card_id: "c", pay_to: "Tmerchant", amount_units: 150_000_000, ...over }) as Parameters<typeof settlementOf>[0];
  /** What the node says about exactly the transfer this service made. */
  const exact = { confirmations: 1, valid: true, txid: TX, sendingaddress: "Tpocket", referenceaddress: "Tmerchant", propertyid: 39, amount: "1.5" };
  beforeEach(() => {
    vi.stubEnv("TXC_RPC_URL", "https://node.example");
    vi.stubEnv("TXC_RPC_USER", "u");
    vi.stubEnv("TXC_RPC_PASS", "p");
  });
  it("answers from the row when it already knows", async () => {
    const d = await admin();
    expect(await settlementOf(row({ tsd_valid: true }), d)).toBe("tsd_settled");
    expect(await settlementOf(row({ tsd_valid: false }), d)).toBe("tsd_rejected");
    expect(await settlementOf(row({ status: "failed", txid: null }), d)).toBeUndefined();
  });
  it("an unconfirmed or undecided transaction is only TXC-accepted, and nothing is written", async () => {
    rpc({ confirmations: 0 });
    const d = await admin();
    expect(await settlementOf(row(), d)).toBe("txc_accepted");
    rpc({ confirmations: 2 }); // confirmed but the node states no verdict
    expect(await settlementOf(row(), d)).toBe("txc_accepted");
    expect(db.updates).toHaveLength(0);
  });
  it("a confirmed verdict is kept on the row, written only against the paid row with this txid and no verdict yet", async () => {
    rpc({ ...exact, valid: false, invalidreason: "Sender has insufficient balance" });
    const d = await admin();
    expect(await settlementOf(row(), d)).toBe("tsd_rejected");
    expect(db.updates[0]!.patch["tsd_valid"]).toBe(false);
    expect(String(db.updates[0]!.patch["reason"])).toContain("insufficient balance");
    expect(db.updates[0]!.filters).toEqual(expect.arrayContaining([["id", "p"], ["status", "paid"], ["txid", TX], ["tsd_valid", null]]));
    rpc(exact);
    expect(await settlementOf(row(), d)).toBe("tsd_settled");
  });
  it("a valid verdict that is not this transfer (recipient, sender, token or amount) is recorded as rejected, never settled", async () => {
    const d = await admin();
    for (const [wrong, why] of [
      [{ referenceaddress: "Tsomeone" }, "different address"],
      [{ sendingaddress: "Tother" }, "different address"],
      [{ propertyid: 1 }, "different token"],
      [{ amount: "1.49999999" }, "different amount"],
      [{ txid: "cd".repeat(32) }, "different transaction"],
    ] as const) {
      db.updates = [];
      rpc({ ...exact, ...wrong });
      expect(await settlementOf(row(), d)).toBe("tsd_rejected");
      expect(db.updates[0]!.patch["tsd_valid"]).toBe(false);
      expect(String(db.updates[0]!.patch["reason"])).toContain(why);
    }
  });
  it("uses the pocket address it is given, or reads the card's, as the expected sender", async () => {
    rpc(exact);
    const d = await admin();
    expect(await settlementOf(row(), d, "Tdifferent")).toBe("tsd_rejected");
    db.updates = [];
    rpc(exact);
    expect(await settlementOf(row(), d, "Tpocket")).toBe("tsd_settled");
  });
  it("a verdict the row would not take (already decided, or the row changed) is not reported as settled", async () => {
    rpc(exact);
    const d = await admin();
    db.changed = 0;
    expect(await settlementOf(row(), d)).toBe("txc_accepted");
  });
  it("a node that cannot be reached leaves it TXC-accepted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    const d = await admin();
    expect(await settlementOf(row(), d)).toBe("txc_accepted");
  });
  it("verdictMismatch reads the node's decimal amount exactly", () => {
    const intent = { txid: TX, from: "Tpocket", to: "Tmerchant", units: 150_000_000n };
    expect(verdictMismatch({ ...exact, confirmed: true }, intent)).toBeNull();
    expect(verdictMismatch({ ...exact, confirmed: true, amount: "1.50000001" }, intent)).toContain("different amount");
    expect(verdictMismatch({ ...exact, confirmed: true, amount: "abc" }, intent)).toContain("could not be read");
  });
});

describe("the pocket's TSD balance as the node reports it", () => {
  const rpc = (reply: unknown, error: unknown = null) =>
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ result: reply, error })));
  beforeEach(() => {
    vi.stubEnv("TXC_RPC_URL", "https://node.example");
    vi.stubEnv("TXC_RPC_USER", "u");
    vi.stubEnv("TXC_RPC_PASS", "p");
  });
  it("keeps available and reserved apart, in units", async () => {
    rpc({ balance: "12.5", reserved: "0.25" });
    expect(await tsdPocketBalance("Tpocket")).toEqual({ available: 1_250_000_000n, reserved: 25_000_000n });
    rpc({ balance: "3" });
    expect(await tsdPocketBalance("Tpocket")).toEqual({ available: 300_000_000n, reserved: 0n });
  });
  it("refuses, rather than reading zero, when the node answers in an unexpected form", async () => {
    for (const bad of [null, {}, { balance: 5 }, { balance: "5", reserved: 1 }, { balance: "five" }, "5", []]) {
      rpc(bad);
      await expect(tsdPocketBalance("Tpocket")).rejects.toThrow("unexpected form");
    }
  });
  it("an address the node has never seen holds nothing; any other failure is reported", async () => {
    rpc(null, { message: "Address not found" });
    expect(await tsdPocketBalance("Tpocket")).toEqual({ available: 0n, reserved: 0n });
    rpc(null, { message: "Work queue depth exceeded" });
    await expect(tsdPocketBalance("Tpocket")).rejects.toThrow("try again");
  });
});

describe("the Telegram webhook secret", () => {
  it("is the configured secret, else derived from the bot token, else absent so the webhook refuses everything", () => {
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    vi.stubEnv("TELEGRAM_API_KEY", "legacy-gateway-key-that-must-not-count");
    expect(telegramWebhookSecret()).toBeNull();
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "123456:synthetic-bot-token");
    const derived = telegramWebhookSecret();
    expect(derived).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(derived).not.toContain("synthetic");
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "short");
    expect(telegramWebhookSecret()).toBe(derived); // too short to count
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "an-explicit-webhook-secret-of-real-length");
    expect(telegramWebhookSecret()).toBe("an-explicit-webhook-secret-of-real-length");
  });
});
