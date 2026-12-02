import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createWalletClient, erc20Abi, formatUnits, http, type Hex } from "viem";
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
  USDC_BULK_CHAINS,
  approveCalldata,
  assertDisperseTokenRequest,
  assertPinnedDisperse,
  assertUsdcApproveRequest,
  batchUsdcRows,
  disperseTokenCalldata,
  parseUsdcCsv,
  usdcBulkKey,
  usdcStartFeeNeeded,
  USDC_APPROVE_GAS,
  disperseTokenGasBudget,
  usdcContract,
  type UsdcBulkChain,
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

const usdc = (v: bigint) => `${formatUnits(v, 6)} USDC`;

async function waitOk(chain: UsdcBulkChain, hash: Hex): Promise<"confirmed" | "failed" | "sent"> {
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

export function UsdcBulkSend() {
  const { root } = useWallet();
  const account = useMemo(
    () => (root && !root.isNeutered() ? deriveEvmAccount(root) : null),
    [root],
  );
  const fingerprint = root ? rootFingerprintHex(root) : null;
  const [chain, setChain] = useState<UsdcBulkChain>("base");
  const [text, setText] = useState("");
  const [steps, setSteps] = useState<UsdcSavedStep[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const key = fingerprint ? usdcBulkKey(fingerprint, chain) : null;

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

  const parsed = useMemo(() => parseUsdcCsv(text, account?.address ?? null), [text, account]);
  const batches = useMemo(() => batchUsdcRows(parsed.rows), [parsed.rows]);
  const total = batches.reduce((s, b) => s + b.total, 0n);
  const unsettled = steps.some((s) => s.state === "sent");
  const listSafety = useRecipientListSafety(
    { family: "evm", self: account?.address ?? null },
    parsed.rows.map((r) => r.address),
  );

  const bal = useQuery({
    queryKey: ["usdc-bulk-balance", chain, account?.address],
    enabled: !!account,
    queryFn: async () => {
      const pub = evmClient(chain);
      const [token, native] = await Promise.all([
        pub.readContract({
          address: usdcContract(chain),
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account!.address],
        }) as Promise<bigint>,
        pub.getBalance({ address: account!.address }),
      ]);
      const fees = await pub.estimateFeesPerGas().catch(() => null);
      const maxFee = fees?.maxFeePerGas ?? (await pub.getGasPrice());
      const allowance = (await pub.readContract({
        address: usdcContract(chain),
        abi: erc20Abi,
        functionName: "allowance",
        args: [account!.address, DISPERSE_ADDRESS],
      })) as bigint;
      return { token, native, maxFee, allowance };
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
      // Not mined: "dropped" only once its nonce slot was filled by another
      // transaction (it can never confirm); otherwise it stays pending and blocks.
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
      if (
        !(await confirmWithBiometric(
          `Confirm paying ${usdc(total)} to ${parsed.rows.length} people`,
        ))
      )
        throw new Error("Confirmation was cancelled. Nothing was sent.");
      save(next);
      await assertPinnedDisperse(chain);
      const pub = evmClient(chain);
      const token = usdcContract(chain);
      const have = (await pub.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      })) as bigint;
      if (have < total)
        throw new Error(
          `Not enough USDC: you have ${usdc(have)}, the list needs ${usdc(total)}. Nothing was sent.`,
        );
      {
        const fees = await pub.estimateFeesPerGas().catch(() => null);
        const maxFee = fees?.maxFeePerGas ?? (await pub.getGasPrice());
        const allow0 = (await pub.readContract({
          address: token,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, DISPERSE_ADDRESS],
        })) as bigint;
        const need = usdcStartFeeNeeded(maxFee, plan[0]?.recipients.length ?? 0, allow0 < total);
        const eth = await pub.getBalance({ address: account.address });
        if (eth < need)
          throw new Error(
            `Not enough ETH for network fees: about ${formatEth(need)} ETH needed to start, you have ${formatEth(eth)}. Nothing was sent.`,
          );
      }
      const walletClient = createWalletClient({
        account,
        chain: EVM_CHAINS[chain].viemChain,
        transport: http(`/api/evm/${chain}`),
      });
      const allowance = (await pub.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [account.address, DISPERSE_ADDRESS],
      })) as bigint;
      if (allowance < total) {
        const hash = await sendEvmTransaction(
          chain,
          walletClient,
          { to: token, data: approveCalldata(total), value: 0n },
          (req) => assertUsdcApproveRequest(chain, total, req),
        );
        const r = await waitOk(chain, hash);
        if (r !== "confirmed")
          throw new Error(
            r === "failed"
              ? "The approval failed on-chain. No USDC was sent."
              : "The approval hasn't confirmed yet. No USDC was sent — try again in a minute.",
          );
        const after = (await pub.readContract({
          address: token,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account.address, DISPERSE_ADDRESS],
        })) as bigint;
        if (after < total) throw new Error("The approval didn't take effect. No USDC was sent.");
      }
      for (let i = 0; i < plan.length; i++) {
        const b = plan[i]!;
        const hash = await sendEvmTransaction(
          chain,
          walletClient,
          { to: DISPERSE_ADDRESS, data: disperseTokenCalldata(chain, b), value: 0n },
          (req) => assertDisperseTokenRequest(chain, b, req),
          // Recorded before broadcast: a lost reply still blocks a second run.
          (signed) => {
            next = next.map((s, j) => (j === i ? { ...s, hash: signed, state: "sent" } : s));
            save(next);
          },
        );
        next = next.map((s, j) => (j === i ? { ...s, hash, state: "sent" } : s));
        save(next);
        const state = await waitOk(chain, hash);
        next = next.map((s, j) => (j === i ? { ...s, state } : s));
        save(next);
        if (state === "failed")
          throw new Error(
            `Payment ${i + 1} failed on-chain; its USDC stayed in your wallet and later payments were not sent. One common cause: a recipient on Circle's USDC blocklist makes the whole payment fail. Check the list, then try again.`,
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
        USDC bulk sending needs a wallet with its keys. Watch-only wallets can't send.
      </p>
    );
  const native = bal.data?.native;
  const needsApproval = bal.data ? bal.data.allowance < total : true;
  const feeEstimate = bal.data
    ? bal.data.maxFee *
      ((needsApproval ? USDC_APPROVE_GAS : 0n) +
        batches.reduce((g, b) => g + disperseTokenGasBudget(b.recipients.length), 0n))
    : null;
  const startNeed =
    bal.data && batches[0]
      ? usdcStartFeeNeeded(bal.data.maxFee, batches[0].recipients.length, needsApproval)
      : 0n;
  const ethShort = !!bal.data && batches.length > 0 && bal.data.native < startNeed;
  const canSend =
    !listSafety.blocked &&
    !ethShort &&
    !busy &&
    !unsettled &&
    parsed.errors.length === 0 &&
    parsed.rows.length > 0 &&
    (bal.data ? bal.data.token >= total : false);

  return (
    <>
      <h1 className="text-3xl font-semibold">Send to many · USDC</h1>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
        Pay up to 100 people in USDC on Ethereum or Base. Paste or upload one{" "}
        <code>address,amount</code> per line. Payments go through Disperse, the same bulk-payment
        contract EVM Wallet uses: up to 50 people per payment, all or nothing.
      </p>
      <div className="mt-8 grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(260px,2fr)]">
        <div className="space-y-4">
          <label className="block text-sm font-medium">
            Network
            <select
              className="mt-1.5 block w-full rounded-md border bg-background px-3 py-2"
              value={chain}
              disabled={busy}
              onChange={(e) => setChain(e.target.value as UsdcBulkChain)}
            >
              {USDC_BULK_CHAINS.map((c) => (
                <option key={c} value={c}>
                  USDC on {EVM_CHAINS[c].name}
                </option>
              ))}
            </select>
          </label>
          <Textarea
            rows={12}
            className="font-mono text-sm"
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            placeholder={"address,amount\n0x1234…abcd,25.50"}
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
            <span className="text-muted-foreground">Your USDC</span>
            <span>{bal.data ? usdc(bal.data.token) : bal.isError ? "unavailable" : "…"}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">For network fees</span>
            <span>{native != null ? `${formatEth(native)} ETH` : "…"}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Recipients</span>
            <span>{parsed.rows.length}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Payments to approve</span>
            <span>
              {batches.length}
              {batches.length ? " (+1 approval if needed)" : ""}
            </span>
          </div>
          <div className="flex justify-between font-medium">
            <span>Total</span>
            <span>{usdc(total)}</span>
          </div>
          {feeEstimate != null && batches.length > 0 && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">Estimated network fees</span>
              <span>~{formatEth(feeEstimate)} ETH</span>
            </div>
          )}
          {ethShort && (
            <p className="flex gap-1.5 text-destructive">
              <AlertTriangle className="h-4 w-4 shrink-0" /> Not enough ETH to start: about{" "}
              {formatEth(startNeed)} ETH needed for {needsApproval ? "the approval and " : ""}the
              first payment.
            </p>
          )}
          <RecipientListSafetyNotice
            safety={listSafety}
            linesFor={(a) => parsed.rows.filter((r) => r.address === a).map((r) => r.line)}
          />
          {bal.data && total > bal.data.token && (
            <p className="flex gap-1.5 text-destructive">
              <AlertTriangle className="h-4 w-4 shrink-0" /> Not enough USDC for this list.
            </p>
          )}
          <Button className="w-full" disabled={!canSend} onClick={() => setConfirmOpen(true)}>
            {busy ? "Sending…" : "Review and send"}
          </Button>
          {error && <p className="text-destructive">{error}</p>}
          {steps.length > 0 && (
            <ol className="space-y-1.5 border-t pt-3">
              {steps.map((s, i) => (
                <li key={i} className="flex items-center justify-between gap-2">
                  <span>
                    Payment {i + 1}: {s.recipients} people, {usdc(BigInt(s.total))}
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
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void recheck()}
                  >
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
              Send {usdc(total)} to {parsed.rows.length} people?
            </AlertDialogTitle>
            <AlertDialogDescription>
              On {EVM_CHAINS[chain].name}, in {batches.length} payment
              {batches.length === 1 ? "" : "s"}. If your wallet hasn't approved the bulk-payment
              contract for this amount yet, you'll pay one small extra fee for that approval first.
              Payments can't be undone.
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
