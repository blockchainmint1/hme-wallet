import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { payments, Transaction } from "bitcoinjs-lib";
import { TXC_NETWORK } from "@/lib/txc/network";
import { rootFromSeed } from "@/lib/txc/wallet";

const state = vi.hoisted(() => ({
  payment: {} as Record<string, unknown>,
  key: "",
  /** Make every update to nfc_card_payments fail (the database refuses the write). */
  failWrites: false,
  reject: false,
  unspent: false,
  /** Force what card_claim_payment answers; "" lets the mock judge from `card` and the row. */
  claim: "" as string,
  claims: 0,
  tokens: 0,
  spends: [] as Record<string, unknown>[],
  card: { status: "active", enabled: true, removing_since: null as string | null },
  /** Nectar's answer for the invoice the row names, when it has one. */
  invoice: null as Record<string, unknown> | null,
  /** Make the claim answer a bare string, as the pre-0006 database function did. */
  legacyClaim: false,
  /** Runs when the key is read: a hook for "another worker took the claim meanwhile". */
  onKeyRead: null as null | (() => void),
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: async (fn: string) => {
      if (fn !== "card_claim_payment") throw new Error(`unexpected rpc ${fn}`);
      state.claims++;
      // What the database function does: judge the card, then the row, then hand out a token.
      const row = state.payment;
      let result = state.claim;
      if (!result) {
        if (state.card.status !== "active" || !state.card.enabled || state.card.removing_since) result = "card_off";
        else if (row["status"] !== "pending" || row["txid"]) result = "not_pending";
        else result = "ok";
      }
      if (result === "card_off" && row["status"] === "pending" && !row["txid"]) {
        Object.assign(row, { status: "declined", reason: "Card is turned off in the wallet" });
      }
      if (state.legacyClaim) return { data: result, error: null };
      if (result !== "ok") return { data: { result }, error: null };
      const token = `token-${++state.tokens}`;
      Object.assign(row, { attempt_at: new Date().toISOString(), attempt_token: token });
      return { data: { result: "ok", token, lifecycle: 1 }, error: null };
    },
    from: (table: string) => {
      let patch: Record<string, unknown> | null = null;
      let selectAfterUpdate = false;
      const filters: Array<["eq" | "is" | "neq" | "in" | "lt", string, unknown]> = [];
      if (table === "nfc_pocket_spends") {
        const matches = (row: Record<string, unknown>) =>
          filters.every(([op, k, v]) =>
            op === "eq" ? row[k] === v : op === "neq" ? row[k] !== v : op === "in" ? (v as unknown[]).includes(row[k]) : op === "lt" ? String(row[k]) < String(v) : true,
          );
        const q = {
          insert: async (row: Record<string, unknown>) => {
            if (state.spends.some((r) => r["txid"] === row["txid"])) return { error: { code: "23505" } };
            state.spends.push({ ...row });
            return { error: null };
          },
          select: () => q,
          update: (value: Record<string, unknown>) => {
            patch = value;
            return q;
          },
          delete: () => q,
          eq: (k: string, v: unknown) => (filters.push(["eq", k, v]), q),
          neq: (k: string, v: unknown) => (filters.push(["neq", k, v]), q),
          in: (k: string, v: unknown) => (filters.push(["in", k, v]), q),
          lt: (k: string, v: unknown) => (filters.push(["lt", k, v]), q),
          then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
            const rows = state.spends.filter(matches);
            if (patch) for (const r of rows) Object.assign(r, patch);
            return Promise.resolve({ data: rows.map((r) => ({ ...r })), error: null }).then(resolve, reject);
          },
        };
        return q;
      }
      const matched = () => filters.every(([, key, value]) => state.payment[key] === value);
      const result = () => {
        if (table === "nfc_cards") return { data: { ...state.card, pocket_address: from }, error: null };
        if (table === "nfc_card_keys") {
          state.onKeyRead?.();
          return { data: { enc_key: state.key }, error: null };
        }
        if (patch) {
          if (state.failWrites) return { data: null, error: new Error("write refused") };
          const ok = matched();
          if (ok) Object.assign(state.payment, patch);
          // update().…select("id") answers with the rows it changed, as PostgREST does.
          if (selectAfterUpdate) return { data: ok ? [{ id: state.payment["id"] }] : [], error: null };
          return { data: null, error: null };
        }
        return { data: { ...state.payment }, error: null };
      };
      const builder = {
        select: (_fields?: string) => {
          if (patch) selectAfterUpdate = true;
          return builder;
        },
        eq: (key: string, value: unknown) => {
          filters.push(["eq", key, value]);
          return builder;
        },
        is: (key: string, value: unknown) => {
          filters.push(["is", key, value]);
          return builder;
        },
        update: (value: Record<string, unknown>) => {
          patch = value;
          return builder;
        },
        single: async () => result(),
        maybeSingle: async () => result(),
        then: (resolve: (value: ReturnType<typeof result>) => unknown) =>
          Promise.resolve(result()).then(resolve),
      };
      return builder;
    },
  },
}));
import { encryptKey, executePayment, p2pkhFromPriv } from "./card.server";

const root = rootFromSeed(new Uint8Array(32).fill(31));
const privateKey = root.privateKey;
if (!privateKey) throw new Error("Expected synthetic test key");
const from = p2pkhFromPriv(privateKey);
const prev = new Transaction();
prev.addInput(new Uint8Array(32).fill(21), 0);
prev.addOutput(
  payments.p2pkh({ address: from, network: TXC_NETWORK }).output ?? new Uint8Array(),
  100_000n,
);
let signedHex = "";
beforeEach(async () => {
  vi.stubEnv("CARD_KEY_ENC", "synthetic-card-encryption-for-this-test-only");
  vi.stubEnv("TXC_RPC_URL", "https://node.example");
  vi.stubEnv("TXC_RPC_USER", "u");
  vi.stubEnv("TXC_RPC_PASS", "p");
  state.key = await encryptKey(Buffer.from(privateKey).toString("hex"));
  state.payment = {
    id: "test-payment",
    status: "pending",
    txid: null,
    card_id: "test-card",
    pay_to: from,
    amount_units: 100000000,
    created_at: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
  };
  state.failWrites = false;
  state.reject = false;
  state.unspent = false;
  state.claim = "";
  state.claims = 0;
  state.tokens = 0;
  state.spends = [];
  state.card = { status: "active", enabled: true, removing_since: null };
  state.invoice = null;
  state.legacyClaim = false;
  state.onKeyRead = null;
  node.tsd = "5.00000000";
  node.fail = false;
  signedHex = "";
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** The node's answer to omni_getbalance for the pocket: enough TSD unless a test says otherwise. */
const node = { tsd: "5.00000000", fail: false };

function network(found = false) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("https://nectar-pay.com/")) return state.invoice ? Response.json(state.invoice) : new Response("gone", { status: 404 });
    if (url.startsWith("https://node.example")) {
      if (node.fail) return Response.json({ result: null, error: { message: "node down" } });
      return Response.json({ result: { balance: node.tsd, reserved: "0" }, error: null });
    }
    if (url.endsWith("/utxo"))
      return Response.json([{ txid: prev.getId(), vout: 0, value: 100000, status: { confirmed: true } }]);
    if (url.endsWith(`/tx/${prev.getId()}/hex`)) return new Response(prev.toHex());
    if (url.includes("/fees/recommended")) return Response.json({ halfHourFee: 1, minimumFee: 1 });
    if (init?.method === "POST") {
      signedHex = String(init.body);
      expect(state.payment["txid"]).toBe(Transaction.fromHex(signedHex).getId());
      return state.reject
        ? new Response("min relay fee not met", { status: 400 })
        : new Response("Unavailable", { status: 503 });
    }
    if (url.endsWith("/outspends") && state.unspent) return Response.json([{ spent: false }]);
    return found && signedHex
      ? new Response(signedHex)
      : new Response("Not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

describe("card uncertain-payment reservation", () => {
  it("stores the local txid before broadcast and leaves uncertainty pending, never failed", async () => {
    const fetcher = network();
    const first = await executePayment("test-payment");
    expect(first.status).toBe("sending");
    expect(state.payment["status"]).toBe("pending");
    expect(state.payment["txid"]).toBe(first.txid);
    const again = await executePayment("test-payment");
    expect(again.status).toBe("sending");
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(1);
  });
  it("a later exact readback resolves pending without another payment", async () => {
    network();
    await executePayment("test-payment");
    const fetcher = network(true);
    const result = await executePayment("test-payment");
    expect(result.status).toBe("paid");
    expect(state.payment["status"]).toBe("paid");
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
  });
  it("does not submit when the attempt cannot be saved against the claim, and reports only what is certain", async () => {
    state.failWrites = true;
    const fetcher = network();
    expect((await executePayment("test-payment")).status).toBe("sending");
    expect(state.payment["status"]).toBe("pending");
    expect(state.payment["txid"]).toBeNull();
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
    // The hold taken for the never-submitted transaction is released.
    expect(state.spends.map((r) => r["status"])).toEqual(["rejected"]);
  });
  it("a worker whose claim was taken over by another changes nothing and submits nothing", async () => {
    const fetcher = network();
    // Another worker re-claims the row while this one is reading the key: its token no longer matches.
    state.onKeyRead = () => void (state.payment["attempt_token"] = "someone-else");
    expect((await executePayment("test-payment")).status).toBe("sending");
    expect(state.payment["txid"]).toBeNull();
    expect(state.payment["status"]).toBe("pending");
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
    expect(state.spends.map((r) => r["status"])).toEqual(["rejected"]);
  });
  it("leaves already-paid records byte-for-byte unchanged", async () => {
    state.payment["status"] = "paid";
    state.payment["txid"] = "a".repeat(64);
    const before = JSON.stringify(state.payment);
    const fetcher = network();
    await executePayment("test-payment");
    expect(JSON.stringify(state.payment)).toBe(before);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("a definite node rejection fails the payment and releases the invoice and limit", async () => {
    state.reject = true;
    network();
    const r = await executePayment("test-payment");
    expect(r.status).toBe("failed");
    expect(state.payment["status"]).toBe("failed");
    expect(String(state.payment["reason"])).toContain("min relay fee not met");
  });
  it("a stuck pending row is released only when the tx is absent and its coins are unspent", async () => {
    network();
    await executePayment("test-payment");
    expect(state.payment["status"]).toBe("pending");
    expect(state.payment["attempt_inputs"]).toEqual([`${prev.getId()}:0`]);
    expect(state.payment["attempt_at"]).toBeTruthy();
    // Time passes: the grace period runs from the attempt, not from the invoice.
    state.payment["attempt_at"] = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    state.unspent = true;
    const fetcher = network();
    const r = await executePayment("test-payment");
    expect(r.status).toBe("failed");
    expect(state.payment["status"]).toBe("failed");
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
  });
  it("does not release a card payment whose attempt is younger than two minutes, however old the invoice", async () => {
    network();
    await executePayment("test-payment");
    state.payment["created_at"] = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    expect(Date.now() - Date.parse(String(state.payment["attempt_at"]))).toBeLessThan(10_000);
    state.unspent = true;
    const fetcher = network();
    const r = await executePayment("test-payment");
    expect(r.status).toBe("sending");
    expect(state.payment["status"]).toBe("pending");
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
    expect(fetcher.mock.calls.some((call) => String(call[0]).endsWith("/outspends"))).toBe(false);
  });
  it("claims the payment in the database right before signing, and declines when the claim says the card is off", async () => {
    state.claim = "card_off";
    const fetcher = network();
    const r = await executePayment("test-payment");
    expect(r.status).toBe("declined");
    expect(state.claims).toBe(1);
    expect(state.payment["status"]).toBe("declined");
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
  });
  it("does not sign while another attempt on the card is in flight", async () => {
    state.claim = "busy";
    const fetcher = network();
    const r = await executePayment("test-payment");
    expect(r.status).toBe("sending");
    expect(state.payment["status"]).toBe("pending");
    expect(state.payment["txid"]).toBeNull();
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
  });
  it("declines a pending row whose card was turned off or is being removed, inside the claim, so it never lingers as sending", async () => {
    state.card = { status: "active", enabled: false, removing_since: null };
    let fetcher = network();
    let r = await executePayment("test-payment");
    expect(r.status).toBe("declined");
    expect(state.payment["status"]).toBe("declined");
    expect(fetcher).not.toHaveBeenCalled();
    state.payment["status"] = "pending";
    state.card = { status: "active", enabled: true, removing_since: new Date().toISOString() };
    fetcher = network();
    r = await executePayment("test-payment");
    expect(r.status).toBe("declined");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("a claim the service cannot read (an older database function) sends nothing", async () => {
    state.legacyClaim = true;
    const fetcher = network();
    const r = await executePayment("test-payment");
    expect(r.status).toBe("sending");
    expect(String(r.reason)).toContain("being updated");
    expect(state.payment["txid"]).toBeNull();
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
  });
  it("re-reads the invoice right before signing: expired, changed or non-TSD invoices are declined, nothing signed", async () => {
    state.payment["invoice_id"] = "inv-1";
    state.payment["invoice_nonce"] = "n-1";
    state.payment["usd"] = 1;
    const good = { status: "pending", currency: "USD", fiat_amount: "1.00", options: [{ chain: "txc", tokenSymbol: "TSD" }] };
    for (const bad of [
      { ...good, status: "expired" },
      { ...good, fiat_amount: "2.00" },
      { ...good, currency: "EUR" },
      { ...good, options: [{ chain: "txc", tokenSymbol: "TXC" }] },
    ]) {
      state.payment["status"] = "pending";
      state.payment["txid"] = null;
      state.invoice = bad;
      const fetcher = network();
      const r = await executePayment("test-payment");
      expect(r.status).toBe("declined");
      expect(state.payment["status"]).toBe("declined");
      expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
    }
    state.payment["status"] = "pending";
    state.payment["txid"] = null;
    state.invoice = good;
    network();
    expect((await executePayment("test-payment")).status).toBe("sending"); // broadcast answers 503 in this harness
    expect(state.payment["txid"]).toBeTruthy();
  });
  it("a paid row is only written when the fenced update lands; otherwise the tap is reported as sending", async () => {
    network(true);
    // The exact transaction is already visible, but the write is refused: no "paid" is claimed.
    state.payment["txid"] = prev.getId();
    state.failWrites = true;
    const r = await executePayment("test-payment");
    expect(r.status).toBe("sending");
    expect(state.payment["status"]).toBe("pending");
  });
  it("refuses to sign a TSD payment the pocket cannot cover, or whose balance the node cannot give", async () => {
    node.tsd = "0.50000000";
    let fetcher = network();
    let r = await executePayment("test-payment");
    expect(r.status).toBe("failed");
    expect(String(state.payment["reason"])).toContain("does not hold enough TSD");
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
    state.payment["status"] = "pending";
    node.tsd = "5";
    node.fail = true;
    fetcher = network();
    r = await executePayment("test-payment");
    expect(r.status).toBe("failed");
    expect(String(state.payment["reason"])).toContain("TSD balance");
    expect(fetcher.mock.calls.filter((call) => call[1]?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
  });
  it("refuses to sign when a coin's value differs from its transaction", async () => {
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.startsWith("https://node.example")) return Response.json({ result: { balance: "5", reserved: "0" }, error: null });
      if (url.endsWith("/utxo")) return Response.json([{ txid: prev.getId(), vout: 0, value: 90000, status: { confirmed: true } }]);
      if (url.endsWith(`/tx/${prev.getId()}/hex`)) return new Response(prev.toHex());
      if (url.includes("/fees/recommended")) return Response.json({ halfHourFee: 1, minimumFee: 1 });
      return new Response("Not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    const r = await executePayment("test-payment");
    expect(r.status).toBe("failed");
    expect(String(state.payment["reason"])).toContain("does not match");
    expect(fetcher.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === "POST" && !String(call[0]).startsWith("https://node"))).toHaveLength(0);
  });
  it("reserves the coins before the submit, keeps the hold when the answer is uncertain, releases it on a definite refusal", async () => {
    network();
    await executePayment("test-payment");
    expect(state.spends).toHaveLength(1);
    expect(state.spends[0]!["pocket_address"]).toBe(from);
    expect(state.spends[0]!["inputs"]).toEqual([`${prev.getId()}:0`]);
    expect(state.spends[0]!["status"]).toBe("reserving"); // 503: not known to be accepted, not known to be refused
    state.spends = [];
    state.payment["status"] = "pending";
    state.payment["txid"] = null;
    state.reject = true;
    network();
    await executePayment("test-payment");
    expect(state.spends[0]!["status"]).toBe("rejected");
  });
});
