import { describe, expect, it } from "vitest";
import { deepGap, DEEP_GAP_MAX } from "./scan";
import { chunkedPerAddress, chunkedTotals } from "./token-chunks";

describe("deep rescan depth", () => {
  it("normal scans keep the 20-address gap", () => {
    expect(deepGap()).toBe(20);
    expect(deepGap({ gap: 500 })).toBe(20);
  });
  it("deep scans use the chosen depth within bounds", () => {
    expect(deepGap({ deep: true, gap: 500 })).toBe(500);
    expect(deepGap({ deep: true, gap: 5 })).toBe(20);
    expect(deepGap({ deep: true, gap: 99999 })).toBe(DEEP_GAP_MAX);
  });
});

describe("token balances over 200 addresses", () => {
  const addrs = Array.from({ length: 536 }, (_, i) => `T${i}`);
  it("sums every chunk", async () => {
    const sizes: number[] = [];
    const r = await chunkedTotals(async ({ data }) => { sizes.push(data.addresses.length); return { 39: String(data.addresses.length) }; },
      { data: { addresses: addrs, propertyIds: [39] } });
    expect(sizes).toEqual([200, 200, 136]);
    expect(r[39]).toBe("536");
  });
  it("a failed chunk fails the whole read", async () => {
    let n = 0;
    await expect(chunkedPerAddress(async () => { if (++n === 2) throw new Error("x"); return {}; },
      { data: { addresses: addrs, propertyIds: [39] } })).rejects.toThrow();
  });
});
