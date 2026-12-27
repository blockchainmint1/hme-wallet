/**
 * TEXITcoin Omni Layer server RPC — token balance + history.
 *
 * Talks to the TXC node (indexed with Omni Core) using the same creds
 * shared with the CryptoPOP issuance pipeline. All heavy queries stay
 * on the server so wallets never need to run a full node.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { tokenBalancesPerAddress, tokenTotalsForAddresses } from "./token-balances";

function rpcUrl(): string {
  const url = process.env.TXC_RPC_URL ?? process.env.TXC_RPC_ADDRESS;
  if (!url) throw new Error("TXC_RPC_URL (or TXC_RPC_ADDRESS) not configured");
  return url.startsWith("http") ? url : `https://${url}`;
}

function rpcAuth(): string {
  const user = process.env.TXC_RPC_USER;
  const pass = process.env.TXC_RPC_PASS ?? process.env.TXC_RPC_PASSWORD;
  if (!user || !pass) throw new Error("TXC_RPC_USER / TXC_RPC_PASS(WORD) not configured");
  return "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
}

async function rawRpc<T>(url: string, method: string, params: unknown[]) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "text/plain", authorization: rpcAuth() },
    body: JSON.stringify({ jsonrpc: "1.0", id: "hme", method, params }),
  });
  // Bitcoin-style nodes return HTTP 500 with a JSON error body; read it either way.
  const json = (await res.json().catch(() => null)) as
    | { result: T; error: { code?: number; message: string } | null }
    | null;
  if (!json) throw new Error(`rpc ${method}: http ${res.status}`);
  return json;
}

// When the node has several wallets loaded, wallet-scoped calls (e.g.
// omni_gettransaction) must name one. These are read-only lookups, so prefer
// the watch-only wallet and fall back to the first loaded wallet.
let walletPath: string | null = null;
async function resolveWalletPath(): Promise<string | null> {
  if (walletPath) return walletPath;
  const j = await rawRpc<string[]>(rpcUrl(), "listwallets", []);
  const list = j.result ?? [];
  const name = list.includes("watch") ? "watch" : list[0];
  if (!name) return null;
  walletPath = `/wallet/${encodeURIComponent(name)}`;
  return walletPath;
}

async function rpc<T = unknown>(method: string, params: unknown[]): Promise<T> {
  let json = await rawRpc<T>(rpcUrl(), method, params);
  if (json.error?.code === -19) {
    const path = await resolveWalletPath();
    if (path) json = await rawRpc<T>(rpcUrl().replace(/\/+$/, "") + path, method, params);
  }
  if (json.error) throw new Error(`rpc ${method}: ${json.error.message}`);
  return json.result;
}

interface OmniBalance {
  balance: string; // string decimal for divisible tokens; integer string for indivisible
  reserved?: string;
}

interface OmniProperty {
  propertyid: number;
  name?: string;
  divisible?: boolean;
}

/**
 * Divisibility is a property of the token issuance, NOT of whatever the
 * caller happens to have stored locally, and `omni_getallbalancesforaddress`
 * does not always echo the flag back. Guessing "divisible unless told
 * otherwise" silently multiplies indivisible balances by 1e8 (POP #37 showed
 * as 1000000000 instead of 10), so always resolve it from the node and cache.
 */
const divisibleCache = new Map<number, boolean>();

async function propertyDivisible(id: number): Promise<boolean> {
  const hit = divisibleCache.get(id);
  if (hit !== undefined) return hit;
  try {
    const prop = await rpc<OmniProperty>("omni_getproperty", [id]);
    const d = prop.divisible !== false;
    divisibleCache.set(id, d);
    return d;
  } catch {
    // Unknown property → assume divisible (Omni's default) but don't cache.
    return true;
  }
}

/**
 * Authoritative token metadata straight from the chain. Clients use this to
 * override any locally-stored divisibility so amounts always render right.
 */
export const getTxcTokenProperties = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) =>
    z.object({ propertyIds: z.array(z.number().int().positive()).min(1).max(50) }).parse(raw),
  )
  .handler(async ({ data }) => {
    const out: Record<number, { divisible: boolean; name?: string }> = {};
    await Promise.all(
      data.propertyIds.map(async (id) => {
        try {
          const prop = await rpc<OmniProperty>("omni_getproperty", [id]);
          const divisible = prop.divisible !== false;
          divisibleCache.set(id, divisible);
          out[id] = { divisible, name: prop.name };
        } catch {
          // leave undefined → client keeps its local metadata
        }
      }),
    );
    return out;
  });


/**
 * Look up a single Omni token balance for a single address.
 * Returns the raw string balance (matches Omni RPC formatting: decimal for
 * divisible, integer for indivisible). Returns "0" on missing property.
 */
export const getTxcTokenBalance = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) =>
    z.object({ address: z.string().min(1), propertyId: z.number().int().positive() }).parse(raw),
  )
  .handler(async ({ data }) => {
    try {
      const bal = await rpc<OmniBalance>("omni_getbalance", [data.address, data.propertyId]);
      return { balance: bal.balance ?? "0", reserved: bal.reserved ?? "0" };
    } catch (err) {
      // Address never touched the token → node returns error; treat as zero.
      const msg = err instanceof Error ? err.message : String(err);
      if (/address not found|does not exist/i.test(msg)) return { balance: "0", reserved: "0" };
      throw err;
    }
  });

/**
 * Sum token balances across many addresses (an HD wallet's external + change
 * chain). Runs the RPC calls in parallel and merges by property id.
 */
export const getTxcTokenBalancesForAddresses = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) =>
    z
      .object({
        addresses: z.array(z.string().min(1)).min(1).max(200),
        propertyIds: z.array(z.number().int().positive()).min(1).max(50),
      })
      .parse(raw),
  )
  .handler(async ({ data }) => {
    // Resolve divisibility once per property from the issuance record.
    const divis = new Map<number, boolean>();
    await Promise.all(
      data.propertyIds.map(async (id) => divis.set(id, await propertyDivisible(id))),
    );
    // Prefer omni_getallbalancesforaddress: one call per address returns every token.
    return tokenTotalsForAddresses(data.addresses, data.propertyIds, divis, async (address) =>
      rpc("omni_getallbalancesforaddress", [address]),
    );
  });


/**
 * Per-address token balances. Needed for Omni sends because the "sending
 * address" is the address that owns the first input — so we must pick UTXOs
 * from whichever HD address actually holds the token.
 *
 * Shape: { [address]: { [propertyId]: unitsAsString } }
 */
export const getTxcTokenBalancesPerAddress = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) =>
    z
      .object({
        addresses: z.array(z.string().min(1)).min(1).max(200),
        propertyIds: z.array(z.number().int().positive()).min(1).max(50),
      })
      .parse(raw),
  )
  .handler(async ({ data }) => {
    const divis = new Map<number, boolean>();
    await Promise.all(
      data.propertyIds.map(async (id) => divis.set(id, await propertyDivisible(id))),
    );
    return tokenBalancesPerAddress(data.addresses, data.propertyIds, divis, async (address) =>
      rpc("omni_getallbalancesforaddress", [address]),
    );
  });


interface OmniTx {
  txid: string;
  sendingaddress: string;
  referenceaddress?: string;
  ismine?: boolean;
  version?: number;
  type_int?: number;
  type?: string;
  propertyid?: number;
  divisible?: boolean;
  amount?: string;
  valid?: boolean;
  confirmations?: number;
  blocktime?: number;
  blockhash?: string;
  block?: number;
}

/**
 * Fetch recent Omni token history involving any of the given addresses.
 * Uses `omni_listtransactions` per-address then merges + sorts.
 */
export const getTxcTokenHistory = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) =>
    z
      .object({
        addresses: z.array(z.string().min(1)).min(1).max(50),
        propertyIds: z.array(z.number().int().positive()).min(1).max(50).optional(),
        count: z.number().int().min(1).max(200).optional(),
      })
      .parse(raw),
  )
  .handler(async ({ data }) => {
    const count = data.count ?? 50;
    const results = await Promise.all(
      data.addresses.map(async (addr) => {
        try {
          return await rpc<OmniTx[]>("omni_listtransactions", [addr, count, 0]);
        } catch {
          return [] as OmniTx[];
        }
      }),
    );
    const merged = new Map<string, OmniTx>();
    for (const list of results) for (const tx of list) merged.set(tx.txid, tx);
    const filtered = [...merged.values()].filter((tx) => {
      if (tx.valid === false) return false;
      if (!data.propertyIds) return true;
      return tx.propertyid != null && data.propertyIds.includes(tx.propertyid);
    });
    filtered.sort((a, b) => (b.blocktime ?? 0) - (a.blocktime ?? 0));
    return filtered.slice(0, count);
  });

/**
 * Omni validity check for specific transactions.
 *
 * A transaction can confirm on the TEXITcoin chain while Omni rejects the
 * embedded token transfer (for example when the first input belongs to an
 * address that doesn't hold the token). The coins move, the tokens don't —
 * and a purely client-side OP_RETURN decode can't tell the difference. This
 * asks the node for the verdict so the UI can show it.
 */
/**
 * What the token layer says about transactions, strictly: `valid` is a
 * verdict only once the transaction is in a block and the node states one;
 * before that it is null. The recipient, property and amount are returned so
 * the caller can check they are what it sent. Unknown transactions are
 * omitted. Used by the cards page before it ever calls a transfer settled.
 */
export const getOmniTxDetails = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) =>
    z
      .object({ txids: z.array(z.string().regex(/^[0-9a-fA-F]{64}$/)).min(1).max(50) })
      .parse(raw),
  )
  .handler(async ({ data }) => {
    const out: Record<
      string,
      {
        confirmed: boolean;
        valid: boolean | null;
        reason?: string;
        sendingaddress?: string;
        referenceaddress?: string;
        propertyid?: number;
        amount?: string;
      }
    > = {};
    await Promise.all(
      data.txids.map(async (txid) => {
        try {
          const tx = await rpc<{
            confirmations?: number;
            valid?: boolean;
            invalidreason?: string;
            sendingaddress?: string;
            referenceaddress?: string;
            propertyid?: number;
            amount?: string;
          }>("omni_gettransaction", [txid]);
          const confirmed = (tx.confirmations ?? 0) > 0;
          out[txid] = {
            confirmed,
            valid: confirmed && typeof tx.valid === "boolean" ? tx.valid : null,
            reason: tx.invalidreason,
            sendingaddress: tx.sendingaddress,
            referenceaddress: tx.referenceaddress,
            propertyid: tx.propertyid,
            amount: tx.amount,
          };
        } catch {
          // Not indexed yet / unknown → say nothing.
        }
      }),
    );
    return out;
  });

export const getOmniTxValidity = createServerFn({ method: "POST" })
  .inputValidator((raw: unknown) =>
    z
      .object({ txids: z.array(z.string().regex(/^[0-9a-fA-F]{64}$/)).min(1).max(50) })
      .parse(raw),
  )
  .handler(async ({ data }) => {
    const out: Record<string, { valid: boolean; reason?: string }> = {};
    await Promise.all(
      data.txids.map(async (txid) => {
        try {
          const tx = await rpc<{ valid?: boolean; invalidreason?: string }>(
            "omni_gettransaction",
            [txid],
          );
          if (tx.valid === false) out[txid] = { valid: false, reason: tx.invalidreason };
          else out[txid] = { valid: true };
        } catch {
          // Not indexed yet / unknown → don't claim anything.
        }
      }),
    );
    return out;
  });
