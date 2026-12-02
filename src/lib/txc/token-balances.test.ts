import { describe, expect, it } from "vitest";
import {
  tokenBalancesPerAddress,
  tokenTotalsForAddresses,
  type OmniAddressBalance,
} from "./token-balances";

function balance(propertyid: number, amount: string): OmniAddressBalance {
  return { propertyid, balance: amount };
}

describe("Omni balance completeness", () => {
  it("fails the total when any address has a real RPC error", async () => {
    const read = async (address: string) => {
      if (address === "Tfailed") throw new Error("node overloaded");
      return [balance(3901, "1.25")];
    };
    await expect(
      tokenTotalsForAddresses(["Tfunded", "Tfailed"], [3901], new Map([[3901, true]]), read),
    ).rejects.toThrow("node overloaded");
  });

  it("counts only an explicit unknown-address answer as zero", async () => {
    const read = async (address: string) => {
      if (address === "Tnever-used") throw new Error("rpc: Address not found");
      return [balance(3902, "1.25")];
    };
    await expect(
      tokenTotalsForAddresses(["Tfunded", "Tnever-used"], [3902], new Map([[3902, true]]), read),
    ).resolves.toEqual({ 3902: "125000000" });
  });

  it("fails per-address balances on a real RPC error too", async () => {
    const read = async () => {
      throw new Error("connection refused");
    };
    await expect(
      tokenBalancesPerAddress(["Tone"], [3903], new Map([[3903, true]]), read),
    ).rejects.toThrow("connection refused");
  });

  it("reads at most eight addresses at a time", async () => {
    let active = 0;
    let maximum = 0;
    const read = async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return [];
    };
    await tokenTotalsForAddresses(
      Array.from({ length: 20 }, (_, i) => `T${i}`),
      [3904],
      new Map([[3904, true]]),
      read,
    );
    expect(maximum).toBeLessThanOrEqual(8);
  });
});
