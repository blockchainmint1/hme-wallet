import { beforeEach, describe, expect, it, vi } from "vitest";
import { deriveAddress, rootFromSeed } from "./wallet";
import type { MempoolAddressStats } from "./mempool";

const mocks = vi.hoisted(() => ({
  stats: vi.fn(),
  utxos: vi.fn(),
  txHex: vi.fn(),
  outspend: vi.fn(),
}));

vi.mock("./mempool", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mempool")>();
  return {
    ...actual,
    getAddressStats: mocks.stats,
    getAddressUtxos: mocks.utxos,
    getTxHexCached: mocks.txHex,
    getOutspend: mocks.outspend,
  };
});

import { scanAccount } from "./scan";

const root = rootFromSeed(new Uint8Array(32).fill(47));
const unused: MempoolAddressStats = {
  address: "synthetic",
  chain_stats: { funded_txo_sum: 0, spent_txo_sum: 0, tx_count: 0 },
  mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0, tx_count: 0 },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stats.mockResolvedValue(unused);
  mocks.utxos.mockResolvedValue([]);
});

describe("deep rescan incomplete answers", () => {
  it("rejects an unanswered primary address instead of reporting it empty", async () => {
    mocks.stats.mockRejectedValue(new Error("explorer 429"));
    await expect(scanAccount(root, "bip44", { deep: true, gap: 20 })).rejects.toThrow(
      "explorer 429",
    );
    expect(mocks.utxos).not.toHaveBeenCalled();
  });

  it("rejects an unanswered secondary address instead of keeping a partial deep scan", async () => {
    const secondary = deriveAddress(root, "bip84", 0, 0).address;
    mocks.stats.mockImplementation(async (address: string) => {
      if (address === secondary) throw new Error("secondary unavailable");
      return unused;
    });
    await expect(scanAccount(root, "bip44", { deep: true, gap: 20 })).rejects.toThrow(
      "secondary unavailable",
    );
  });

  it("rejects a failed UTXO read rather than showing a used address with zero coins", async () => {
    const primary = deriveAddress(root, "bip44", 0, 0).address;
    mocks.stats.mockImplementation(async (address: string) =>
      address === primary
        ? { ...unused, chain_stats: { ...unused.chain_stats, tx_count: 1 } }
        : unused,
    );
    mocks.utxos.mockRejectedValue(new Error("UTXO service unavailable"));
    await expect(scanAccount(root, "bip44", { deep: true, gap: 20 })).rejects.toThrow(
      "UTXO service unavailable",
    );
  });

  it("keeps deep address lookups to eight in flight across receive and change", async () => {
    let active = 0;
    let maximum = 0;
    mocks.stats.mockImplementation(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      return unused;
    });
    await scanAccount(root, "bip44", { deep: true, gap: 20 });
    expect(maximum).toBeLessThanOrEqual(8);
  });
});
