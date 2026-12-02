import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createWalletClient, formatEther, http, type Hex } from "viem";
import { AlertTriangle, Check, ExternalLink, Upload } from "lucide-react";
import { useWallet } from "@/lib/txc/wallet-context";
import { rootFingerprintHex } from "@/lib/txc/fingerprint";
import { deriveEvmAccount, EVM_CHAINS, evmClient, formatEth } from "@/lib/chains/evm";
import { checkPendingEvmTx, forgetRawTx, sendEvmTransaction } from "@/lib/chains/evm-send";
import {
  RecipientListSafetyNotice,
  useRecipientListSafety,
} from "@/components/wallet/RecipientSafety";
import { DISPERSE_ADDRESS } from "@/lib/vault-link/evm-roundup";
import {
  assertDisperseEtherRequest,
  assertPinnedDisperse,
  batchUsdcRows,
  disperseEtherCalldata,
  disperseEtherGasBudget,
  ethBulkKey,
  parseUsdcCsv,
  type UsdcSavedStep,
} from "@/lib/chains/usdc-bulk";
import { safeSetItem } from "@/lib/storage/safe-set";
import { friendlyBroadcastError } from "@/lib/broadcast-error";
import { confirmWithBiometric } from "@/lib/native/biometric";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

const chain = "eth" as const;
const eth = (v: bigint) => `${formatEther(v)} ETH`;

async function waitOk(hash: Hex): Promise<"confirmed" | "failed" | "sent"> {
  try {
    const r = await evmClient(chain).waitForTransactionReceipt({
      hash,
      confirmations: 1,
      timeout: 240_000,
    });
    return r.status === "success" ? "confirmed" : "failed";
  } catch {
    return "sent";
  }
}

/** Fee budget for every payment in the list (gate only; real gas comes from estimation). */
const feeFor = (maxFee: bigint, sizes: number[]) =>
  sizes.reduce((g, n) => g + maxFee * disperseEtherGasBudget(n), 0n);

export function EthBulkSend() {
  const { root } = useWallet();
  const account = useMemo(
    () => (root && !root.isNeutered() ? deriveEvmAccount(root) : null),
    [root],
  );
  const fingerprint = root ? rootFingerprintHex(root) : null;
  const [text, setText] = useState("");
  const [steps, setSteps] = useState<UsdcSavedStep[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const key = fingerprint ? ethBulkKey(fingerprint) : null;

  useEffect(() => {
    if (!key) return;
    try {
      const saved = JSON.parse(window.localStorage.getItem(key) ?? "null") as {
        steps?: UsdcSavedStep[];
      } | null;
      setSteps(Array.isArray(saved?.steps) ? saved.steps : []);
    } catch {
      setSteps([]);
    }
  }, [key]);
  const save = (next: UsdcSavedStep[]) => {
    setSteps(next);
    if (!key) return;
    if (next.length) safeSetItem(key, JSON.stringify({ steps: next, savedAt: Date.now() }));
    else window.localStorage.removeItem(key);
  };

  const parsed = useMemo(() => parseUsdcCsv(text, account?.address ?? null, 18), [text, account]);
  const batches = useMemo(() => batchUsdcRows(parsed.rows), [parsed.rows]);
  const total = batches.reduce((s, b) => s + b.total, 0n);
  const unsettled = steps.some((s) => s.state === "sent");
  const listSafety = useRecipientListSafety(
    { family: "evm", self: account?.address ?? null },
    parsed.rows.map((r) => r.address),
  );

  const bal = useQuery({
    queryKey: ["eth-bulk-balance", account?.address],
    enabled: !!account,
    queryFn: async () => {
      const pub = evmClient(chain);
      const native = await pub.getBalance({ address: account!.address });
      const fees = await pub.estimateFeesPerGas().catch(() => null);
      const maxFee = fees?.maxFeePerGas ?? (await pub.getGasPrice());
      return { native, maxFee };
    },
  });

  async function recheck() {
    setBusy(true);
    const next = [...steps];
    for (let i = 0; i < next.length; i++) {
      const s = next[i]!;
      if (s.state !== "sent" || !s.hash) continue;
      const receipt = await evmClient(chain)
        .getTransactionReceipt({ hash: s.hash })
        .catch(() => null);
      if (receipt) {
        next[i] = { ...s, state: receipt.status === "success" ? "confirmed" : "failed" };
        forgetRawTx(s.hash);
        continue;
      }
      const verdict = await checkPendingEvmTx(chain, s.hash).catch(() => "pending" as const);
      if (verdict === "dropped") {
        next[i] = { ...s, state: "dropped" };
        forgetRawTx(s.hash);
      }
    }
    save(next);
    setBusy(false);
  }

  async function run() {
    if (!account) return;
    setConfirmOpen(false);
    setError("");
    setBusy(true);
    const plan = batches;
    let next: UsdcSavedStep[] = plan.map((b) => ({
      recipients: b.recipients.length,
      total: b.total.toString(),
      state: "waiting",
    }));
    try {
      if (!(await confirmWithBiometric(`Confirm paying ${eth(total)} to ${parsed.rows.length} people`)))
        throw new Error("Confirmation was cancelled. Nothing was sent.");
      save(next);
      await assertPinnedDisperse(chain);
      const pub = evmClient(chain);
      const fees = await pub.estimateFeesPerGas().catch(() => null);
      const maxFee = fees?.maxFeePerGas ?? (await pub.getGasPrice());
      const need = total + feeFor(maxFee, plan.map((b) => b.recipients.length));
      const have = await pub.getBalance({ address: account.address });
      if (have < need)
        throw new Error(
          `Not enough ETH: the list plus network fees needs about ${formatEth(need)} ETH, you have ${formatEth(have)}. Nothing was sent.`,
        );
      const walletClient = createWalletClient({
        account,
        chain: EVM_CHAINS[chain].viemChain,
        transport: http(`/api/evm/${chain}`),
      });
      for (let i = 0; i < plan.length; i++) {
        const b = plan[i]!;
        const hash = await sendEvmTransaction(
          chain,
          walletClient,
          { to: DISPERSE_ADDRESS, data: disperseEtherCalldata(b), value: b.total },
          (req) => assertDisperseEtherRequest(b, req),
          // Recorded before broadcast: a lost reply still blocks a second run.
          (signed) => {
            next = next.map((s, j) => (j === i ? { ...s, hash: signed, state: "sent" } : s));
            save(next);
          },
        );
        next = next.map((s, j) => (j === i ? { ...s, hash, state: "sent" } : s));
        save(next);
        const state = await waitOk(hash);
        next = next.map((s, j) => (j === i ? { ...s, state } : s));
        save(next);
        if (state === "failed")
          throw new Error(
            `Payment ${i + 1} failed on-chain; its ETH stayed in your wallet (only the fee was spent) and later payments were not sent. One common cause: a recipient that is a contract which can't receive ETH. Check the list, then try again.`,
          );
        if (state === "sent")
          throw new Error(
            `Payment ${i + 1} hasn't confirmed yet. Use "Check again" before sending anything else.`,
          );
      }
      setText("");
    } catch (e) {
      setError(friendlyBroadcastError(e));
    } finally {
      setBusy(false);
      void bal.refetch();
    }
  }

  if (!account)
    return (
      <p className="mt-6 text-sm text-muted-foreground">
        ETH bulk sending needs a wallet with its keys. Watch-only wallets can't send.
      </p>
    );
  const feeEstimate = bal.data ? feeFor(bal.data.maxFee, batches.map((b) => b.recipients.length)) : null;
  const short = !!bal.data && batches.length > 0 && bal.data.native < total + (feeEstimate ?? 0n);
  const canSend =
    !!bal.data &&
    !listSafety.blocked &&
    !short &&
    !busy &&
    !unsettled &&
    parsed.errors.length === 0 &&
    parsed.rows.length > 0;

  return (
    <>
      <h1 className="text-3xl font-semibold">Send to many · ETH</h1>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
        Pay up to 100 people in ETH on Ethereum. Paste or upload one <code>address,amount</code> per
        line. Payments go through Disperse, the same bulk-payment contract EVM Wallet uses: up to 50
        people per payment, all or nothing.
      </p>
      <div className="mt-8 grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(260px,2fr)]">
        <div className="space-y-4">
          <Textarea
            rows={12}
            className="font-mono text-sm"
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            placeholder={"address,amount\n0x1234…abcd,0.05"}
            aria-label="Recipient list"
          />
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 text-sm">
            <Upload className="h-4 w-4" /> Upload CSV
            <input
              type="file"
              accept=".csv,text/csv,text/plain"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void f.text().then(setText);
                e.target.value = "";
              }}
            />
          </label>
          {parsed.errors.length > 0 && (
            <ul className="space-y-1 text-sm text-destructive">
              {parsed.errors.slice(0, 10).map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          )}
        </div>
        <aside className="space-y-3 rounded-lg border p-4 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Your ETH</span>
            <span>{bal.data ? `${formatEth(bal.data.native)} ETH` : bal.isError ? "unavailable" : "…"}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Recipients</span>
            <span>{parsed.rows.length}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Payments to approve</span>
            <span>{batches.length}</span>
          </div>
          <div className="flex justify-between font-medium">
            <span>Total</span>
            <span>{eth(total)}</span>
          </div>
          {feeEstimate != null && batches.length > 0 && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">Estimated network fees</span>
              <span>~{formatEth(feeEstimate)} ETH</span>
            </div>
          )}
          {short && (
            <p className="flex gap-1.5 text-destructive">
              <AlertTriangle className="h-4 w-4 shrink-0" /> Not enough ETH for this list plus
              network fees.
            </p>
          )}
          <RecipientListSafetyNotice
            safety={listSafety}
            linesFor={(a) => parsed.rows.filter((r) => r.address === a).map((r) => r.line)}
          />
          <Button className="w-full" disabled={!canSend} onClick={() => setConfirmOpen(true)}>
            {busy ? "Sending…" : "Review and send"}
          </Button>
          {error && <p className="text-destructive">{error}</p>}
          {steps.length > 0 && (
            <ol className="space-y-1.5 border-t pt-3">
              {steps.map((s, i) => (
                <li key={i} className="flex items-center justify-between gap-2">
                  <span>
                    Payment {i + 1}: {s.recipients} people, {eth(BigInt(s.total))}
                  </span>
                  <span className="flex items-center gap-1">
                    {s.state === "confirmed" && <Check className="h-4 w-4 text-emerald-600" />}
                    {s.state === "sent"
                      ? "waiting to confirm"
                      : s.state === "waiting"
                        ? "not sent"
                        : s.state === "dropped"
                          ? "dropped — never sent"
                          : s.state}
                    {s.hash && (
                      <a
                        href={EVM_CHAINS[chain].explorerTx(s.hash)}
                        target="_blank"
                        rel="noreferrer"
                        aria-label="View on explorer"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </span>
                </li>
              ))}
              <li className="flex gap-2 pt-1">
                {unsettled && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void recheck()}>
                    Check again
                  </Button>
                )}
                {!unsettled && !busy && (
                  <Button size="sm" variant="ghost" onClick={() => save([])}>
                    Clear
                  </Button>
                )}
              </li>
            </ol>
          )}
        </aside>
      </div>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Send {eth(total)} to {parsed.rows.length} people?
            </AlertDialogTitle>
            <AlertDialogDescription>
              On Ethereum, in {batches.length} payment{batches.length === 1 ? "" : "s"}. Payments
              can't be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void run()}>Send</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
