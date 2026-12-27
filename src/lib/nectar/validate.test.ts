import { beforeEach, describe, expect, it } from "vitest";
import { assertInvoiceStillPayable, exactDecimal, priorCheckout, recordCheckout, validateLockedOption } from "./validate";
import type { NectarInvoiceRead, NectarPayOption } from "./api";

const store = new Map<string, string>();
beforeEach(() => store.clear());
Object.defineProperty(globalThis, "localStorage", {
  value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
  configurable: true,
});

const now = Date.parse("2026-12-27T12:00:00Z");
const option: NectarPayOption = { chain: "base", tokenSymbol: "USDC", key: "usdc-base", label: "USDC on Base" };
const invoice: NectarInvoiceRead = {
  id: "inv_1", status: "pending", fiat_amount: 12.5, currency: "USD", expires_at: "2026-12-27T12:10:00Z",
  merchant: { name: "Shop" }, chain: null, token_symbol: null, crypto_amount: null, rate: null, address: null, options: [option],
};
const good = {
  id: "inv_1", status: "pending", chain: "base", token_symbol: "USDC", address: "0x" + "ab".repeat(20),
  crypto_amount: "12.50", rate: 1, fiat_amount: 12.5, currency: "USD", expires_at: "2026-12-27T12:10:00Z",
};
const check = (patch: Record<string, unknown>) => () => validateLockedOption({ invoiceId: "inv_1", invoice, option, locked: { ...good, ...patch }, now });

describe("Nectar lock response validation", () => {
  it("accepts a response that matches the invoice and the chosen option", () => {
    const p = validateLockedOption({ invoiceId: "inv_1", invoice, option, locked: good, now });
    expect(p).toMatchObject({ invoiceId: "inv_1", chain: "base", tokenSymbol: "USDC", amount: "12.50" });
  });
  it("refuses another invoice id, a switched chain or asset, and non-pending status", () => {
    expect(check({ id: "inv_2" })).toThrow(/different invoice/);
    expect(check({ chain: "eth" })).toThrow(/switched the payment chain/);
    expect(check({ token_symbol: null })).toThrow(/switched the payment asset/);
    expect(check({ token_symbol: "USDT" })).toThrow(/switched the payment asset/);
    expect(check({ status: "paid" })).toThrow(/is paid/);
  });
  it("refuses bad addresses, amounts, expiry and totals", () => {
    expect(check({ address: "bc1qxyz" })).toThrow(/invalid payment address/);
    expect(check({ crypto_amount: "1e3" })).toThrow(/invalid amount/);
    expect(check({ crypto_amount: -1 })).toThrow(/invalid amount/);
    expect(check({ crypto_amount: 1e-7 })).toThrow(/cannot pay exactly/);
    expect(check({ expires_at: "2026-12-27T11:59:00Z" })).toThrow(/expired/);
    expect(check({ expires_at: "soon" })).toThrow(/invalid expiry/);
    expect(check({ fiat_amount: 20 })).toThrow(/total changed/);
    expect(check({ currency: "EUR" })).toThrow(/currency/);
  });
  it("keeps the exact decimal string", () => {
    expect(exactDecimal("0.000123456789")).toBe("0.000123456789");
    expect(exactDecimal(12.5)).toBe("12.5");
  });
});

describe("fresh re-read after approval", () => {
  const locked = validateLockedOption({ invoiceId: "inv_1", invoice, option, locked: good, now });
  it("passes when nothing changed", () => {
    expect(() => assertInvoiceStillPayable(locked, { ...invoice, address: good.address, chain: "base", crypto_amount: "12.50" }, now)).not.toThrow();
  });
  it("refuses a paid, expired, re-addressed or re-priced invoice", () => {
    expect(() => assertInvoiceStillPayable(locked, { ...invoice, status: "paid" }, now)).toThrow(/now paid/);
    expect(() => assertInvoiceStillPayable(locked, invoice, now + 11 * 60_000)).toThrow(/expired/);
    expect(() => assertInvoiceStillPayable(locked, { ...invoice, address: "0x" + "cd".repeat(20) }, now)).toThrow(/address changed/);
    expect(() => assertInvoiceStillPayable(locked, { ...invoice, crypto_amount: "12.51" }, now)).toThrow(/amount changed/);
  });
});

describe("one payment per invoice on this device", () => {
  it("records before broadcast and finds the prior attempt", () => {
    expect(priorCheckout("inv_1")).toBeNull();
    recordCheckout({ invoiceId: "inv_1", chain: "base", hash: "0x01", at: now });
    expect(priorCheckout("inv_1")?.hash).toBe("0x01");
  });
  it("refuses to proceed when the record cannot be written", () => {
    const broken = { ...globalThis.localStorage, setItem: () => { throw new Error("quota"); } };
    Object.defineProperty(globalThis, "localStorage", { value: broken, configurable: true });
    expect(() => recordCheckout({ invoiceId: "inv_9", chain: "base", hash: "0x09", at: now })).toThrow(/could not record/);
    Object.defineProperty(globalThis, "localStorage", {
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
      configurable: true,
    });
  });
});
