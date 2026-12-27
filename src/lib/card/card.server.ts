/**
 * Tap-card service (server side). We are the card service: the backend holds
 * ONLY the card pocket's key (its own branch, m/44'/696969'/1201'+), encrypted
 * with CARD_KEY_ENC. It pays NectarPay invoices in TSD, nothing else, and only
 * after the limit / PIN / daily-cap / Telegram checks pass.
 */
import * as ecc from "@bitcoinerlab/secp256k1";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { payments, Psbt } from "bitcoinjs-lib";
import { TXC_NETWORK, MEMPOOL_API } from "@/lib/txc/network";
import { txcFeeRate, TXC_P2PKH_INPUT_VB } from "@/lib/txc/fees";
import { buildSimpleSendPayload } from "@/lib/txc/tokens";
import { verifyMessage } from "@/lib/txc/message-sign";
import { TSD_PROPERTY_ID } from "@/lib/cashout/tsd";
import { validateCardAmount } from "./payment-policy";
import {
  findBroadcastTx,
  submitTxcHex,
  TxcBroadcastRejectedError,
  TxcBroadcastUncertainError,
} from "@/lib/txc/broadcast-submit";
import { recheckTxcAttempt } from "@/lib/txc/broadcast-recheck";
import { actualFee, assertSaneFee, verifyPrevout, type VerifiedPrevout } from "@/lib/txc/prevout-check";
import { isCoinConflict, pocketSpendsLedger, type KnownCoin } from "./pocket-spends.server";
export { pocketSpendsLedger };

export const CARD_MAX_WRONG_PINS = 5;
export const CARD_APPROVAL_TTL_MS = 15 * 60 * 1000;
const DUST = 10_000;

/* ------------------------------- secrets -------------------------------- */

function encSecret(): string {
  const s = process.env["CARD_KEY_ENC"];
  if (!s) throw new Error("card service not configured");
  return s;
}

export async function admin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

export function normalizeUid(uid: string): string {
  return uid.replace(/[^0-9a-z]/gi, "").toUpperCase();
}

export function uidHash(uid: string): string {
  return createHmac("sha256", encSecret())
    .update(`card-uid:${normalizeUid(uid)}`)
    .digest("hex");
}

async function aesKey(): Promise<CryptoKey> {
  const raw = createHash("sha256").update(`card-key:${encSecret()}`).digest();
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptKey(hex: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(), Buffer.from(hex, "hex")),
  );
  return Buffer.concat([Buffer.from(iv), Buffer.from(ct)]).toString("base64");
}

async function decryptKey(b64: string): Promise<Uint8Array> {
  const buf = Buffer.from(b64, "base64");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: buf.subarray(0, 12) },
    await aesKey(),
    buf.subarray(12),
  );
  return new Uint8Array(pt);
}

export async function hashPin(
  pin: string,
  saltB64?: string,
): Promise<{ hash: string; salt: string }> {
  const salt = saltB64
    ? Buffer.from(saltB64, "base64")
    : Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pin),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100_000 },
    base,
    256,
  );
  return { hash: Buffer.from(bits).toString("hex"), salt: salt.toString("base64") };
}

export function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Partner (NectarPay) request signature: hex HMAC-SHA256(HME_ECOSYSTEM, `${ts}.${body}`). */
export function verifyPartner(ts: string, sig: string, body: string): boolean {
  const secret = process.env["HME_ECOSYSTEM"];
  if (!secret || !/^\d{10,13}$/.test(ts) || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
  return safeEq(sig.toLowerCase(), expected);
}

/* --------------------------- owner envelopes ---------------------------- */

export interface OwnerEnvelope {
  owner: string;
  ts: number;
  action: string;
  body?: unknown;
  sig: string;
}

export function envelopeMessage(action: string, ts: number, body: unknown): string {
  return `hm-card|${action}|${ts}|${JSON.stringify(body)}`;
}

const NONCE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The request's single-use tag: part of the signed body, so it is covered by
 * the signature and cannot be chosen after the fact. A request without one is
 * from a wallet build that predates single-use requests and is refused.
 */
export function requestNonce(env: OwnerEnvelope): string {
  const n = (env.body as { n?: unknown } | null | undefined)?.n;
  if (typeof n !== "string" || !NONCE_RE.test(n))
    throw new Error("Update HME Wallet to manage cards — this request is missing its single-use tag");
  return n;
}

export function verifyOwner(env: OwnerEnvelope, action: string): string {
  if (env.action !== action) throw new Error("Wrong action");
  if (!Number.isInteger(env.ts)) throw new Error("Bad request time");
  if (Math.abs(Date.now() / 1000 - env.ts) > 300)
    throw new Error("Request expired — check your phone's clock");
  if (!env.body || typeof env.body !== "object" || Array.isArray(env.body))
    throw new Error("Bad request body");
  requestNonce(env);
  if (!verifyMessage(env.owner, envelopeMessage(action, env.ts, env.body), env.sig))
    throw new Error("Bad wallet signature");
  return env.owner;
}

/** How long a used request is remembered: longer than the signature window. */
const OWNER_REQUEST_TTL_MS = 15 * 60 * 1000;

/**
 * Every owner request is single-use. Call after verifyOwner: the (owner,
 * nonce) pair from the signed body is recorded, and a second request with
 * the same pair is refused, however its signature text is encoded. Two honest
 * requests never share a nonce.
 */
export async function burnEnvelope(env: OwnerEnvelope): Promise<void> {
  const nonce = requestNonce(env);
  const db = await admin();
  const { error } = await db.from("nfc_owner_requests").insert({ owner: env.owner, nonce });
  if (error) {
    if (error.code === "23505") throw new Error("This request was already used — try again");
    throw new Error("Couldn't record this request — try again");
  }
  // Best-effort tidy-up; a failure here changes nothing.
  await db
    .from("nfc_owner_requests")
    .delete()
    .lt("seen_at", new Date(Date.now() - OWNER_REQUEST_TTL_MS).toISOString())
    .then(() => undefined, () => undefined);
}

/* ------------------------------ chain I/O ------------------------------- */

export function p2pkhFromPriv(priv: Uint8Array): string {
  const pubkey = ecc.pointFromScalar(priv, true);
  if (!pubkey) throw new Error("bad key");
  const address = payments.p2pkh({ pubkey, network: TXC_NETWORK }).address;
  if (!address) throw new Error("bad address");
  return address;
}

interface Utxo {
  txid: string;
  vout: number;
  value: number;
  /** False for a coin still in the mempool (explorer) or one this service just made (ledger). */
  confirmed: boolean;
}

async function utxos(address: string): Promise<Utxo[]> {
  const r = await fetch(`${MEMPOOL_API}/address/${address}/utxo`);
  if (!r.ok) throw new Error(`utxo lookup ${r.status}`);
  const list = (await r.json()) as { txid: string; vout: number; value: number; status?: { confirmed?: boolean } }[];
  if (!Array.isArray(list)) throw new Error("utxo lookup returned bad data");
  return list.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value, confirmed: u.status?.confirmed === true }));
}

/**
 * The pocket's coins as this service knows them now: the explorer's list minus
 * coins a payment seconds ago already spent, plus the change that payment
 * made. Raw hex for a remembered coin comes from the record, not the explorer.
 */
async function pocketCoins(
  address: string,
): Promise<{ list: Utxo[]; hexOf: (txid: string) => Promise<string> }> {
  const ledger = await pocketSpendsLedger();
  const view = await ledger.view(address);
  const gone = new Set(view.exclude);
  const seen = (await utxos(address)).filter((u) => !gone.has(`${u.txid}:${u.vout}`));
  const known: KnownCoin[] = view.known.filter(
    (k) => !seen.some((u) => u.txid === k.txid && u.vout === k.vout),
  );
  const hexes = new Map(known.map((k) => [k.txid, k.hex]));
  return {
    list: [...seen, ...known.map(({ txid, vout, value }) => ({ txid, vout, value, confirmed: false }))],
    hexOf: async (txid) => hexes.get(txid) ?? txHex(txid),
  };
}

async function txHex(txid: string): Promise<string> {
  const r = await fetch(`${MEMPOOL_API}/tx/${txid}/hex`);
  if (!r.ok) throw new Error(`tx lookup ${r.status}`);
  return (await r.text()).trim();
}

async function feeRate(): Promise<number> {
  try {
    const r = await fetch(`${MEMPOOL_API}/v1/fees/recommended`);
    if (!r.ok) return txcFeeRate(null);
    return txcFeeRate((await r.json()) as { halfHourFee?: number; minimumFee?: number });
  } catch {
    return txcFeeRate(null);
  }
}

async function broadcast(hex: string): Promise<string> {
  return submitTxcHex(hex);
}

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const url = process.env["TXC_RPC_URL"] ?? process.env["TXC_RPC_ADDRESS"];
  const user = process.env["TXC_RPC_USER"];
  const pass = process.env["TXC_RPC_PASS"] ?? process.env["TXC_RPC_PASSWORD"];
  if (!url || !user || !pass) throw new Error("TXC node not configured");
  const res = await fetch(url.startsWith("http") ? url : `https://${url}`, {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      authorization: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64"),
    },
    body: JSON.stringify({ jsonrpc: "1.0", id: "card", method, params }),
  });
  const j = (await res.json()) as { result: T; error: { message: string } | null };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

export function decimalToUnits(s: string | number): bigint {
  const str = String(s).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error("bad amount");
  const [w, f = ""] = str.split(".");
  if (f.length > 8 && /[1-9]/.test(f.slice(8))) throw new Error("amount has too many decimals");
  return BigInt(w ?? "0") * 100_000_000n + BigInt((f + "00000000").slice(0, 8));
}

/**
 * The pocket's TSD, available plus reserved, straight from the node. Throws
 * when the node cannot answer: an unknown balance is never treated as zero,
 * because a TXC-only sweep of a pocket that still holds TSD would strand it.
 * An address the node has never seen holds nothing.
 */
export async function tsdBalanceUnits(address: string): Promise<bigint> {
  try {
    const r = await rpc<{ balance: string; reserved?: string }>("omni_getbalance", [address, TSD_PROPERTY_ID]);
    return decimalToUnits(r.balance) + decimalToUnits(r.reserved ?? "0");
  } catch (e) {
    if (/address not found|does not exist|invalid address/i.test((e as Error).message ?? "")) return 0n;
    throw new Error("Couldn't read the card's TSD balance — try again in a moment");
  }
}

/** The token layer's verdict on a transaction, once it is in a block. */
export async function omniVerdict(
  txid: string,
): Promise<{ confirmed: boolean; valid: boolean | null; reason?: string; referenceaddress?: string; amount?: string; propertyid?: number }> {
  const tx = await rpc<{
    confirmations?: number;
    valid?: boolean;
    invalidreason?: string;
    referenceaddress?: string;
    amount?: string;
    propertyid?: number;
  }>("omni_gettransaction", [txid]);
  const confirmed = (tx.confirmations ?? 0) > 0;
  return {
    confirmed,
    valid: confirmed && typeof tx.valid === "boolean" ? tx.valid : null,
    reason: tx.invalidreason,
    referenceaddress: tx.referenceaddress,
    amount: tx.amount,
    propertyid: tx.propertyid,
  };
}

/** The most coins one card payment spends; a pocket is loaded as 2–8 coins. */
export const MAX_PAYMENT_INPUTS = 20;
export const MAX_SWEEP_INPUTS = 100;

type Prevout = VerifiedPrevout & { confirmed: boolean };

/**
 * Which coins pay one tap: ideally the one smallest confirmed coin that covers
 * the reference output and the fee on its own, so the pocket's other coins stay
 * free for the next tap; otherwise confirmed coins largest first, and only then
 * change this service made moments ago and the explorer has not confirmed yet.
 */
export function selectPaymentCoins(
  coins: readonly Prevout[],
  needFor: (inputCount: number) => bigint,
): Prevout[] | null {
  const confirmed = coins.filter((c) => c.confirmed).sort((a, b) => Number(a.value - b.value));
  const single = confirmed.find((c) => c.value >= needFor(1));
  if (single) return [single];
  const picked: Prevout[] = [];
  let total = 0n;
  const take = (c: Prevout) => {
    picked.push(c);
    total += c.value;
    return total >= needFor(picked.length);
  };
  for (const c of [...confirmed].reverse()) if (picked.length < MAX_PAYMENT_INPUTS && take(c)) return picked;
  const unconfirmed = coins.filter((c) => !c.confirmed).sort((a, b) => Number(b.value - a.value));
  for (const c of unconfirmed) if (picked.length < MAX_PAYMENT_INPUTS && take(c)) return picked;
  return null;
}

export type PocketSendOptions = {
  /** Send ALL TXC to `to` in one output (used when removing a card). */
  sweepAll?: boolean;
  /** The pocket address the key must derive; refused otherwise. */
  expectFrom?: string;
  /** Called with the signed transaction before it is submitted; throwing cancels the send. */
  beforeBroadcast?: (txid: string, inputs: string[], hex: string) => Promise<void>;
};

/**
 * Pay `units` TSD from the pocket to `to`. TXC change returns to the pocket.
 * Every coin is checked against its raw previous transaction, the fee is
 * recomputed from those verified values after signing, and a token send is
 * refused unless the node shows the pocket holds the TSD.
 */
export async function sendFromPocket(
  encKey: string,
  to: string,
  units: bigint,
  options: PocketSendOptions | boolean = {},
  legacyBeforeBroadcast?: (txid: string, inputs: string[]) => Promise<void>,
): Promise<string> {
  const opts: PocketSendOptions =
    typeof options === "boolean" ? { sweepAll: options, beforeBroadcast: legacyBeforeBroadcast } : options;
  if (/^txc1/i.test(to)) throw new Error("Token payments need a T… address");
  const priv = await decryptKey(encKey);
  try {
    const from = p2pkhFromPriv(priv);
    if (opts.expectFrom && from !== opts.expectFrom)
      throw new Error("The card's key does not match its pocket address, so nothing was sent.");
    const withToken = units > 0n;
    if (withToken && !opts.sweepAll) {
      const held = await tsdBalanceUnits(from);
      if (held < units) throw new Error("Card pocket does not hold enough TSD for this payment");
    }
    const pocketScript = payments.p2pkh({ address: from, network: TXC_NETWORK }).output;
    if (!pocketScript) throw new Error("bad address");
    const { list, hexOf } = await pocketCoins(from);
    if (list.length === 0) throw new Error("Card pocket has no TXC for the network fee");
    const verified: Prevout[] = [];
    for (const u of list) {
      const hex = await hexOf(u.txid);
      verified.push({ ...verifyPrevout(u.txid, u.vout, hex, { script: new Uint8Array(pocketScript), value: u.value }), confirmed: u.confirmed });
    }
    const rate = await feeRate();
    const outs = opts.sweepAll ? 1 : 2;
    const feeFor = (n: number) => BigInt(Math.ceil((11 + n * TXC_P2PKH_INPUT_VB + outs * 34 + (withToken ? 32 : 0)) * rate));
    let picked: Prevout[];
    if (opts.sweepAll) {
      picked = [...verified].sort((a, b) => Number(b.value - a.value)).slice(0, MAX_SWEEP_INPUTS);
    } else {
      const chosen = selectPaymentCoins(verified, (n) => BigInt(DUST) + feeFor(n));
      if (!chosen) throw new Error("Card pocket needs a little more TXC for the network fee");
      picked = chosen;
    }
    const total = picked.reduce((s, u) => s + u.value, 0n);
    let fee = feeFor(picked.length);
    const psbt = new Psbt({ network: TXC_NETWORK, maximumFeeRate: 10_000_000 });
    const hexByTxid = new Map<string, string>();
    for (const u of picked) {
      const hex = await hexOf(u.txid);
      hexByTxid.set(u.txid, hex);
      psbt.addInput({ hash: u.txid, index: u.vout, nonWitnessUtxo: Buffer.from(hex, "hex") });
    }
    if (opts.sweepAll) {
      const value = total - fee;
      if (value < BigInt(DUST)) throw new Error("Not enough TXC to cover the fee");
      psbt.addOutput({ address: to, value });
    } else {
      const change = total - BigInt(DUST) - fee;
      if (change < 0n) throw new Error("Card pocket needs a little more TXC for the network fee");
      psbt.addOutput({ address: to, value: BigInt(DUST) });
      if (change >= BigInt(DUST)) psbt.addOutput({ address: from, value: change });
      else fee += change; // dust change goes to the miners, as the shared builder does
    }
    if (withToken) {
      const script = payments.embed({
        data: [buildSimpleSendPayload(TSD_PROPERTY_ID, units)],
      }).output;
      if (!script) throw new Error("bad token payload");
      psbt.addOutput({ script, value: 0n });
    }
    const pubkey = ecc.pointFromScalar(priv, true);
    if (!pubkey) throw new Error("bad key");
    for (let i = 0; i < picked.length; i++) {
      psbt.signInput(i, { publicKey: pubkey, sign: (h: Uint8Array) => ecc.sign(h, priv) } as never);
    }
    psbt.finalizeAllInputs();
    const tx = psbt.extractTransaction();
    const hex = tx.toHex();
    // The fee the network will take, from verified values, must be the planned one.
    const real = actualFee(hex, picked);
    assertSaneFee({ feeSats: real.feeSats, vsize: real.vsize, intendedFeeSats: fee });
    const inputs = picked.map((u) => `${u.txid}:${u.vout}`);
    await opts.beforeBroadcast?.(tx.getId(), inputs, hex);
    const ledger = await pocketSpendsLedger();
    try {
      const txid = await broadcast(hex);
      // Remember what this spent and the change it made, for the next tap.
      await ledger.note(from, hex).catch(() => undefined);
      return txid;
    } catch (e) {
      // The network sees the coins differently: drop our record of them.
      if (isCoinConflict(e)) await ledger.forget(from).catch(() => undefined);
      // Not confirmed either way: the transaction may be out there, so its
      // coins are treated as spent until the record expires.
      else if (e instanceof TxcBroadcastUncertainError) await ledger.note(from, hex).catch(() => undefined);
      throw e;
    }
  } finally {
    priv.fill(0);
  }
}

/* ------------------------------- NectarPay ------------------------------ */

const NECTAR = "https://nectar-pay.com/api/public/v1/pay";

export interface ResolvedInvoice {
  merchant: string;
  usd: number;
  address: string;
  units: bigint;
}

export async function resolveTsdInvoice(
  invoiceId: string,
  nonce: string,
): Promise<ResolvedInvoice> {
  const url = `${NECTAR}/${encodeURIComponent(invoiceId)}?t=${encodeURIComponent(nonce)}`;
  const r = await fetch(url, {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error("Invoice not found");
  const inv = (await r.json()) as {
    status: string;
    currency: string;
    fiat_amount: number;
    merchant?: { name?: string };
    options?: { chain: string; tokenSymbol: string | null; key: string }[];
  };
  if (inv.status !== "pending") throw new Error(`Invoice is ${inv.status}`);
  if (String(inv.currency).toUpperCase() !== "USD") throw new Error("Card pays USD invoices only");
  const opt = (inv.options ?? []).find(
    (o) => /^txc/i.test(o.chain) && (o.tokenSymbol ?? "").toUpperCase() === "TSD",
  );
  if (!opt) throw new Error("This merchant doesn't accept TSD");
  const s = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ option: opt.key }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!s.ok) throw new Error("Couldn't select TSD on the invoice");
  const sel = (await s.json()) as {
    address: string;
    crypto_amount: string | number;
    fiat_amount: number;
  };
  const units = decimalToUnits(sel.crypto_amount);
  if (units <= 0n) throw new Error("Bad invoice amount");
  const usd = validateCardAmount(units, Number(sel.fiat_amount ?? inv.fiat_amount));
  // Also compare the selected crypto amount to the original invoice total.
  validateCardAmount(units, Number(inv.fiat_amount));
  return { merchant: inv.merchant?.name ?? "a merchant", usd, address: sel.address, units };
}

/* ------------------------------- Telegram ------------------------------- */

/** The bot's own token (from BotFather). When set, Telegram is called directly, with no gateway in between. */
function telegramBotToken(): string | undefined {
  return process.env["TELEGRAM_BOT_TOKEN"] || undefined;
}

export async function tg(method: string, body: unknown): Promise<unknown> {
  const botToken = telegramBotToken();
  const lk = process.env["LOVABLE_API_KEY"];
  const tk = process.env["TELEGRAM_API_KEY"];
  if (!botToken && (!lk || !tk)) throw new Error("Telegram not configured");
  const r = botToken
    ? await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    : await fetch(`https://connector-gateway.lovable.dev/telegram/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${lk}`,
          "X-Connection-Api-Key": tk!,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
  const t = await r.text();
  if (!r.ok) {
    // Never log the request URL here: in direct mode it contains the bot token.
    console.error(`telegram ${method} [${r.status}]: ${t}`);
    throw new Error(`Telegram ${method} failed [${r.status}]`);
  }
  return JSON.parse(t);
}

export function telegramWebhookSecret(): string {
  return createHash("sha256")
    .update(`telegram-webhook:${telegramBotToken() ?? process.env["TELEGRAM_API_KEY"] ?? ""}`)
    .digest("base64url");
}

export const fmtUsd = (n: number) => `$${n.toFixed(2)}`;

/* ------------------------------- payments ------------------------------- */

export type PaymentResult = {
  status: string;
  txid?: string;
  reason?: string;
  /**
   * How far the money has got. "txc_accepted": the TXC network took the
   * transaction (the token layer judges it only once it is in a block);
   * "tsd_settled": the token layer confirmed the TSD moved; "tsd_rejected":
   * it refused the TSD part although the TXC moved.
   */
  settlement?: "txc_accepted" | "tsd_settled" | "tsd_rejected";
};

/** How long an attempt may go without a saved txid before it is known to have died before submitting. */
export const ATTEMPT_STALE_MS = 2 * 60 * 1000;

type PaymentRow = {
  id: string;
  card_id: string;
  pay_to: string;
  amount_units: number | string;
  status: string;
  txid: string | null;
  created_at: string;
  attempt_at?: string | null;
  attempt_inputs?: string[] | null;
  tsd_valid?: boolean | null;
};

/**
 * A pending payment with no saved txid was never submitted: the txid is saved
 * before the submit. Once its attempt is older than the claim window (or it
 * was never claimed and is older than the window) it is known to have died,
 * and the row is released so it stops blocking the card. Returns the result
 * to report, or null when the row is still live.
 */
export async function releaseStalePending(
  p: PaymentRow,
  db: Awaited<ReturnType<typeof admin>>,
  now = Date.now(),
): Promise<PaymentResult | null> {
  if (p.status !== "pending" || p.txid) return null;
  const since = p.attempt_at ? Date.parse(p.attempt_at) : Date.parse(p.created_at);
  if (!(now - since > ATTEMPT_STALE_MS)) return null;
  const reason = "The payment was not submitted; nothing was sent.";
  await db
    .from("nfc_card_payments")
    .update({ status: "failed", reason, decided_at: new Date(now).toISOString() })
    .eq("id", p.id)
    .eq("status", "pending")
    .is("txid", null);
  return { status: "failed", reason };
}

/** Send a payment row that is already claimed as 'pending'. Never throws. */
export async function executePayment(paymentId: string): Promise<PaymentResult> {
  const db = await admin();
  const { data: p } = await db.from("nfc_card_payments").select("*").eq("id", paymentId).single();
  if (!p) return { status: "failed", reason: "payment missing" };
  const row = p as unknown as PaymentRow;
  if (row.status !== "pending") return { status: "declined", reason: "payment not authorized" };
  // An attempted payment is read-only until its exact tx is found. Never sign it twice.
  if (row.txid) {
    try {
      if (await findBroadcastTx(row.txid)) {
        await db
          .from("nfc_card_payments")
          .update({ status: "paid", decided_at: new Date().toISOString() })
          .eq("id", row.id)
          .eq("status", "pending");
        return { status: "paid", txid: row.txid, settlement: "txc_accepted" };
      }
    } catch {
      /* keep the existing spending reservation */
    }
    // Safe exit: release only when the exact tx is absent AND every coin it
    // used is still unspent (mempool-aware), judged from when the attempt was
    // made, not from when the invoice was created. Any doubt keeps the reservation.
    const inputs = row.attempt_inputs ?? [];
    const attemptedAt = Date.parse(row.attempt_at ?? row.created_at);
    if (inputs.length > 0 && (await recheckTxcAttempt(row.txid, inputs, attemptedAt)) === "not-sent") {
      const reason = "TXC did not accept this payment; nothing was sent.";
      await db
        .from("nfc_card_payments")
        .update({ status: "failed", reason, decided_at: new Date().toISOString() })
        .eq("id", row.id)
        .eq("status", "pending")
        .eq("txid", row.txid);
      return { status: "failed", txid: row.txid, reason };
    }
    return {
      status: "sending",
      txid: row.txid,
      reason: "Sending was not confirmed; do not pay this invoice again.",
    };
  }
  const { data: card } = await db
    .from("nfc_cards")
    .select("status, enabled, pocket_address")
    .eq("id", row.card_id)
    .single();
  if (card?.status !== "active" || card.enabled === false) {
    const reason = card?.enabled === false ? "Card is turned off in the wallet" : "card not active";
    await db
      .from("nfc_card_payments")
      .update({ status: "declined", reason, decided_at: new Date().toISOString() })
      .eq("id", row.id)
      .eq("status", "pending")
      .is("txid", null);
    return { status: "declined", reason };
  }
  // One payment at a time per pocket in this process; the database claim
  // below is what holds across processes.
  const ledger = await pocketSpendsLedger();
  return ledger.run(card.pocket_address, () => sendPayment(row, card.pocket_address, db));
}

async function sendPayment(
  p: PaymentRow,
  pocketAddress: string,
  db: Awaited<ReturnType<typeof admin>>,
): Promise<PaymentResult> {
  // The atomic step: the card must still be active and on, and no other
  // attempt on it may be in flight, at the moment this service commits to signing.
  const { data: claim, error: claimError } = await db.rpc("card_claim_payment", { p_payment_id: p.id });
  if (claimError) return { status: "sending", reason: "Could not reserve this payment. Check this invoice before trying again." };
  if (claim === "card_off") {
    const reason = "Card is turned off in the wallet";
    await db
      .from("nfc_card_payments")
      .update({ status: "declined", reason, decided_at: new Date().toISOString() })
      .eq("id", p.id)
      .eq("status", "pending")
      .is("txid", null);
    return { status: "declined", reason };
  }
  if (claim === "busy") return { status: "sending", reason: "Another payment on this card is still being sent." };
  if (claim !== "ok") return { status: "declined", reason: "payment not authorized" };

  const { data: k } = await db
    .from("nfc_card_keys")
    .select("enc_key")
    .eq("card_id", p.card_id)
    .single();
  if (!k) {
    await db
      .from("nfc_card_payments")
      .update({ status: "declined", reason: "card not active", decided_at: new Date().toISOString() })
      .eq("id", p.id);
    return { status: "declined", reason: "card not active" };
  }
  let attemptedTxid: string | null = null;
  let savingAttempt = false;
  try {
    const txid = await sendFromPocket(k.enc_key, p.pay_to, BigInt(p.amount_units), {
      expectFrom: pocketAddress,
      beforeBroadcast: async (localTxid, inputs) => {
        savingAttempt = true;
        const { data: claimed, error } = await db
          .from("nfc_card_payments")
          .update({ txid: localTxid, attempt_inputs: inputs, attempt_at: new Date().toISOString() })
          .eq("id", p.id)
          .eq("status", "pending")
          .is("txid", null)
          .select("id")
          .maybeSingle();
        if (error && (error as { code?: string }).code) {
          // A definite database error: the row was not claimed and nothing was submitted.
          savingAttempt = false;
          throw new Error("Could not save this payment attempt. Nothing was submitted.");
        }
        if (error || !claimed)
          throw new Error("Could not save this payment attempt. Nothing was submitted.");
        attemptedTxid = localTxid;
        savingAttempt = false;
      },
    });
    await db
      .from("nfc_card_payments")
      .update({ status: "paid", txid, decided_at: new Date().toISOString() })
      .eq("id", p.id)
      .eq("status", "pending");
    return { status: "paid", txid, settlement: "txc_accepted" };
  } catch (e) {
    if (e instanceof TxcBroadcastRejectedError) {
      // Node refused it and the exact tx is absent: release invoice and daily limit.
      const reason = e.message.slice(0, 200);
      await db
        .from("nfc_card_payments")
        .update({ status: "failed", reason, decided_at: new Date().toISOString() })
        .eq("id", p.id)
        .eq("status", "pending")
        .eq("txid", e.txid);
      return { status: "failed", txid: e.txid, reason };
    }
    if (e instanceof TxcBroadcastUncertainError) {
      // 'pending' already counts toward limits and prevents paying this invoice again.
      return {
        status: "sending",
        txid: e.txid,
        reason: "Sending was not confirmed; do not pay this invoice again.",
      };
    }
    if (attemptedTxid)
      return {
        status: "sending",
        txid: attemptedTxid,
        reason: "Payment result could not be saved. Check this transaction before trying again.",
      };
    if (savingAttempt)
      return {
        status: "sending",
        reason: "Payment attempt could not be confirmed. Check this invoice before trying again.",
      };
    const reason = (e as Error).message.slice(0, 200);
    await db
      .from("nfc_card_payments")
      .update({ status: "failed", reason, decided_at: new Date().toISOString() })
      .eq("id", p.id)
      .eq("status", "pending")
      .is("txid", null);
    return { status: "failed", reason };
  }
}

/**
 * For a paid tap: has the token layer confirmed the TSD moved? Asked of the
 * node until it answers, then kept on the row. Never changes `status`: the
 * TXC did move; what this records is whether the TSD did too.
 */
export async function settlementOf(
  p: Pick<PaymentRow, "id" | "status" | "txid" | "tsd_valid">,
  db: Awaited<ReturnType<typeof admin>>,
): Promise<PaymentResult["settlement"] | undefined> {
  if (p.status !== "paid" || !p.txid) return undefined;
  if (p.tsd_valid === true) return "tsd_settled";
  if (p.tsd_valid === false) return "tsd_rejected";
  try {
    const v = await omniVerdict(p.txid);
    if (v.valid === null) return "txc_accepted";
    await db
      .from("nfc_card_payments")
      .update({ tsd_valid: v.valid, reason: v.valid ? undefined : `TSD not accepted: ${v.reason ?? "invalid"}`.slice(0, 200) })
      .eq("id", p.id);
    return v.valid ? "tsd_settled" : "tsd_rejected";
  } catch {
    return "txc_accepted";
  }
}

export async function spentLast24h(cardId: string): Promise<number> {
  const db = await admin();
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const { data } = await db
    .from("nfc_card_payments")
    .select("amount_units")
    .eq("card_id", cardId)
    .in("status", ["paid", "pending"])
    .gte("created_at", since);
  return (data ?? []).reduce((s, r) => s + Number(r.amount_units) / 100_000_000, 0);
}
