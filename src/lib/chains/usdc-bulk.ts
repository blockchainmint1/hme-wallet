/**
 * Desktop "Send to many" for USDC on Ethereum and Base, through the pinned
 * Disperse contract (the same service EVM Wallet uses for bulk USDC):
 *  1. one exact ERC-20 approve(Disperse, total) when the allowance is short;
 *  2. one disperseToken(USDC, recipients, values) per batch of up to 50.
 * Every prepared transaction is checked byte-for-byte against calldata we
 * rebuild here, and the contract's runtime code must match the pinned hash.
 */
import {
  encodeFunctionData,
  erc20Abi,
  getAddress,
  isAddress,
  keccak256,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import { USDC_BY_CHAIN } from "./erc20";
import { evmClient } from "./evm";
import { DISPERSE_ADDRESS, DISPERSE_CODE_HASH } from "@/lib/vault-link/evm-roundup";
import { assertReviewedEvmBulkSurface } from "@/lib/security/execution-policy";

export type UsdcBulkChain = "eth" | "base";
export const USDC_BULK_CHAINS: UsdcBulkChain[] = ["eth", "base"];
export const USDC_BULK_CHAIN_ID: Record<UsdcBulkChain, number> = { eth: 1, base: 8453 };
export const USDC_BULK_MAX_RECIPIENTS = 100;
export const USDC_BULK_BATCH_SIZE = 50;

const DISPERSE_TOKEN_ABI = [
  {
    type: "function",
    name: "disperseToken",
    stateMutability: "nonpayable",
    inputs: [
      { name: "token", type: "address" },
      { name: "recipients", type: "address[]" },
      { name: "values", type: "uint256[]" },
    ],
    outputs: [],
  },
] as const;

export interface UsdcRow {
  line: number;
  address: Address;
  amount: bigint;
}
export interface UsdcBatch {
  recipients: Address[];
  values: bigint[];
  total: bigint;
}

export function usdcContract(chain: UsdcBulkChain): Address {
  return getAddress(USDC_BY_CHAIN[chain].address);
}

/** Parse "address,amount" lines (header optional). USDC has 6 decimals. */
export function parseUsdcCsv(
  text: string,
  own: Address | null,
  decimals = 6,
): { rows: UsdcRow[]; errors: string[] } {
  const rows: UsdcRow[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  const blocked = new Set([
    DISPERSE_ADDRESS.toLowerCase(),
    ...USDC_BULK_CHAINS.map((c) => usdcContract(c).toLowerCase()),
  ]);
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    const t = raw.trim();
    if (!t || t.startsWith("#")) return;
    const [a = "", b = "", ...rest] = t.split(/[,;\t]/).map((s) => s.trim());
    if (i === 0 && !isAddress(a, { strict: false }) && /address/i.test(a)) return;
    if (rest.some((r) => r)) return void errors.push(`Line ${line}: expected address,amount`);
    if (!isAddress(a, { strict: false }))
      return void errors.push(`Line ${line}: not an Ethereum/Base address`);
    // Mixed case carries an EIP-55 checksum: a single changed character must fail, not be lowercased away.
    if (/[a-f]/.test(a.slice(2)) && /[A-F]/.test(a.slice(2)) && !isAddress(a, { strict: true }))
      return void errors.push(
        `Line ${line}: address checksum doesn't match — a character may be wrong`,
      );
    if (!new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`).test(b))
      return void errors.push(
        `Line ${line}: amount must be a number with at most ${decimals} decimals`,
      );
    const amount = parseUnits(b, decimals);
    if (amount <= 0n) return void errors.push(`Line ${line}: amount must be above zero`);
    const address = getAddress(a.toLowerCase());
    const key = address.toLowerCase();
    if (blocked.has(key))
      return void errors.push(`Line ${line}: that's a contract address, not a person`);
    if (own && key === own.toLowerCase())
      return void errors.push(`Line ${line}: that's your own address`);
    if (seen.has(key)) return void errors.push(`Line ${line}: address is listed twice`);
    seen.add(key);
    rows.push({ line, address, amount });
  });
  if (rows.length > USDC_BULK_MAX_RECIPIENTS)
    errors.push(`At most ${USDC_BULK_MAX_RECIPIENTS} recipients per run.`);
  return { rows, errors };
}

export function batchUsdcRows(rows: UsdcRow[]): UsdcBatch[] {
  const out: UsdcBatch[] = [];
  for (let i = 0; i < rows.length; i += USDC_BULK_BATCH_SIZE) {
    const part = rows.slice(i, i + USDC_BULK_BATCH_SIZE);
    out.push({
      recipients: part.map((r) => r.address),
      values: part.map((r) => r.amount),
      total: part.reduce((s, r) => s + r.amount, 0n),
    });
  }
  return out;
}

export function disperseTokenCalldata(chain: UsdcBulkChain, batch: UsdcBatch): Hex {
  return encodeFunctionData({
    abi: DISPERSE_TOKEN_ABI,
    functionName: "disperseToken",
    args: [usdcContract(chain), batch.recipients, batch.values],
  });
}
export function approveCalldata(amount: bigint): Hex {
  return encodeFunctionData({
    abi: erc20Abi,
    functionName: "approve",
    args: [DISPERSE_ADDRESS, amount],
  });
}

type Prepared = { to?: Address | null; data?: Hex; value?: bigint; chainId?: number };
const same = (a?: string | null, b?: string | null) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The only approval allowed: exact amount, to the pinned Disperse, on canonical USDC. */
export function assertUsdcApproveRequest(
  chain: UsdcBulkChain,
  amount: bigint,
  req: Prepared,
): void {
  assertReviewedEvmBulkSurface("desktop-usdc-disperse-token");
  if (
    !same(req.to, usdcContract(chain)) ||
    (req.value ?? 0n) !== 0n ||
    req.data !== approveCalldata(amount) ||
    (req.chainId != null && req.chainId !== USDC_BULK_CHAIN_ID[chain])
  ) {
    throw new Error("The approval didn't match what you reviewed. Nothing was signed.");
  }
}

/** The only payment allowed: disperseToken on the pinned contract with exactly the reviewed list. */
export function assertDisperseTokenRequest(
  chain: UsdcBulkChain,
  batch: UsdcBatch,
  req: Prepared,
): void {
  assertReviewedEvmBulkSurface("desktop-usdc-disperse-token");
  if (
    !same(req.to, DISPERSE_ADDRESS) ||
    (req.value ?? 0n) !== 0n ||
    req.data !== disperseTokenCalldata(chain, batch) ||
    (req.chainId != null && req.chainId !== USDC_BULK_CHAIN_ID[chain])
  ) {
    throw new Error("The payment didn't match the list you reviewed. Nothing was signed.");
  }
}

export async function assertPinnedDisperse(chain: UsdcBulkChain): Promise<void> {
  const code = await evmClient(chain).getCode({ address: DISPERSE_ADDRESS });
  if (!code || code === "0x" || keccak256(code).toLowerCase() !== DISPERSE_CODE_HASH[chain]) {
    throw new Error(
      "The bulk-payment contract on this network isn't the pinned one. Nothing was sent.",
    );
  }
}

/** Rough gas budgets for fee display and the "enough ETH" check (live estimates need the approval first). */
export const USDC_APPROVE_GAS = 70_000n;
export function disperseTokenGasBudget(recipients: number): bigint {
  return 60_000n + 40_000n * BigInt(recipients);
}
/** ETH needed before starting: the approval (if needed) plus the first payment. */
export function usdcStartFeeNeeded(
  maxFeePerGas: bigint,
  firstBatchRecipients: number,
  needsApproval: boolean,
): bigint {
  return (
    maxFeePerGas *
    ((needsApproval ? USDC_APPROVE_GAS : 0n) + disperseTokenGasBudget(firstBatchRecipients))
  );
}

// ---- ETH on Ethereum: disperseEther(recipients, values) with value = exact batch total ----
const DISPERSE_ETHER_ABI = [
  {
    type: "function",
    name: "disperseEther",
    stateMutability: "payable",
    inputs: [
      { name: "recipients", type: "address[]" },
      { name: "values", type: "uint256[]" },
    ],
    outputs: [],
  },
] as const;
export function disperseEtherCalldata(batch: UsdcBatch): Hex {
  return encodeFunctionData({
    abi: DISPERSE_ETHER_ABI,
    functionName: "disperseEther",
    args: [batch.recipients, batch.values],
  });
}
/** The only ETH bulk payment allowed: disperseEther on the pinned contract, value = reviewed total, Ethereum only. */
export function assertDisperseEtherRequest(batch: UsdcBatch, req: Prepared): void {
  assertReviewedEvmBulkSurface("desktop-eth-disperse-ether");
  if (
    !same(req.to, DISPERSE_ADDRESS) ||
    req.value !== batch.total ||
    req.data !== disperseEtherCalldata(batch) ||
    (req.chainId != null && req.chainId !== 1)
  ) {
    throw new Error("The payment didn't match the list you reviewed. Nothing was signed.");
  }
}
export function disperseEtherGasBudget(recipients: number): bigint {
  return 50_000n + 15_000n * BigInt(recipients);
}
export const ethBulkKey = (fingerprint: string) => `hme.eth-bulk.v1:${fingerprint}:eth`;

export interface UsdcSavedStep {
  recipients: number;
  total: string;
  hash?: Hex;
  state: "waiting" | "sent" | "confirmed" | "failed" | "dropped";
}
export const usdcBulkKey = (fingerprint: string, chain: UsdcBulkChain) =>
  `hme.usdc-bulk.v1:${fingerprint}:${chain}`;
