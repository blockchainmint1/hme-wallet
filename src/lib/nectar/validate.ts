/**
 * Runtime checks on what the Nectar.Pay server returns before any money
 * moves (HME-CORE-008). The merchant's server is a counterparty, so every
 * field that drives the payment is checked against the invoice the user saw
 * and the option they chose, not merely typed.
 */
import type { NectarInvoiceRead, NectarInvoiceSelected, NectarPayOption } from "./api";

export class NectarCheckoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NectarCheckoutError";
  }
}
const err = (m: string) => new NectarCheckoutError(m);

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;

/** The exact decimal amount as a string; refuses floats that lost precision or odd notations. */
export function exactDecimal(value: unknown): string {
  if (typeof value === "string") {
    const s = value.trim();
    if (!DECIMAL.test(s) || Number(s) <= 0) throw err("The server sent an invalid amount.");
    return s;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) throw err("The server sent an invalid amount.");
    const s = value.toString();
    if (!DECIMAL.test(s)) throw err("The server sent an amount this wallet cannot pay exactly.");
    return s;
  }
  throw err("The server sent no amount.");
}

export interface LockedPayment {
  invoiceId: string;
  chain: string;
  tokenSymbol: string | null;
  address: `0x${string}`;
  /** Exact decimal string. */
  amount: string;
  expiresAt: number;
  fiatAmount: number;
  currency: string;
}

/**
 * Validate the lock response against the invoice shown and the option chosen.
 * Returns the normalised payment to execute.
 */
export function validateLockedOption(args: {
  invoiceId: string;
  invoice: NectarInvoiceRead;
  option: NectarPayOption;
  locked: unknown;
  now?: number;
}): LockedPayment {
  const now = args.now ?? Date.now();
  if (!args.locked || typeof args.locked !== "object") throw err("The server did not confirm the payment option.");
  const l = args.locked as Partial<NectarInvoiceSelected>;
  if (typeof l.id !== "string" || l.id !== args.invoiceId) throw err("The server confirmed a different invoice.");
  if (l.status !== "pending") throw err(`This invoice is ${typeof l.status === "string" ? l.status : "not payable"}; nothing was paid.`);
  if (typeof l.chain !== "string" || l.chain.toLowerCase() !== args.option.chain.toLowerCase())
    throw err("The server switched the payment chain after you chose it. Nothing was paid.");
  const lockedToken = typeof l.token_symbol === "string" ? l.token_symbol.toUpperCase() : null;
  const chosenToken = args.option.tokenSymbol ? args.option.tokenSymbol.toUpperCase() : null;
  if (lockedToken !== chosenToken) throw err("The server switched the payment asset after you chose it. Nothing was paid.");
  if (typeof l.address !== "string" || !EVM_ADDRESS.test(l.address)) throw err("The server sent an invalid payment address.");
  const amount = exactDecimal(l.crypto_amount);
  const expiresAt = typeof l.expires_at === "string" ? Date.parse(l.expires_at) : NaN;
  if (!Number.isFinite(expiresAt)) throw err("The server sent an invalid expiry.");
  if (expiresAt <= now) throw err("This invoice has expired. Ask the cashier to ring it up again.");
  if (typeof l.fiat_amount !== "number" || !Number.isFinite(l.fiat_amount) || l.fiat_amount <= 0) throw err("The server sent an invalid total.");
  if (typeof l.currency !== "string" || l.currency !== args.invoice.currency) throw err("The server changed the invoice currency.");
  if (Math.abs(l.fiat_amount - args.invoice.fiat_amount) > args.invoice.fiat_amount * 0.02)
    throw err("Checkout total changed; read the invoice again.");
  return {
    invoiceId: l.id,
    chain: l.chain.toLowerCase(),
    tokenSymbol: lockedToken,
    address: l.address as `0x${string}`,
    amount,
    expiresAt,
    fiatAmount: l.fiat_amount,
    currency: l.currency,
  };
}

/**
 * A fresh read of the invoice, taken after the user approved, must still
 * describe the same payable invoice.
 */
export function assertInvoiceStillPayable(locked: LockedPayment, fresh: unknown, now = Date.now()): void {
  if (!fresh || typeof fresh !== "object") throw err("The invoice could not be re-read, so nothing was paid.");
  const f = fresh as Partial<NectarInvoiceRead>;
  if (f.id !== locked.invoiceId) throw err("The server returned a different invoice. Nothing was paid.");
  if (f.status !== "pending") throw err(`This invoice is now ${typeof f.status === "string" ? f.status : "not payable"}; nothing was paid.`);
  const exp = typeof f.expires_at === "string" ? Date.parse(f.expires_at) : NaN;
  if (!Number.isFinite(exp) || exp <= now) throw err("This invoice has expired. Nothing was paid.");
  if (f.address != null && f.address.toLowerCase() !== locked.address.toLowerCase()) throw err("The payment address changed. Nothing was paid.");
  if (f.chain != null && f.chain.toLowerCase() !== locked.chain) throw err("The payment chain changed. Nothing was paid.");
  if (f.crypto_amount != null && exactDecimal(f.crypto_amount) !== locked.amount) throw err("The payment amount changed. Nothing was paid.");
  if (locked.expiresAt <= now) throw err("This invoice has expired. Nothing was paid.");
}

/* ---------- One payment per invoice on this device ---------- */

const JOURNAL_KEY = "hme:nectar-checkouts.v1";
export interface CheckoutRecord {
  invoiceId: string;
  chain: string;
  hash: string;
  at: number;
}
function readJournal(): CheckoutRecord[] {
  try {
    const raw = localStorage.getItem(JOURNAL_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? (list as CheckoutRecord[]).filter((r) => r && typeof r.invoiceId === "string" && typeof r.hash === "string") : [];
  } catch {
    return [];
  }
}
export function priorCheckout(invoiceId: string): CheckoutRecord | null {
  return readJournal().find((r) => r.invoiceId === invoiceId) ?? null;
}
/** Record a signed checkout payment before it is broadcast; throws if the record cannot be kept. */
export function recordCheckout(rec: CheckoutRecord): void {
  const list = [rec, ...readJournal().filter((r) => r.invoiceId !== rec.invoiceId)].slice(0, 200);
  try {
    localStorage.setItem(JOURNAL_KEY, JSON.stringify(list));
  } catch {
    throw new NectarCheckoutError("This device could not record the payment before sending it, so nothing was paid.");
  }
  if (priorCheckout(rec.invoiceId)?.hash !== rec.hash)
    throw new NectarCheckoutError("This device could not record the payment before sending it, so nothing was paid.");
}
