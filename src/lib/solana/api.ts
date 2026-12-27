/**
 * Solana RPC access through the same-origin proxy.
 *
 * `@solana/web3.js` is imported lazily inside each function: it pulls in
 * `rpc-websockets`, which has no Worker-compatible export condition, so a
 * static import breaks the SSR/Worker build.
 */
import type { Connection } from "@solana/web3.js";
import { base58 } from "@scure/base";
import { SOLANA_RPC, type SolanaAccount } from "./network";

export interface SolanaTransfer {
  signature: string;
  slot: number;
  blockTime: number | null;
  from: string;
  to: string;
  lamports: number;
  incoming: boolean;
  confirmed: boolean;
}

export interface SolanaSignature {
  signature: string;
  slot: number;
  blockTime: number | null;
  err: unknown;
}

async function web3() {
  return await import("@solana/web3.js");
}

export async function solanaConnection(): Promise<Connection> {
  const { Connection: Conn } = await web3();
  return new Conn(SOLANA_RPC, { commitment: "confirmed" });
}

export async function getSolBalance(address: string): Promise<number> {
  const { PublicKey } = await web3();
  const connection = await solanaConnection();
  return await connection.getBalance(new PublicKey(address), "confirmed");
}

export async function getSolSignatures(address: string, limit = 25): Promise<SolanaSignature[]> {
  const { PublicKey } = await web3();
  const connection = await solanaConnection();
  const rows = await connection.getSignaturesForAddress(new PublicKey(address), { limit }, "confirmed");
  return rows.map((row) => ({
    signature: row.signature,
    slot: row.slot,
    blockTime: row.blockTime ?? null,
    err: row.err,
  }));
}

export async function getSolanaHistory(address: string, limit = 25): Promise<SolanaTransfer[]> {
  const { PublicKey } = await web3();
  const connection = await solanaConnection();
  const publicKey = new PublicKey(address);
  const signatures = await connection.getSignaturesForAddress(publicKey, { limit }, "confirmed");
  const rows = await Promise.all(
    signatures
      .filter((row) => !row.err)
      .slice(0, limit)
      .map(async (row) => {
        try {
          const tx = await connection.getParsedTransaction(row.signature, {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 0,
          });
          const instructions = tx?.transaction.message.instructions ?? [];
          for (const instruction of instructions) {
            if (!("parsed" in instruction) || instruction.program !== "system") continue;
            const parsed = instruction.parsed as {
              type?: string;
              info?: { source?: string; destination?: string; lamports?: number };
            };
            if (parsed.type !== "transfer" || !parsed.info?.source || !parsed.info.destination) continue;
            const from = parsed.info.source;
            const to = parsed.info.destination;
            const transfer: SolanaTransfer = {
              signature: row.signature,
              slot: row.slot,
              blockTime: row.blockTime ?? null,
              from,
              to,
              lamports: parsed.info.lamports ?? 0,
              incoming: to === address,
              confirmed: true,
            };
            return transfer;
          }
        } catch {
          return null;
        }
        return null;
      }),
  );
  return rows.filter((row): row is SolanaTransfer => row !== null);
}

/* ---------- Pending SOL sends recorded on this device (HME-CORE-012) ---------- */

const PENDING_KEY = "hme.solana-pending.v1";
export interface SolanaPendingSend {
  signature: string;
  from: string;
  to: string;
  lamports: string;
  at: number;
  lastValidBlockHeight: number;
  status?: "confirmed" | "failed" | "expired";
  error?: string;
}
function readPending(): SolanaPendingSend[] {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(PENDING_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? (list as SolanaPendingSend[]).filter((r) => r && typeof r.signature === "string") : [];
  } catch {
    return [];
  }
}
function writePending(list: SolanaPendingSend[], mustContain?: string): void {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(list.slice(0, 100)));
  } catch {
    if (mustContain) throw new Error("This device could not record the transfer before sending it, so nothing was sent.");
    return;
  }
  if (mustContain && !readPending().some((r) => r.signature === mustContain))
    throw new Error("This device could not record the transfer before sending it, so nothing was sent.");
}
function markPending(signature: string, patch: Partial<SolanaPendingSend>): void {
  writePending(readPending().map((r) => (r.signature === signature ? { ...r, ...patch } : r)));
}
/** Sends recorded on this device whose outcome is not yet known. */
export function unresolvedSolanaSends(from?: string): SolanaPendingSend[] {
  return readPending().filter((r) => !r.status && (!from || r.from === from));
}

/** The send reached the network but its outcome could not be confirmed yet. */
export class SolanaSendUncertainError extends Error {
  constructor(public readonly signature: string, detail: string) {
    super(`The transfer was broadcast but its result could not be confirmed (${detail}). Check signature ${signature} on the explorer before sending again.`);
    this.name = "SolanaSendUncertainError";
  }
}

/**
 * Ask the network about every unresolved recorded send and settle the ones
 * it can. Returns the records as they stand afterwards.
 */
export async function resolveSolanaSends(from?: string): Promise<SolanaPendingSend[]> {
  const open = unresolvedSolanaSends(from);
  if (open.length === 0) return readPending();
  const connection = await solanaConnection();
  const statuses = await connection.getSignatureStatuses(open.map((r) => r.signature), { searchTransactionHistory: true });
  const height = await connection.getBlockHeight("confirmed").catch(() => null);
  open.forEach((r, i) => {
    const st = statuses.value[i];
    if (st) {
      if (st.err) markPending(r.signature, { status: "failed", error: JSON.stringify(st.err) });
      else if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") markPending(r.signature, { status: "confirmed" });
    } else if (height != null && height > r.lastValidBlockHeight + 150) {
      // Well past the blockhash's validity with no trace: it can never land.
      markPending(r.signature, { status: "expired" });
    }
  });
  return readPending();
}

export async function sendSol(
  account: SolanaAccount,
  to: string,
  lamports: bigint,
): Promise<string> {
  if (lamports <= 0n) throw new Error("Enter an amount");
  if (lamports > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Amount is too large");
  const { Keypair, PublicKey, SystemProgram, Transaction } = await web3();
  const keypair = Keypair.fromSeed(account.privateSeed);
  const connection = await solanaConnection();
  const recipient = new PublicKey(to.trim());
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const transaction = new Transaction({ recentBlockhash: blockhash, feePayer: keypair.publicKey });
  transaction.add(
    SystemProgram.transfer({
      fromPubkey: keypair.publicKey,
      toPubkey: recipient,
      lamports: Number(lamports),
    }),
  );
  transaction.sign(keypair);
  const sigBytes = transaction.signature;
  if (!sigBytes) throw new Error("The transfer could not be signed.");
  const signature = base58.encode(sigBytes);
  // Recorded before broadcast so a lost reply never leads to a second send.
  writePending(
    [{ signature, from: account.address, to: recipient.toBase58(), lamports: lamports.toString(), at: Date.now(), lastValidBlockHeight }, ...readPending()],
    signature,
  );
  let sent: string;
  try {
    sent = await connection.sendRawTransaction(transaction.serialize(), {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
  } catch (e) {
    // The node refused it outright before accepting; nothing is in flight.
    const msg = e instanceof Error ? e.message : String(e);
    if (/simulation failed|insufficient|invalid|blockhash not found/i.test(msg)) {
      markPending(signature, { status: "failed", error: msg });
      throw e;
    }
    throw new SolanaSendUncertainError(signature, msg);
  }
  if (sent !== signature) throw new SolanaSendUncertainError(signature, `node reported ${sent}`);
  let result;
  try {
    result = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  } catch (e) {
    throw new SolanaSendUncertainError(signature, e instanceof Error ? e.message : String(e));
  }
  if (result.value.err) {
    markPending(signature, { status: "failed", error: JSON.stringify(result.value.err) });
    throw new Error(`The network rejected the transfer (${JSON.stringify(result.value.err)}). No SOL moved apart from the fee.`);
  }
  markPending(signature, { status: "confirmed" });
  return signature;
}
