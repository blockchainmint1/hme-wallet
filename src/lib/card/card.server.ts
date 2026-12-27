/**
 * Tap-card service (server side). We are the card service: the backend holds
 * ONLY the card pocket's key (its own branch, m/44'/696969'/1107'/0/N), encrypted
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
  const ours = new Set(view.known.map((k) => `${k.txid}:${k.vout}`));
  // Unconfirmed coins the explorer lists are spendable only when this service
  // made them (change from a payment the network accepted); anything else
  // unconfirmed is someone else's transaction and waits for a block.
  const seen = (await utxos(address)).filter(
    (u) => !gone.has(`${u.txid}:${u.vout}`) && (u.confirmed || ours.has(`${u.txid}:${u.vout}`)),
  );
  const known: KnownCoin[] = view.known.filter(
    (k) => !seen.some((u) => u.txid === k.txid && u.vout === k.vout),
  );
  const hexes = new Map(view.known.map((k) => [k.txid, k.hex]));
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

export type PocketTsd = {
  /** Spendable now. */
  available: bigint;
  /** Held by the token layer (a pending trade or send): not spendable, still the owner's. */
  reserved: bigint;
};

/**
 * The pocket's TSD straight from the node, available and reserved kept apart.
 * Throws when the node cannot answer or answers in an unexpected shape: an
 * unknown balance is never treated as zero, because a TXC-only sweep of a
 * pocket that still holds TSD would strand it. An address the node has never
 * seen holds nothing.
 */
export async function tsdPocketBalance(address: string): Promise<PocketTsd> {
  let r: { balance?: unknown; reserved?: unknown };
  try {
    r = await rpc<{ balance?: unknown; reserved?: unknown }>("omni_getbalance", [address, TSD_PROPERTY_ID]);
  } catch (e) {
    if (/address not found|does not exist|invalid address/i.test((e as Error).message ?? "")) return { available: 0n, reserved: 0n };
    throw new Error("Couldn't read the card's TSD balance — try again in a moment");
  }
  if (!r || typeof r !== "object" || typeof r.balance !== "string" || (r.reserved !== undefined && typeof r.reserved !== "string"))
    throw new Error("Couldn't read the card's TSD balance — the node answered in an unexpected form");
  try {
    return { available: decimalToUnits(r.balance), reserved: decimalToUnits(r.reserved ?? "0") };
  } catch {
    throw new Error("Couldn't read the card's TSD balance — the node answered in an unexpected form");
  }
}

/** Available plus reserved: everything the pocket owns. Kept for callers that only size a pocket. */
export async function tsdBalanceUnits(address: string): Promise<bigint> {
  const b = await tsdPocketBalance(address);
  return b.available + b.reserved;
}

export type OmniVerdict = {
  confirmed: boolean;
  valid: boolean | null;
  reason?: string;
  txid?: string;
  sendingaddress?: string;
  referenceaddress?: string;
  amount?: string;
  propertyid?: number;
};

/** The token layer's verdict on a transaction, once it is in a block, with what it says the transfer was. */
export async function omniVerdict(txid: string): Promise<OmniVerdict> {
  const tx = await rpc<{
    txid?: string;
    confirmations?: number;
    valid?: boolean;
    invalidreason?: string;
    sendingaddress?: string;
    referenceaddress?: string;
    amount?: string;
    propertyid?: number;
  }>("omni_gettransaction", [txid]);
  const confirmed = (tx.confirmations ?? 0) > 0;
  return {
    confirmed,
    valid: confirmed && typeof tx.valid === "boolean" ? tx.valid : null,
    reason: tx.invalidreason,
    txid: tx.txid,
    sendingaddress: tx.sendingaddress,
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

export type PocketSendResult = {
  txid: string;
  /** Coins left in the pocket that this transfer did not carry (sweeps carry at most MAX_SWEEP_INPUTS). */
  remainingInputs: number;
};

/**
 * Pay `units` TSD from the pocket to `to`. TXC change returns to the pocket.
 * Every coin is checked against its raw previous transaction, the fee is
 * recomputed from those verified values after signing, a token send is
 * refused unless the node shows the pocket's AVAILABLE TSD covers it, and the
 * coins are reserved in the shared ledger before the bytes leave this process.
 */
export async function sendFromPocket(
  encKey: string,
  to: string,
  units: bigint,
  options: PocketSendOptions | boolean = {},
  legacyBeforeBroadcast?: (txid: string, inputs: string[]) => Promise<void>,
): Promise<string> {
  return (await sendFromPocketDetailed(encKey, to, units, options, legacyBeforeBroadcast)).txid;
}

export async function sendFromPocketDetailed(
  encKey: string,
  to: string,
  units: bigint,
  options: PocketSendOptions | boolean = {},
  legacyBeforeBroadcast?: (txid: string, inputs: string[]) => Promise<void>,
): Promise<PocketSendResult> {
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
      const held = await tsdPocketBalance(from);
      if (held.available < units) throw new Error("Card pocket does not hold enough TSD for this payment");
    }
    const pocketScript = payments.p2pkh({ address: from, network: TXC_NETWORK }).output;
    if (!pocketScript) throw new Error("bad address");
    const { list, hexOf } = await pocketCoins(from);
    if (list.length === 0) throw new Error("Card pocket has no TXC for the network fee");
    // Only verified, distinct coins enter selection.
    const verified: Prevout[] = [];
    const seen = new Set<string>();
    for (const u of list) {
      const key = `${u.txid}:${u.vout}`;
      if (seen.has(key)) throw new Error("The same coin was listed twice, so nothing was sent.");
      seen.add(key);
      const hex = await hexOf(u.txid);
      verified.push({ ...verifyPrevout(u.txid, u.vout, hex, { script: new Uint8Array(pocketScript), value: u.value }), confirmed: u.confirmed });
    }
    const rate = await feeRate();
    const outs = opts.sweepAll ? 1 : 2;
    const feeFor = (n: number) => BigInt(Math.ceil((11 + n * TXC_P2PKH_INPUT_VB + outs * 34 + (withToken ? 32 : 0)) * rate));
    let picked: Prevout[];
    let remainingInputs = 0;
    if (opts.sweepAll) {
      const sorted = [...verified].sort((a, b) => Number(b.value - a.value));
      picked = sorted.slice(0, MAX_SWEEP_INPUTS);
      remainingInputs = sorted.length - picked.length;
    } else {
      const chosen = selectPaymentCoins(verified, (n) => BigInt(DUST) + feeFor(n));
      if (!chosen) throw new Error("Card pocket needs a little more TXC for the network fee");
      picked = chosen;
    }
    const total = picked.reduce((s, u) => s + u.value, 0n);
    let fee = feeFor(picked.length);
    const psbt = new Psbt({ network: TXC_NETWORK, maximumFeeRate: 10_000_000 });
    for (const u of picked) {
      const hex = await hexOf(u.txid);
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
    const localTxid = tx.getId();
    // The coins are held in the shared ledger before anything else happens.
    const ledger = await pocketSpendsLedger();
    await ledger.reserve(from, hex);
    try {
      await opts.beforeBroadcast?.(localTxid, inputs, hex);
    } catch (e) {
      // Nothing was submitted: the hold is released.
      await ledger.release(localTxid).catch(() => undefined);
      throw e;
    }
    try {
      const txid = await broadcast(hex);
      await ledger.submitted(txid);
      return { txid, remainingInputs };
    } catch (e) {
      // The node refused the bytes, or sees the coins differently: this hold is released; the others stand.
      if (e instanceof TxcBroadcastRejectedError || isCoinConflict(e)) await ledger.release(localTxid).catch(() => undefined);
      // Not confirmed either way: the transaction may be out there, so the hold stays until the network settles it.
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

type NectarInvoice = {
  status: string;
  currency: string;
  fiat_amount: number;
  merchant?: { name?: string };
  options?: { chain: string; tokenSymbol: string | null; key: string }[];
};

function invoiceUrl(invoiceId: string, nonce: string | null | undefined): string {
  const base = `${NECTAR}/${encodeURIComponent(invoiceId)}`;
  return nonce ? `${base}?t=${encodeURIComponent(nonce)}` : base;
}

async function readInvoice(invoiceId: string, nonce: string | null | undefined): Promise<NectarInvoice> {
  const r = await fetch(invoiceUrl(invoiceId, nonce), {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) throw new Error("Invoice not found");
  const inv = (await r.json()) as NectarInvoice;
  if (!inv || typeof inv !== "object" || typeof inv.status !== "string") throw new Error("Invoice could not be read");
  return inv;
}

export async function resolveTsdInvoice(
  invoiceId: string,
  nonce: string,
): Promise<ResolvedInvoice> {
  const inv = await readInvoice(invoiceId, nonce);
  if (inv.status !== "pending") throw new Error(`Invoice is ${inv.status}`);
  if (String(inv.currency).toUpperCase() !== "USD") throw new Error("Card pays USD invoices only");
  const opt = (inv.options ?? []).find(
    (o) => /^txc/i.test(o.chain) && (o.tokenSymbol ?? "").toUpperCase() === "TSD",
  );
  if (!opt) throw new Error("This merchant doesn't accept TSD");
  const s = await fetch(invoiceUrl(invoiceId, nonce), {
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
  if (typeof sel.address !== "string" || !/^T[1-9A-HJ-NP-Za-km-z]{25,40}$/.test(sel.address))
    throw new Error("The invoice names an address this card cannot pay");
  const units = decimalToUnits(sel.crypto_amount);
  if (units <= 0n) throw new Error("Bad invoice amount");
  const usd = validateCardAmount(units, Number(sel.fiat_amount ?? inv.fiat_amount));
  // Also compare the selected crypto amount to the original invoice total.
  validateCardAmount(units, Number(inv.fiat_amount));
  return { merchant: inv.merchant?.name ?? "a merchant", usd, address: sel.address, units };
}

/**
 * Right before the service signs, the invoice is read again: it must still be
 * open, still in USD, still for the amount the row was created with, and
 * still payable in TSD. A tap approved on Telegram minutes later never pays
 * an invoice that has since expired, changed or been paid another way.
 */
export async function assertInvoiceStillPayable(
  invoiceId: string,
  nonce: string | null | undefined,
  expected: { usd: number },
): Promise<void> {
  const inv = await readInvoice(invoiceId, nonce);
  if (inv.status !== "pending") throw new Error(`Invoice is ${inv.status}; nothing was sent`);
  if (String(inv.currency).toUpperCase() !== "USD") throw new Error("Invoice currency changed; nothing was sent");
  if (!(Math.abs(Number(inv.fiat_amount) - expected.usd) < 0.005)) throw new Error("Invoice amount changed; nothing was sent");
  if (!(inv.options ?? []).some((o) => /^txc/i.test(o.chain) && (o.tokenSymbol ?? "").toUpperCase() === "TSD"))
    throw new Error("Invoice no longer accepts TSD; nothing was sent");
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

/**
 * The secret Telegram must present on every webhook call: TELEGRAM_WEBHOOK_SECRET
 * when set, otherwise derived from the bot's own token. With neither there is
 * no secret, and the webhook refuses every call: a service that cannot name
 * its bot cannot tell Telegram from anyone else.
 */
export function telegramWebhookSecret(): string | null {
  const explicit = process.env["TELEGRAM_WEBHOOK_SECRET"];
  if (explicit && explicit.length >= 16) return explicit;
  const token = telegramBotToken();
  if (!token) return null;
  return createHash("sha256").update(`telegram-webhook:${token}`).digest("base64url");
}

export const fmtUsd = (n: number) => `$${n.toFixed(2)}`;

/* ------------------------------- payments ------------------------------- */

export type Settlement = "txc_accepted" | "tsd_settled" | "tsd_rejected";

export type PaymentResult = {
  status: string;
  txid?: string;
  reason?: string;
  /**
   * How far the money has got. "txc_accepted": the TXC network took the
   * transaction (the token layer judges it only once it is in a block);
   * "tsd_settled": the token layer confirmed exactly this transfer moved;
   * "tsd_rejected": it refused the TSD part although the TXC moved, or the
   * confirmed transfer is not the one this payment intended.
   */
  settlement?: Settlement;
};

/** How long an attempt may go without a saved txid before it is known to have died before submitting. */
export const ATTEMPT_STALE_MS = 2 * 60 * 1000;

type PaymentRow = {
  id: string;
  card_id: string;
  pay_to: string;
  amount_units: number | string;
  usd?: number | string;
  invoice_id?: string;
  invoice_nonce?: string | null;
  status: string;
  txid: string | null;
  created_at: string;
  attempt_at?: string | null;
  attempt_token?: string | null;
  attempt_inputs?: string[] | null;
  tsd_valid?: boolean | null;
};

type Db = Awaited<ReturnType<typeof admin>>;

/** A write that must change exactly the row it names: anything else is reported as not done. */
async function fencedUpdate(
  db: Db,
  patch: Record<string, unknown>,
  where: { id: string; token?: string | null; status?: string; txidIs?: string | null; attemptAt?: string | null },
): Promise<boolean> {
  let q = db.from("nfc_card_payments").update(patch as never).eq("id", where.id);
  if (where.status) q = q.eq("status", where.status);
  if (where.token !== undefined) q = where.token === null ? q.is("attempt_token", null) : q.eq("attempt_token", where.token);
  if (where.txidIs !== undefined) q = where.txidIs === null ? q.is("txid", null) : q.eq("txid", where.txidIs);
  if (where.attemptAt !== undefined) q = where.attemptAt === null ? q.is("attempt_at", null) : q.eq("attempt_at", where.attemptAt);
  const { data, error } = await q.select("id");
  if (error) return false;
  return Array.isArray(data) && data.length === 1;
}

/**
 * A pending payment with no saved txid was never submitted: the txid is saved
 * before the submit. Once its attempt is older than the claim window (or it
 * was never claimed and is older than the window) it is known to have died,
 * and the row is released so it stops blocking the card. The release names
 * the attempt it read (its time and token) and counts the rows it changed: a
 * fresh claim taken in between is left alone, and a write that did not happen
 * is not reported as a failure of the payment. Returns the result to report,
 * or null when the row is still live or the release could not be confirmed.
 */
export async function releaseStalePending(
  p: PaymentRow,
  db: Db,
  now = Date.now(),
): Promise<PaymentResult | null> {
  if (p.status !== "pending" || p.txid) return null;
  const since = p.attempt_at ? Date.parse(p.attempt_at) : Date.parse(p.created_at);
  if (!(now - since > ATTEMPT_STALE_MS)) return null;
  const reason = "The payment was not submitted; nothing was sent.";
  const done = await fencedUpdate(
    db,
    { status: "failed", reason, decided_at: new Date(now).toISOString() },
    { id: p.id, status: "pending", txidIs: null, attemptAt: p.attempt_at ?? null, token: p.attempt_token ?? null },
  );
  return done ? { status: "failed", reason } : null;
}

const SENDING_UNCONFIRMED = "Sending was not confirmed; do not pay this invoice again.";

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
        const done = await fencedUpdate(
          db,
          { status: "paid", decided_at: new Date().toISOString() },
          { id: row.id, status: "pending", txidIs: row.txid },
        );
        return done
          ? { status: "paid", txid: row.txid, settlement: "txc_accepted" }
          : { status: "sending", txid: row.txid, reason: "The payment was sent; its record could not be updated yet." };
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
      const done = await fencedUpdate(
        db,
        { status: "failed", reason, decided_at: new Date().toISOString() },
        { id: row.id, status: "pending", txidIs: row.txid },
      );
      if (done) {
        const ledger = await pocketSpendsLedger();
        await ledger.release(row.txid).catch(() => undefined);
        return { status: "failed", txid: row.txid, reason };
      }
    }
    return { status: "sending", txid: row.txid, reason: SENDING_UNCONFIRMED };
  }
  const { data: card } = await db
    .from("nfc_cards")
    .select("status, enabled, pocket_address, removing_since")
    .eq("id", row.card_id)
    .single();
  if (!card) return { status: "declined", reason: "card not active" };
  // One payment at a time per pocket in this process; the database claim
  // below is what holds across processes, and it is what declines a row
  // whose card has been turned off.
  const ledger = await pocketSpendsLedger();
  return ledger.run(card.pocket_address, () => sendPayment(row, card.pocket_address, db));
}

type Claim = { result: string; token?: string; lifecycle?: number };

function readClaim(data: unknown): Claim | null {
  if (!data || typeof data !== "object") return null;
  const c = data as { result?: unknown; token?: unknown; lifecycle?: unknown };
  if (typeof c.result !== "string") return null;
  if (c.result === "ok" && typeof c.token !== "string") return null;
  return { result: c.result, token: typeof c.token === "string" ? c.token : undefined, lifecycle: typeof c.lifecycle === "number" ? c.lifecycle : undefined };
}

async function sendPayment(p: PaymentRow, pocketAddress: string, db: Db): Promise<PaymentResult> {
  // The atomic step: the card must still be active, on and not being removed,
  // and no other attempt on it may be in flight, at the moment this service
  // commits to signing. The claim hands back a token; every later write to
  // this attempt names it, so a worker that outlived its claim changes nothing.
  const { data: claimData, error: claimError } = await db.rpc("card_claim_payment", { p_payment_id: p.id });
  if (claimError) return { status: "sending", reason: "Could not reserve this payment. Check this invoice before trying again." };
  const claim = readClaim(claimData);
  if (!claim) return { status: "sending", reason: "The card service is being updated. Check this invoice before trying again." };
  if (claim.result === "card_off") return { status: "declined", reason: "Card is turned off in the wallet" };
  if (claim.result === "busy") return { status: "sending", reason: "Another payment on this card is still being sent." };
  if (claim.result !== "ok" || !claim.token) return { status: "declined", reason: "payment not authorized" };
  const token = claim.token;
  const fenced = (patch: Record<string, unknown>, more: { txidIs?: string | null } = {}) =>
    fencedUpdate(db, patch, { id: p.id, status: "pending", token, ...more });

  const { data: k } = await db
    .from("nfc_card_keys")
    .select("enc_key")
    .eq("card_id", p.card_id)
    .single();
  if (!k) {
    await fenced({ status: "declined", reason: "card not active", decided_at: new Date().toISOString() }, { txidIs: null });
    return { status: "declined", reason: "card not active" };
  }
  // The invoice is re-read right before signing: it must still be the one the row was made for.
  if (p.invoice_id) {
    try {
      await assertInvoiceStillPayable(p.invoice_id, p.invoice_nonce, { usd: Number(p.usd ?? Number.NaN) });
    } catch (e) {
      const reason = (e as Error).message.slice(0, 200);
      await fenced({ status: "declined", reason, decided_at: new Date().toISOString() }, { txidIs: null });
      return { status: "declined", reason };
    }
  }
  let attemptedTxid: string | null = null;
  let savingAttempt = false;
  try {
    const txid = await sendFromPocket(k.enc_key, p.pay_to, BigInt(p.amount_units), {
      expectFrom: pocketAddress,
      beforeBroadcast: async (localTxid, inputs) => {
        savingAttempt = true;
        // The attempt is written against the claim token and must change exactly one row.
        const saved = await fenced({ txid: localTxid, attempt_inputs: inputs, attempt_at: new Date().toISOString() }, { txidIs: null });
        if (!saved) {
          // The row is no longer this worker's attempt (or the write failed): nothing is submitted.
          savingAttempt = false;
          throw new PaymentAttemptLostError();
        }
        attemptedTxid = localTxid;
        savingAttempt = false;
      },
    });
    const done = await fenced({ status: "paid", txid, decided_at: new Date().toISOString() }, { txidIs: txid });
    if (!done)
      return { status: "sending", txid, reason: "The payment was sent; its record could not be updated yet." };
    return { status: "paid", txid, settlement: "txc_accepted" };
  } catch (e) {
    if (e instanceof PaymentAttemptLostError) {
      // Fenced write refused: this worker no longer owns the attempt. Report only what is certain.
      return { status: "sending", reason: "Could not save this payment attempt. Check this invoice before trying again." };
    }
    if (e instanceof TxcBroadcastRejectedError) {
      // Node refused it and the exact tx is absent: release invoice and daily limit.
      const reason = e.message.slice(0, 200);
      const done = await fenced({ status: "failed", reason, decided_at: new Date().toISOString() }, { txidIs: e.txid });
      return done ? { status: "failed", txid: e.txid, reason } : { status: "sending", txid: e.txid, reason: SENDING_UNCONFIRMED };
    }
    if (e instanceof TxcBroadcastUncertainError) {
      // 'pending' already counts toward limits and prevents paying this invoice again.
      return { status: "sending", txid: e.txid, reason: SENDING_UNCONFIRMED };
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
    const done = await fenced({ status: "failed", reason, decided_at: new Date().toISOString() }, { txidIs: null });
    return done ? { status: "failed", reason } : { status: "sending", reason: "Check this invoice before trying again." };
  }
}

class PaymentAttemptLostError extends Error {
  constructor() {
    super("Could not save this payment attempt. Nothing was submitted.");
    this.name = "PaymentAttemptLostError";
  }
}

/** Why a confirmed, valid token transaction is not the transfer a payment intended. */
export function verdictMismatch(
  v: OmniVerdict,
  intent: { txid: string; from: string; to: string; units: bigint },
): string | null {
  if (v.txid && v.txid.toLowerCase() !== intent.txid.toLowerCase()) return "it is a different transaction";
  if (v.sendingaddress !== intent.from) return "it was sent from a different address";
  if (v.referenceaddress !== intent.to) return "it pays a different address";
  if (v.propertyid !== TSD_PROPERTY_ID) return "it moves a different token";
  let amount: bigint;
  try {
    amount = decimalToUnits(v.amount ?? "");
  } catch {
    return "its amount could not be read";
  }
  if (amount !== intent.units) return "it moves a different amount";
  return null;
}

/**
 * For a paid tap: has the token layer confirmed that exactly this transfer
 * moved — this txid, from the card's pocket, to the invoice address, property
 * 39, the exact amount? Asked of the node until it answers, then kept on the
 * row; a verdict that could not be kept is not reported as settled. Never
 * changes `status`: the TXC did move; what this records is whether the TSD did.
 */
export async function settlementOf(
  p: Pick<PaymentRow, "id" | "status" | "txid" | "tsd_valid" | "card_id" | "pay_to" | "amount_units">,
  db: Db,
  pocketAddress?: string,
): Promise<Settlement | undefined> {
  if (p.status !== "paid" || !p.txid) return undefined;
  if (p.tsd_valid === true) return "tsd_settled";
  if (p.tsd_valid === false) return "tsd_rejected";
  try {
    let from = pocketAddress;
    if (!from) {
      const { data: card, error } = await db.from("nfc_cards").select("pocket_address").eq("id", p.card_id).maybeSingle();
      if (error || !card) return "txc_accepted";
      from = card.pocket_address;
    }
    const v = await omniVerdict(p.txid);
    if (v.valid === null) return "txc_accepted";
    let valid = v.valid;
    let reason: string | undefined;
    if (!valid) reason = `TSD not accepted: ${v.reason ?? "invalid"}`.slice(0, 200);
    else {
      const why = verdictMismatch(v, { txid: p.txid, from, to: p.pay_to, units: BigInt(p.amount_units) });
      if (why) {
        valid = false;
        reason = `TSD verdict does not match this payment: ${why}`.slice(0, 200);
      }
    }
    const { data, error } = await db
      .from("nfc_card_payments")
      .update({ tsd_valid: valid, tsd_verdict_at: new Date().toISOString(), ...(reason ? { reason } : {}) })
      .eq("id", p.id)
      .eq("status", "paid")
      .eq("txid", p.txid)
      .is("tsd_valid", null)
      .select("id");
    if (error || !data?.length) return "txc_accepted";
    return valid ? "tsd_settled" : "tsd_rejected";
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

/** Does the service's stored key derive this pocket address? Never throws; a key that cannot be read is "no". */
export async function keyDerivesPocket(encKey: string, pocketAddress: string): Promise<boolean> {
  let priv: Uint8Array;
  try {
    priv = await decryptKey(encKey);
  } catch {
    return false;
  }
  try {
    return p2pkhFromPriv(priv) === pocketAddress;
  } catch {
    return false;
  } finally {
    priv.fill(0);
  }
}
