import { describe, expect, it, vi } from "vitest";
import { keccak256, type WalletClient } from "viem";

const order: string[] = [];
const pub = {
  getTransactionCount: vi.fn(async () => 3),
  getBlock: vi.fn(async () => ({ baseFeePerGas: null })),
  sendRawTransaction: vi.fn(async () => {
    order.push("broadcast");
    throw new Error("socket hang up");
  }),
  getTransaction: vi.fn(async () => null),
};
vi.mock("./evm", () => ({ evmClient: () => pub }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});
const { sendEvmTransaction } = await import("./evm-send");

describe("sendEvmTransaction record-before-broadcast", () => {
  it("hands the signed hash to the caller before broadcasting, even when the reply is lost", async () => {
    const raw = "0x02f8aa" as const;
    const wallet = {
      account: { address: "0x1111111111111111111111111111111111111111" },
      chain: undefined,
      prepareTransactionRequest: async (r: unknown) => r,
      signTransaction: async () => raw,
    } as unknown as WalletClient;
    let recorded: string | null = null;
    await expect(
      sendEvmTransaction(
        "base",
        wallet,
        { to: "0x2222222222222222222222222222222222222222" },
        undefined,
        (h) => {
          order.push("recorded");
          recorded = h;
        },
      ),
    ).rejects.toThrow(/socket/);
    expect(order).toEqual(["recorded", "broadcast"]);
    expect(recorded).toBe(keccak256(raw));
    expect(store.get("hme.evm-raw-tx.v1")).toContain(keccak256(raw).toLowerCase());
  });
});
