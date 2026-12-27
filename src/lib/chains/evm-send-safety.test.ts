// HME-CORE-007 / 010: a signed EVM transaction is recorded before broadcast,
// an earlier attempt is resolved before a new nonce is signed, a network that
// cannot be asked stops everything, and the approved fee ceiling is enforced.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keccak256, type WalletClient } from "viem";

const notFound = () => Object.assign(new Error("not found"), { name: "TransactionNotFoundError" });
const pub = vi.hoisted(() => ({
  getTransactionCount: vi.fn(),
  getBlock: vi.fn(),
  estimateMaxPriorityFeePerGas: vi.fn(),
  estimateGas: vi.fn(),
  getGasPrice: vi.fn(),
  sendRawTransaction: vi.fn(),
  getTransaction: vi.fn(),
  getTransactionReceipt: vi.fn(),
}));
vi.mock("./evm", () => ({ evmClient: () => pub }));
const store = new Map<string, string>();
let storageBroken = false;
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => {
    if (storageBroken) throw new Error("QuotaExceededError");
    store.set(k, v);
  },
  removeItem: (k: string) => void store.delete(k),
});
const { sendEvmTransaction, checkPendingEvmTx, EvmNetworkUnknownError } = await import("./evm-send");

let signed: string[] = [];
function wallet(): WalletClient {
  return {
    account: { address: "0x1111111111111111111111111111111111111111" },
    chain: undefined,
    prepareTransactionRequest: async (r: Record<string, unknown>) => ({ ...r, gas: r.gas ?? 21_000n, maxFeePerGas: r.maxFeePerGas ?? 10n ** 9n }),
    signTransaction: async (r: { nonce: number }) => {
      const raw = `0x02f8aa${r.nonce.toString(16).padStart(2, "0")}` as const;
      signed.push(raw);
      return raw;
    },
  } as unknown as WalletClient;
}
const TX = { to: "0x2222222222222222222222222222222222222222" as const, value: 1n };

beforeEach(() => {
  store.clear();
  storageBroken = false;
  signed = [];
  vi.useFakeTimers({ shouldAdvanceTime: true });
  pub.getTransactionCount.mockReset().mockResolvedValue(3);
  pub.getBlock.mockReset().mockResolvedValue({ baseFeePerGas: null });
  pub.estimateGas.mockReset().mockResolvedValue(21_000n);
  pub.getGasPrice.mockReset().mockResolvedValue(10n ** 9n);
  pub.sendRawTransaction.mockReset().mockImplementation(async ({ serializedTransaction }: { serializedTransaction: `0x${string}` }) => keccak256(serializedTransaction));
  pub.getTransaction.mockReset().mockRejectedValue(notFound());
  pub.getTransactionReceipt.mockReset().mockRejectedValue(notFound());
});

describe("record before broadcast", () => {
  it("refuses to broadcast when the signed transaction cannot be recorded", async () => {
    storageBroken = true;
    await expect(sendEvmTransaction("base", wallet(), TX)).rejects.toThrow(/could not record/);
    expect(pub.sendRawTransaction).not.toHaveBeenCalled();
  });
  it("keeps the record when the node reports a different hash and tells the user which to track", async () => {
    pub.sendRawTransaction.mockResolvedValue("0x" + "ff".repeat(32));
    await expect(sendEvmTransaction("base", wallet(), TX)).rejects.toThrow(/different id/);
    const hash = keccak256(signed[0] as `0x${string}`).toLowerCase();
    expect(store.get("hme.evm-raw-tx.v1")).toContain(hash);
  });
});

describe("nonce collision", () => {
  it("returns the earlier hash instead of re-signing when the network already has it", async () => {
    pub.sendRawTransaction.mockRejectedValueOnce(new Error("nonce too low"));
    // The first attempt was in fact mined already (the node answered late).
    pub.getTransactionReceipt.mockResolvedValue({ status: "success" });
    const hash = await sendEvmTransaction("base", wallet(), TX);
    expect(signed).toHaveLength(1);
    expect(hash).toBe(keccak256(signed[0] as `0x${string}`));
  });
  it("marks the refused attempt and signs a fresh nonce only once the slot is known to be taken", async () => {
    pub.sendRawTransaction.mockRejectedValueOnce(new Error("nonce too low"));
    pub.getTransactionCount.mockResolvedValueOnce(3).mockResolvedValueOnce(3).mockResolvedValueOnce(4).mockResolvedValue(4);
    const hash = await sendEvmTransaction("base", wallet(), TX);
    expect(signed).toHaveLength(2);
    expect(hash).toBe(keccak256(signed[1] as `0x${string}`));
    const first = keccak256(signed[0] as `0x${string}`).toLowerCase();
    expect(JSON.parse(store.get("hme.evm-raw-tx.v1")!)[first].status).toBe("rejected");
    // The refused bytes are never re-broadcast by the pending checker.
    pub.sendRawTransaction.mockClear();
    expect(await checkPendingEvmTx("base", first)).toBe("dropped");
    expect(pub.sendRawTransaction).not.toHaveBeenCalled();
  });
  it("signs nothing more when the network cannot be asked about the first attempt", async () => {
    pub.sendRawTransaction.mockRejectedValueOnce(new Error("replacement transaction underpriced"));
    pub.getTransactionReceipt.mockRejectedValue(new Error("socket hang up"));
    await expect(sendEvmTransaction("base", wallet(), TX)).rejects.toBeInstanceOf(EvmNetworkUnknownError);
    expect(signed).toHaveLength(1);
  });
});

describe("approved fee ceiling", () => {
  it("refuses to sign when the prepared fee exceeds what the user approved", async () => {
    await expect(sendEvmTransaction("base", wallet(), TX, undefined, undefined, { maxFeeWei: 1_000n })).rejects.toThrow(/higher than the amount you approved/);
    expect(signed).toHaveLength(0);
    expect(pub.sendRawTransaction).not.toHaveBeenCalled();
  });
  it("signs when the prepared fee is within the approved ceiling", async () => {
    await expect(sendEvmTransaction("base", wallet(), TX, undefined, undefined, { maxFeeWei: 25_200n * 10n ** 9n })).resolves.toMatch(/^0x/);
  });
});

describe("pending check", () => {
  it("reports unknown, not dropped, when lookups fail", async () => {
    await sendEvmTransaction("base", wallet(), TX);
    const hash = keccak256(signed[0] as `0x${string}`);
    pub.getTransactionReceipt.mockRejectedValue(new Error("socket"));
    expect(await checkPendingEvmTx("base", hash)).toBe("unknown");
    pub.getTransactionReceipt.mockRejectedValue(notFound());
    pub.getTransactionCount.mockRejectedValue(new Error("socket"));
    expect(await checkPendingEvmTx("base", hash)).toBe("unknown");
  });
  it("reports mined when a receipt exists even if the nonce has moved on", async () => {
    await sendEvmTransaction("base", wallet(), TX);
    const hash = keccak256(signed[0] as `0x${string}`);
    pub.getTransactionReceipt.mockResolvedValue({ status: "success" });
    pub.getTransactionCount.mockResolvedValue(9);
    expect(await checkPendingEvmTx("base", hash)).toBe("mined");
  });
});
