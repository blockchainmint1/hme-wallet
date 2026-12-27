/**
 * The adapters between what the node and the server say and what the removal
 * rules may believe. Pure functions: no React, no network.
 */
import { describe, expect, it } from "vitest";
import { readPocketTsd, tsdDecimalToUnits, tsdUnitsFrom, verdictFrom } from "./use-cards";

describe("the pocket's TSD as the node prints it (audit HME-NFC-013)", () => {
  it("reads decimal strings exactly, in units", () => {
    expect(tsdDecimalToUnits("12.5")).toBe(1_250_000_000n);
    expect(tsdDecimalToUnits("0.00000001")).toBe(1n);
    expect(tsdDecimalToUnits("3")).toBe(300_000_000n);
    expect(tsdDecimalToUnits(" 3.1 ")).toBe(310_000_000n);
  });
  it("never guesses: anything that is not a decimal string is null", () => {
    for (const bad of [undefined, null, 5, "5e3", "", "abc", "1.123456789", "-1", {}]) expect(tsdDecimalToUnits(bad)).toBeNull();
  });
  it("keeps available and reserved apart, and throws (never zero) on an unreadable reply", () => {
    expect(readPocketTsd({ balance: "12.5", reserved: "0.25" })).toEqual({ available: 1_250_000_000n, reserved: 25_000_000n });
    expect(readPocketTsd({ balance: "3" })).toEqual({ available: 300_000_000n, reserved: 0n });
    for (const bad of [null, undefined, {}, { balance: 5 }, { balance: "5", reserved: 1 }, { balance: "five" }, { reserved: "1" }])
      expect(() => readPocketTsd(bad)).toThrow("unexpected form");
  });
  it("a per-address integer unit count is read as such, anything else as unknown", () => {
    expect(tsdUnitsFrom("1250000000")).toBe(1_250_000_000n);
    expect(tsdUnitsFrom("12.5")).toBeNull();
    expect(tsdUnitsFrom(undefined)).toBeNull();
  });
});

describe("the token layer's verdict, checked against what this device sent", () => {
  const sent = { from: "Tpocket", to: "Twallet", tsdUnits: 150_000_000n };
  const good = { confirmed: true, valid: true, sendingaddress: "Tpocket", referenceaddress: "Twallet", propertyid: 39, amount: "1.5" };
  it("settled only when recipient, sender, token and amount all match", () => {
    expect(verdictFrom(good, sent)).toEqual({ kind: "settled" });
    expect(verdictFrom({ ...good, referenceaddress: "Tother" }, sent).kind).toBe("mismatch");
    expect(verdictFrom({ ...good, sendingaddress: "Tother" }, sent).kind).toBe("mismatch");
    expect(verdictFrom({ ...good, propertyid: 1 }, sent).kind).toBe("mismatch");
    expect(verdictFrom({ ...good, amount: "1.50000001" }, sent).kind).toBe("mismatch");
    expect(verdictFrom({ ...good, amount: undefined }, sent).kind).toBe("mismatch");
  });
  it("unknown while unconfirmed or undecided; rejected when the node says so", () => {
    expect(verdictFrom(undefined, sent)).toEqual({ kind: "unknown" });
    expect(verdictFrom({ ...good, confirmed: false }, sent)).toEqual({ kind: "unknown" });
    expect(verdictFrom({ ...good, valid: null }, sent)).toEqual({ kind: "unknown" });
    expect(verdictFrom({ ...good, valid: false, reason: "insufficient" }, sent)).toEqual({ kind: "rejected", reason: "insufficient" });
  });
});
