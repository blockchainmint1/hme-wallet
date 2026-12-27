import { describe, expect, it } from "vitest";
import { MAX_TXC_PARTS, MIN_PART_SATS, splitSats, txcPartsFor } from "./txc-parts";

describe("fee TXC delivered as several coins", () => {
  it("one coin below 0.002 TXC, then one more per 0.001, capped at eight", () => {
    expect(txcPartsFor(0)).toBe(1);
    expect(txcPartsFor(MIN_PART_SATS - 1)).toBe(1);
    expect(txcPartsFor(MIN_PART_SATS)).toBe(1);
    expect(txcPartsFor(2 * MIN_PART_SATS)).toBe(2);
    expect(txcPartsFor(50_000_000)).toBe(MAX_TXC_PARTS);
    expect(txcPartsFor(Number.NaN)).toBe(1);
  });
  it("splits exactly, remainder on the first coin", () => {
    expect(splitSats(1_000_001, 3)).toEqual([333_335, 333_333, 333_333]);
    expect(splitSats(50_000_000, 8).reduce((a, b) => a + b, 0)).toBe(50_000_000);
    expect(() => splitSats(10, 0)).toThrow();
    expect(() => splitSats(10, 9)).toThrow();
    expect(() => splitSats(0, 1)).toThrow();
  });
});
